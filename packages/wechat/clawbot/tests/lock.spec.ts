import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { acquireInstanceLock } from '../src/lock.ts'

/** A pid outside the range any live process here holds, standing in for an abandoned lock. */
const FOREIGN_PID = '2147483647'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

/** A temporary directory removed after the test that made it. */
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wechat-lock-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/**
 * A lock path one level below a fresh temporary directory, so the directory the
 * lock creates is the one under assertion.
 */
async function tempLockPath(): Promise<string> {
  return join(await tempDir(), 'nested', 'session.json.instance-lock')
}

/** The failure message from an acquire; fails the test when the lock was granted instead. */
async function acquireFailure(lockPath: string): Promise<string> {
  try {
    await acquireInstanceLock(lockPath)
  } catch (error) {
    return (error as Error).message
  }
  throw new Error(`expected the lock at ${lockPath} to be refused`)
}

describe('acquireInstanceLock', () => {
  it('records this process in an owner-only file below a directory it creates', async () => {
    const lockPath = await tempLockPath()
    await acquireInstanceLock(lockPath)
    expect(await readFile(lockPath, 'utf8')).toBe(`${String(process.pid)}\n`)
    if (process.platform !== 'win32') {
      expect((await stat(lockPath)).mode & 0o777).toBe(0o600)
      expect((await stat(dirname(lockPath))).mode & 0o777).toBe(0o700)
    }
  })

  it('refuses a second acquire, naming the lock path and the recorded pid', async () => {
    const lockPath = await tempLockPath()
    await acquireInstanceLock(lockPath)
    const message = await acquireFailure(lockPath)
    expect(message).toContain(lockPath)
    expect(message).toContain(`pid ${String(process.pid)}`)
  })

  it('grants the lock again after a release and tolerates a second release', async () => {
    const lockPath = await tempLockPath()
    const first = await acquireInstanceLock(lockPath)
    await first.release()
    await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(first.release()).resolves.toBeUndefined()
    const second = await acquireInstanceLock(lockPath)
    expect(await readFile(lockPath, 'utf8')).toBe(`${String(process.pid)}\n`)
    await second.release()
  })

  it('refuses a lock whose contents are not a pid', async () => {
    const lockPath = await tempLockPath()
    await mkdir(dirname(lockPath), { recursive: true })
    await writeFile(lockPath, 'held by hand\n')
    expect(await acquireFailure(lockPath)).toContain('pid unknown')
  })

  it('never reclaims a stale lock, however old the file is', async () => {
    const lockPath = await tempLockPath()
    await mkdir(dirname(lockPath), { recursive: true })
    await writeFile(lockPath, `${FOREIGN_PID}\n`)
    const anHourAgo = (Date.now() - 3_600_000) / 1000
    await utimes(lockPath, anHourAgo, anHourAgo)
    expect(await acquireFailure(lockPath)).toContain(`pid ${FOREIGN_PID}`)
    expect(await readFile(lockPath, 'utf8')).toBe(`${FOREIGN_PID}\n`)
  })

  it('leaves a lock this process no longer owns in place on release', async () => {
    const lockPath = await tempLockPath()
    const lock = await acquireInstanceLock(lockPath)
    // An operator who cleared a lock they believed stale can let a second
    // instance take it before this teardown runs; removing that one would
    // unlock a live holder and put two channels on the same session.
    await writeFile(lockPath, `${FOREIGN_PID}\n`)
    await lock.release()
    expect(await readFile(lockPath, 'utf8')).toBe(`${FOREIGN_PID}\n`)
  })

  it('reports a create failure that is not contention in the same form as contention', async () => {
    const lockPath = `${await tempLockPath()}\0invalid`
    const message = await acquireFailure(lockPath)
    expect(message).toContain('wechat-clawbot: cannot create the single-instance lock at')
    expect(message).toContain('ERR_INVALID_ARG_VALUE')
  })

  it.skipIf(process.platform === 'win32')('refuses a holder it cannot read, reporting the pid as unknown', async () => {
    const lockPath = await tempLockPath()
    await mkdir(lockPath, { recursive: true })
    // POSIX refuses the exclusive create over any existing name, so a directory
    // reaches the diagnostic read; Windows fails the create with its own error.
    expect(await acquireFailure(lockPath)).toContain('pid unknown')
  })

  it.skipIf(process.platform === 'win32')('propagates an unwritable state directory, naming the lock', async () => {
    const lockPath = join(await tempDir(), 'session.json.instance-lock')
    await chmod(dirname(lockPath), 0o500)
    cleanups.push(() => chmod(dirname(lockPath), 0o700))
    const message = await acquireFailure(lockPath)
    expect(message).toContain('EACCES')
    expect(message).toContain(lockPath)
  })
})
