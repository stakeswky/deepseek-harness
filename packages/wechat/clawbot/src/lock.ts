/**
 * Single-instance lock for one channel state document. iLink serves one live
 * connection per bot token, so a second process would fight the first for the
 * long poll; it must refuse to start instead of silently degrading.
 * @module @deepseek-ai/dsh-wechat-clawbot/lock
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** A held single-instance lock; release it from the plugin's teardown. */
export interface InstanceLock {
  /** Remove the lock file when this process still owns it. Safe to call twice. */
  release(): Promise<void>
}

/** True for an already-exists rejection. */
function isEEXIST(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'EEXIST'
}

/**
 * Read the pid recorded in a lock file.
 * @param lockPath - the lock file.
 * @returns the recorded pid, or `undefined` when it cannot be read as one.
 */
async function recordedPid(lockPath: string): Promise<string | undefined> {
  let recorded: string
  try {
    recorded = await readFile(lockPath, 'utf8')
  } catch {
    // The holder released between the failed create and this read; the refusal
    // still stands because the create is the authority, not this diagnostic.
    return undefined
  }
  const trimmed = recorded.trim()
  return /^\d+$/.test(trimmed) ? trimmed : undefined
}

/**
 * Take the single-instance lock.
 *
 * A stale lock is never reclaimed automatically: file age cannot prove that
 * its owner stopped, so orphan recovery stays an operator action (the stance
 * `@deepseek-ai/dsh-atomic-write` documents for its own writer lock).
 *
 * Failing here refuses the mount: unlike the state document, which is a cache
 * a rescan rebuilds, a lock that cannot be taken leaves exclusivity unproven.
 *
 * @param lockPath - the lock file path.
 * @returns the held lock.
 * @throws when another process already holds it, or the lock cannot be created.
 */
export async function acquireInstanceLock(lockPath: string): Promise<InstanceLock> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 })
  try {
    await writeFile(lockPath, `${String(process.pid)}\n`, { mode: 0o600, flag: 'wx' })
  } catch (error: unknown) {
    if (!isEEXIST(error)) {
      throw new Error(
        `wechat-clawbot: cannot create the single-instance lock at ${lockPath}`
        + ` (${String((error as NodeJS.ErrnoException).code)})`,
        { cause: error },
      )
    }
    throw new Error(
      `wechat-clawbot: another instance holds ${lockPath} (pid ${await recordedPid(lockPath) ?? 'unknown'}).`
      + ' Stop it first, or delete that file if no such process is running',
    )
  }
  const owner = String(process.pid)
  return {
    release: async () => {
      // Only remove a lock this process still owns: an operator who cleared a
      // stale lock may have let another instance take it, and removing that
      // one would unlock a live holder.
      if (await recordedPid(lockPath) !== owner) return
      await rm(lockPath, { force: true })
    },
  }
}
