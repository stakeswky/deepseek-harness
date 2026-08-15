/**
 * Gate for forbidden credential or endpoint environment inlines in shipped
 * Cordis configuration.
 * @module scripts/verify-config-source-ownership
 */

import { existsSync, globSync, readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')

/** Shipped Cordis configuration these rules apply to. */
const SHIPPED_CONFIG_GLOBS = [
  'apps/*/config/*.yml',
  'examples/*/*.cordis.yml',
  'examples/*/cordis.yml',
  'packages/bundle/*/cordis.patch.yml',
  // The Python runtime ships its own default composition inside the wheel.
  'python/*/src/**/cordis.yml',
]

/** Ordinary single-line configuration forms this source check rejects; not full YAML analysis. */
const INLINE_DENY = /^\s*(apiKey|baseURL|apiKeyEnv|authToken|headers)\s*:\s*!!js\b/

/**
 * Audited exemptions, keyed by repo-relative file to the one exact line allowed
 * there; any other denied line in the same file still fails. The WeChat channel
 * endpoint carries no credential and resolves only through the plugin's
 * validated `baseURL` config field (no credentials or environment-snapshot
 * ladder exists for it); the shipped example reads `DSH_ILINK_BASE_URL` so the
 * keyless smokes and the snapshot lane can point the real Loader tree at a
 * loopback iLink mock (see packages/wechat/clawbot/README.md).
 */
const INLINE_ALLOW: Readonly<Record<string, string>> = {
  'examples/wechat-agent/cordis.yml':
    '      baseURL: !!js "process.env.DSH_ILINK_BASE_URL ?? \'https://ilinkai.weixin.qq.com\'"',
  'examples/wechat-agent/weixin-endpoint.cordis.yml':
    '            baseURL: !!js "process.env.DSH_ILINK_BASE_URL ?? \'https://ilinkai.weixin.qq.com\'"',
}

/** Return every forbidden inline environment form in shipped configuration. */
export function collectConfigSourceOwnershipViolations(root: string): string[] {
  const failures: string[] = []
  for (const glob of SHIPPED_CONFIG_GLOBS) {
    for (const file of globSync(glob, { cwd: root })) {
      const rel = file.split(sep).join('/')
      readFileSync(resolve(root, rel), 'utf8').split('\n').forEach((line, index) => {
        if (!INLINE_DENY.test(line)) return
        if (INLINE_ALLOW[rel] === line) return
        failures.push(
          `${rel}:${String(index + 1)}: inlines a credential or endpoint from the environment.`
          + ' The adapter resolves apiKeyEnv through ctx.credentials and the endpoint through the'
          + ' environment snapshot; inlining here bypasses both ladders.',
        )
      })
    }
  }
  return failures
}

/**
 * Reject stale audited exemptions against the real repository: an entry whose
 * file no longer contains its exact allowed line is a rename or edit that must
 * update {@link INLINE_ALLOW} in the same change.
 * @param root - repository root the exemptions are declared against.
 * @returns one message per stale exemption entry.
 */
export function collectStaleInlineAllowEntries(root: string): string[] {
  const failures: string[] = []
  for (const [rel, allowed] of Object.entries(INLINE_ALLOW)) {
    const path = resolve(root, rel)
    const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : []
    if (!lines.includes(allowed)) {
      failures.push(
        `${rel}: INLINE_ALLOW entry no longer matches any line — renamed, edited, or removed?`
        + ' Update INLINE_ALLOW in scripts/verify-config-source-ownership.ts in the same change.',
      )
    }
  }
  return failures
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  const failures = [
    ...collectConfigSourceOwnershipViolations(ROOT),
    ...collectStaleInlineAllowEntries(ROOT),
  ]
  if (failures.length > 0) {
    process.stderr.write('verify-config-source-ownership: configuration source ownership violated:\n')
    for (const failure of failures) process.stderr.write(`  ${failure}\n`)
    process.exit(1)
  }

  process.stdout.write(
    'verify-config-source-ownership: no credential or endpoint uses the ordinary inline environment form'
    + ' in shipped configuration.\n',
  )
}
