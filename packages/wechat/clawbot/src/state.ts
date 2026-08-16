/**
 * Durable channel state: the scanned bot session and the long-poll cursor,
 * stored under the harness home so a restart resumes without a second scan.
 * @module @deepseek-ai/dsh-wechat-clawbot/state
 */

import { readFile, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

/** Directory segment owning this channel's durable files under the harness home. */
const STATE_DIR = 'wechat-clawbot'

/** Format generation of {@link SessionState} documents; a foreign value is unusable. */
const STATE_VERSION = 1

/** Directory generation, derived from {@link STATE_VERSION} so the two cannot drift. */
const STATE_DIR_VERSION = `v${String(STATE_VERSION)}`

/** Default document name inside {@link STATE_DIR}. */
const STATE_FILE = 'session.json'

/**
 * Suffix of the single-instance lock beside the document. Deliberately not
 * `.lock`: `withFileLock` owns that name for its own short-lived writer lock.
 */
const LOCK_SUFFIX = '.instance-lock'

/** Permission bits that must be clear on a document holding a bot token. */
const GROUP_OTHER_BITS = 0o077

/** The channel session worth surviving a restart. */
export interface SessionState {
  /** Bot token installed by a confirmed scan. */
  botToken: string
  /** Endpoint base in effect for that session. */
  baseURL: string
  /** Last `get_updates_buf` the server returned. */
  cursor: string
}

/** Resolved file locations; {@link resolveStateSpec} is the only place defaulting happens. */
export interface StateSpec {
  /** Absolute path of the state document. */
  filename: string
  /** Absolute path of the single-instance lock. */
  lockFilename: string
}

/** Config slice selecting where the state lives. */
export interface StateLocation {
  /** Explicit document path; overrides `dshHome`. */
  statePath?: string
  /** Harness home used when `statePath` is omitted. */
  dshHome?: string
}

/** Reading one document either yields the session or says why it is unusable. */
export type StateParse =
  | { readonly state: SessionState }
  | { readonly reason: string }

/**
 * Resolve the document and lock paths. Defaulting happens here rather than at
 * the call sites so a programmatic construction cannot bypass it.
 * @param location - the configured path overrides.
 * @returns absolute document and lock paths.
 */
export function resolveStateSpec(location: StateLocation): StateSpec {
  const filename = resolve(
    location.statePath ?? join(resolveDshHome(location.dshHome), STATE_DIR, STATE_DIR_VERSION, STATE_FILE),
  )
  return { filename, lockFilename: `${filename}${LOCK_SUFFIX}` }
}

/**
 * Render one state document.
 * @param state - the session to store.
 * @returns the JSON text to write, newline-terminated.
 */
export function serializeState(state: SessionState): string {
  return `${JSON.stringify({ version: STATE_VERSION, ...state }, undefined, 2)}\n`
}

/**
 * Parse a stored document. Every rejection is reported as a reason rather than
 * thrown: this document is a rebuildable cache, so an unreadable one costs a
 * rescan instead of blocking the channel from starting.
 * @param text - the document contents.
 * @returns the stored session, or the reason it cannot be used.
 */
export function parseState(text: string): StateParse {
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch {
    // A truncated or hand-mangled cache is indistinguishable from no cache.
    return { reason: 'the document is not JSON' }
  }
  if (typeof document !== 'object' || document === null) return { reason: 'the document is not an object' }
  const record = document as Record<string, unknown>
  if (record['version'] !== STATE_VERSION) return { reason: `unsupported document version ${String(record['version'])}` }
  const botToken = record['botToken']
  const baseURL = record['baseURL']
  const cursor = record['cursor']
  if (typeof botToken !== 'string' || botToken.length === 0) return { reason: 'botToken is missing' }
  if (typeof baseURL !== 'string' || !URL.canParse(baseURL)) return { reason: 'baseURL is not an absolute URL' }
  return { state: { botToken, baseURL, cursor: typeof cursor === 'string' ? cursor : '' } }
}

/** Outcome of reading the state document. */
export type StateLoad =
  | { readonly kind: 'absent' }
  | { readonly kind: 'loaded'; readonly state: SessionState }
  | { readonly kind: 'unusable'; readonly reason: string }

/** True for a missing-file rejection. */
function isENOENT(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/**
 * Report a state document that others can read: it carries a bot token, so a
 * loosened mode is a standing credential leak. Unlike the hand-authored
 * credentials document this is a rebuildable cache, so the caller rescans
 * instead of refusing to start; the next save restores 0600 on a new inode.
 * @param filename - the document to check.
 * @returns the reason it is unusable, or `undefined` when the mode is owner-only.
 */
async function ownerOnlyReason(filename: string): Promise<string | undefined> {
  /* v8 ignore next -- POSIX coverage cannot take the Windows peer; native Windows coverage does. */
  if (process.platform === 'win32') return undefined
  /* v8 ignore start -- Windows has no POSIX mode enforcement; POSIX behavior tests enforce this peer. */
  const mode = (await stat(filename)).mode
  if ((mode & GROUP_OTHER_BITS) === 0) return undefined
  return `it is readable beyond its owner (mode ${(mode & 0o777).toString(8)}); run "chmod 600 ${filename}"`
  /* v8 ignore stop */
}

/** File-backed {@link SessionState} storage; one instance per mounted channel. */
export class SessionStateStore {
  /** @param spec - resolved document and lock paths. */
  constructor(private readonly spec: StateSpec) {}

  /** Absolute path of the document, for a warning that has to point an operator at it. */
  get filename(): string {
    return this.spec.filename
  }

  /**
   * Read the stored session.
   * @returns absent, the loaded session, or the reason it cannot be used.
   */
  async load(): Promise<StateLoad> {
    let text: string
    try {
      text = await readFile(this.spec.filename, 'utf8')
    } catch (error: unknown) {
      if (isENOENT(error)) return { kind: 'absent' }
      // A directory in its place, a mode this process cannot open, a broken
      // symlink target: all of them cost a rescan, like every other damaged
      // cache, rather than failing the mount that reads it.
      return { kind: 'unusable', reason: `it cannot be read (${String((error as NodeJS.ErrnoException).code)})` }
    }
    const insecure = await ownerOnlyReason(this.spec.filename)
    /* v8 ignore next -- Windows reports no POSIX mode to refuse; the POSIX lane covers both arms. */
    if (insecure !== undefined) return { kind: 'unusable', reason: insecure }
    const parsed = parseState(text)
    return 'state' in parsed ? { kind: 'loaded', state: parsed.state } : { kind: 'unusable', reason: parsed.reason }
  }

  /**
   * Replace the stored session. No writer lock is taken: the single-instance
   * lock already excludes a second writer and the rename commit is atomic, so
   * one would only add an orphan lock file that no restart can reclaim.
   * @param state - the session to persist.
   */
  async save(state: SessionState): Promise<void> {
    await writeFileAtomic(this.spec.filename, serializeState(state), { mode: 0o600, dirMode: 0o700 })
  }

  /** Remove the stored session after the server rejected it. */
  async clear(): Promise<void> {
    await rm(this.spec.filename, { force: true })
  }
}
