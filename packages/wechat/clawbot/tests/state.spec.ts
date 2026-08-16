import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseState, resolveStateSpec, serializeState, SessionStateStore } from '../src/state.ts'
import type { SessionState, StateLoad } from '../src/state.ts'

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

/** The refusal reason from a load; fails when the load reported anything else. */
function refusalOf(load: StateLoad): string {
  if (load.kind !== 'unusable') throw new Error(`expected an unusable document, got ${load.kind}`)
  return load.reason
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  while (cleanups.length > 0) await cleanups.pop()!()
})

/** A temporary directory removed after the test that made it. */
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wechat-state-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/**
 * A store whose document sits one level below a fresh temporary directory, so
 * the directory the store creates is the one under assertion.
 */
async function tempStore(): Promise<{ store: SessionStateStore; filename: string }> {
  const filename = join(await tempDir(), 'nested', 'session.json')
  return { store: new SessionStateStore(resolveStateSpec({ statePath: filename })), filename }
}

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

describe('SessionStateStore', () => {
  it('names the document it owns, so a warning can point an operator at it', async () => {
    const { store, filename } = await tempStore()
    expect(store.filename).toBe(filename)
  })

  it('reports an absent document without creating one', async () => {
    const { store, filename } = await tempStore()
    expect(await store.load()).toEqual({ kind: 'absent' })
    await expect(stat(filename)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('round-trips a session through an owner-only document in an owner-only directory', async () => {
    const { store, filename } = await tempStore()
    await store.save(session)
    if (process.platform !== 'win32') {
      expect((await stat(filename)).mode & 0o777).toBe(0o600)
      expect((await stat(dirname(filename))).mode & 0o777).toBe(0o700)
    }
    expect(await store.load()).toEqual({ kind: 'loaded', state: session })
  })

  it('replaces the document with the later save', async () => {
    const { store, filename } = await tempStore()
    const advanced: SessionState = { ...session, cursor: 'cursor-2' }
    await store.save(session)
    await store.save(advanced)
    expect(await readFile(filename, 'utf8')).toBe(serializeState(advanced))
    expect(await store.load()).toEqual({ kind: 'loaded', state: advanced })
  })

  it('reports a corrupt document as unusable instead of throwing', async () => {
    const { store, filename } = await tempStore()
    await store.save(session)
    await writeFile(filename, '{ truncated', { mode: 0o600 })
    expect(await store.load()).toEqual({ kind: 'unusable', reason: 'the document is not JSON' })
  })

  it.skipIf(process.platform === 'win32')('reports a document readable beyond its owner as unusable', async () => {
    const { store, filename } = await tempStore()
    await store.save(session)
    await chmod(filename, 0o644)
    const reason = refusalOf(await store.load())
    expect(reason).toContain('mode 644')
    expect(reason).toContain(`chmod 600 ${filename}`)
  })

  it('clears the document and tolerates an absent one', async () => {
    const { store, filename } = await tempStore()
    await store.save(session)
    await store.clear()
    await expect(stat(filename)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(store.clear()).resolves.toBeUndefined()
  })

  it('reports a read that fails for a reason other than absence as unusable', async () => {
    // Present but unreadable as a file: absence means "no stored session", and
    // reporting this one as absent would hide a broken state directory.
    const filename = join(await tempDir(), 'session.json')
    await mkdir(filename, { mode: 0o700 })
    const store = new SessionStateStore(resolveStateSpec({ statePath: filename }))
    expect(refusalOf(await store.load())).toBe('it cannot be read (EISDIR)')
  })

  it.skipIf(process.platform === 'win32')('reports a document this process cannot open as unusable', async () => {
    const { store, filename } = await tempStore()
    await store.save(session)
    await chmod(filename, 0o000)
    cleanups.push(() => chmod(filename, 0o600))
    expect(refusalOf(await store.load())).toBe('it cannot be read (EACCES)')
  })

  it.skipIf(process.platform === 'win32')('propagates a save whose directory cannot be created', async () => {
    const occupied = join(await tempDir(), 'occupied')
    await writeFile(occupied, 'a regular file\n')
    // A file-valued ancestor can never become a directory, so the token has
    // nowhere to land; POSIX names that ENOTDIR, Windows reports it otherwise.
    const store = new SessionStateStore(resolveStateSpec({ statePath: join(occupied, 'nested', 'session.json') }))
    await expect(store.save(session)).rejects.toThrow(/ENOTDIR/)
  })
})
