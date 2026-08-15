import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseState, resolveStateSpec, serializeState } from '../src/state.ts'
import type { SessionState } from '../src/state.ts'

/** A stored session with every field populated. */
const session: SessionState = { botToken: 'bot-token', baseURL: 'https://ilink.test', cursor: 'cursor-1' }

/** A document body carrying the current version plus the given overrides. */
function document(overrides: Record<string, unknown>): string {
  return JSON.stringify({ version: 1, ...session, ...overrides })
}

/** The rejection reason for a document; fails when the document parsed instead. */
function reasonOf(text: string): string {
  const parsed = parseState(text)
  if ('state' in parsed) throw new Error(`expected ${text} to be rejected`)
  return parsed.reason
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('resolveStateSpec', () => {
  it('defaults the document to the versioned directory under the harness home', () => {
    const home = join(tmpdir(), 'dsh-wechat-env-home')
    vi.stubEnv('DSH_HOME', home)
    expect(resolveStateSpec({})).toEqual({
      filename: join(home, 'wechat-clawbot', 'v1', 'session.json'),
      lockFilename: `${join(home, 'wechat-clawbot', 'v1', 'session.json')}.instance-lock`,
    })
  })

  it('takes a configured harness home over the environment', () => {
    const home = join(tmpdir(), 'dsh-wechat-configured-home')
    vi.stubEnv('DSH_HOME', join(tmpdir(), 'dsh-wechat-env-home'))
    expect(resolveStateSpec({ dshHome: home }).filename).toBe(join(home, 'wechat-clawbot', 'v1', 'session.json'))
  })

  it('adopts an explicit statePath and ignores the harness home', () => {
    const statePath = join(tmpdir(), 'dsh-wechat-explicit', 'session.json')
    vi.stubEnv('DSH_HOME', join(tmpdir(), 'dsh-wechat-env-home'))
    expect(resolveStateSpec({ statePath, dshHome: join(tmpdir(), 'dsh-wechat-ignored-home') })).toEqual({
      filename: statePath,
      lockFilename: `${statePath}.instance-lock`,
    })
  })

  it('normalizes a relative statePath against the working directory', () => {
    expect(resolveStateSpec({ statePath: join('state', 'session.json') }).filename)
      .toBe(resolve(join('state', 'session.json')))
  })

  it('keeps the instance lock off the name withFileLock owns', () => {
    const { filename, lockFilename } = resolveStateSpec({ statePath: join(tmpdir(), 'dsh-wechat-lock', 'session.json') })
    expect(lockFilename).not.toBe(`${filename}.lock`)
    expect(lockFilename.startsWith(filename)).toBe(true)
  })
})

describe('serializeState', () => {
  it('renders the current version and ends in exactly one newline', () => {
    const text = serializeState(session)
    expect(text).toMatch(/[^\n]\n$/)
    expect(JSON.parse(text)).toEqual({ version: 1, ...session })
  })
})

describe('parseState', () => {
  it('round-trips a serialized document', () => {
    expect(parseState(serializeState(session))).toEqual({ state: session })
  })

  it('reads an absent or non-string cursor as the empty string', () => {
    const withoutCursor = { version: 1, botToken: session.botToken, baseURL: session.baseURL }
    expect(parseState(JSON.stringify(withoutCursor))).toEqual({ state: { ...session, cursor: '' } })
    expect(parseState(document({ cursor: 42 }))).toEqual({ state: { ...session, cursor: '' } })
  })

  it('rejects a document that is not JSON', () => {
    expect(reasonOf('{ truncated')).toBe('the document is not JSON')
  })

  it('rejects a JSON null and a JSON non-object', () => {
    expect(reasonOf('null')).toBe('the document is not an object')
    expect(reasonOf('42')).toBe('the document is not an object')
  })

  it('rejects a foreign or absent document version', () => {
    expect(reasonOf(document({ version: 99 }))).toBe('unsupported document version 99')
    expect(reasonOf(JSON.stringify(session))).toBe('unsupported document version undefined')
  })

  it('rejects a non-string or empty bot token', () => {
    expect(reasonOf(document({ botToken: 42 }))).toBe('botToken is missing')
    expect(reasonOf(document({ botToken: '' }))).toBe('botToken is missing')
  })

  it('rejects a non-string baseURL and one that is not an absolute URL', () => {
    expect(reasonOf(document({ baseURL: 42 }))).toBe('baseURL is not an absolute URL')
    expect(reasonOf(document({ baseURL: 'not a url' }))).toBe('baseURL is not an absolute URL')
  })
})
