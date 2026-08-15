#!/usr/bin/env node
/**
 * Boot the WeChat ClawBot demo from `cordis.yml`; usage is
 * `dsh-wechat-demo [--config path]`, defaulting to `./cordis.yml`. Shared env
 * loading, Loader guards, snapshot config selection, and settled-tree boot live
 * in dsh-app-boot. Replay skips `.env` and selects sibling
 * `cordis.snapshot.yml` so a stray key cannot trigger a model call. EOF disposes
 * and flushes snapshot runs; SIGINT/SIGTERM dispose the tree so the channel
 * quiesces and sessions flush before exit. Stdout carries no protocol and stays
 * empty; the terminal QR code and channel diagnostics ride stderr.
 * @module @deepseek-ai/dsh-wechat-demo/bin
 */

import { parseArgs } from 'node:util'
import { boot, installFailLoud, loadEnv, resolveConfigPath } from '@deepseek-ai/dsh-app-boot'

const NAME = 'dsh-wechat-demo'

/* v8 ignore start -- thin self-executing composition over the unit-tested
   dsh-app-boot helpers; exercised end-to-end by the snapshot suite and the
   built-bin smoke */
// Every demo bin owns this boot preamble outright (acp-demo is the template);
// extracting it would put a shared facade between self-contained entry points.
/* jscpd:ignore-start */
installFailLoud(NAME)
const snapshotMode = process.env['DSH_SNAPSHOT']
if (snapshotMode !== 'replay') loadEnv(NAME)
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: { config: { type: 'string', short: 'c' } },
  strict: true,
})
const ctx = await boot(NAME, resolveConfigPath(values.config ?? './cordis.yml', snapshotMode))
if (snapshotMode !== undefined) {
  process.stdin.on('end', () => {
    void ctx.fiber.dispose().then(() => { process.exit(0) })
  })
}
/* jscpd:ignore-end */
// Ctrl-C / a supervisor stop disposes the tree — the channel stops polling,
// live turns cancel, and persistence flushes — then exits 0. A repeat signal
// skips that drain and force-kills a stuck teardown.
let signalled = false
const shutdown = (): void => {
  if (signalled) process.exit(130)
  signalled = true
  void ctx.fiber.dispose().then(() => { process.exit(0) })
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
/* v8 ignore stop */
