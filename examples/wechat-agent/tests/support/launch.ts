/**
 * Subprocess launcher for the wechat-agent example tests. Unlike
 * `runLoaderSmoke`, the WeChat bin never exits on its own — it long-polls the
 * iLink endpoint until signalled — so the launcher keeps the child running,
 * exposes the accumulated stderr for readiness waits, and settles it with a
 * signal. Session logs persist under the isolated `sessionsRoot` via
 * `$DSH_SNAPSHOT_SESSIONS_ROOT`, in the JSONL backend's default Zstandard
 * frame encoding, which {@link readPersistedSessionLogs} decodes.
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { resolveExampleLaunch } from '@deepseek-ai/dsh-loader-smoke'
import {
  decompressZstdFrame,
  scanZstdFrames,
} from '@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts'

const BIN_SCRIPT = fileURLToPath(new URL('../../../../packages/examples/wechat-demo/src/bin.ts', import.meta.url))
const CONFIG_PATH = fileURLToPath(new URL('../../cordis.yml', import.meta.url))
const TSCONFIG_PATH = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))

const DEFAULT_WAIT_TIMEOUT_MS = 60_000
const DEFAULT_STOP_TIMEOUT_MS = 15_000

/** Launch options for one wechat-agent example run. */
export interface WechatLaunchOptions {
  /** Extra child environment; an `undefined` value deletes the inherited variable. */
  env?: Record<string, string | undefined>
  /** Set `DSH_SNAPSHOT=replay` so the bin skips `.env` and boots the sibling `cordis.snapshot.yml`. */
  snapshot?: boolean
}

/** Captured child outcome after {@link WechatRunHandle.stop}. */
export interface WechatRunResult {
  /** Child exit code; `null` when the child died to a signal. */
  exitCode: number | null
  /** Complete captured stdout (the bin contract keeps it empty). */
  stdout: string
  /** Complete captured stderr: the QR code, scan prompt, and channel lines. */
  stderr: string
}

/** One running wechat-agent example child. */
export interface WechatRunHandle {
  /** Isolated child cwd; {@link dispose} removes it. */
  cwd: string
  /** Directory the composed app persists session JSONL logs under. */
  sessionsRoot: string
  /** Accumulated stderr so far. */
  stderrText(): string
  /** Resolve once the accumulated stderr contains `text`; rejects with both streams on timeout or early exit. */
  waitForStderr(text: string, timeoutMs?: number): Promise<void>
  /** Signal the child (SIGTERM by default) and await its exit; a stuck child is SIGKILLed at the deadline. */
  stop(signal?: NodeJS.Signals, timeoutMs?: number): Promise<WechatRunResult>
  /** Kill the child if it still runs and remove the temporary cwd. */
  dispose(): Promise<void>
}

/**
 * Spawn the wechat-demo bin against this example's `cordis.yml` in an isolated
 * temporary cwd, in the mode `DSH_EXAMPLE_MODE` selects (tsx source or built lib).
 * @param options - environment overrides and snapshot-mode selection.
 * @returns the running child's handle once the process is spawned.
 */
export async function launchWechatAgent(options: WechatLaunchOptions = {}): Promise<WechatRunHandle> {
  const cwd = await mkdtemp(join(tmpdir(), 'wechat-agent-run-'))
  const sessionsRoot = join(cwd, 'sessions')
  const launch = resolveExampleLaunch({
    srcBin: BIN_SCRIPT,
    configArgs: ['--config', CONFIG_PATH],
    tsconfigPath: TSCONFIG_PATH,
    env: {
      DSH_HOME: join(cwd, '.dsh'),
      DSH_AGENTS_HOME: join(cwd, '.agents'),
      DSH_SNAPSHOT_SESSIONS_ROOT: sessionsRoot,
    },
  })
  const base: NodeJS.ProcessEnv = { ...process.env, ...launch.env }
  // The harness process may itself run under DSH_SNAPSHOT=refresh; the child
  // only understands `replay` (config swap + no `.env`), so set it explicitly
  // either way instead of leaking the harness mode through.
  if (options.snapshot === true) base.DSH_SNAPSHOT = 'replay'
  else delete base.DSH_SNAPSHOT
  // An `undefined` override lands here and is filtered out, deleting the
  // inherited variable from the child environment.
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries({ ...base, ...options.env }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )

  const child: ChildProcess = spawn(launch.command, launch.args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => { stdout += chunk })
  child.stderr?.on('data', (chunk: string) => { stderr += chunk })
  let exited = false
  const exit: PromiseWithResolvers<number | null> = Promise.withResolvers()
  child.once('exit', (code) => {
    exited = true
    exit.resolve(code)
  })
  child.once('error', (error) => {
    exited = true
    exit.reject(error)
  })

  const diagnostics = (): string => `stdout:\n${stdout}\nstderr:\n${stderr}`

  const waitForStderr = async (text: string, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (!stderr.includes(text)) {
      if (exited) throw new Error(`wechat-agent exited before stderr contained ${JSON.stringify(text)}. ${diagnostics()}`)
      if (Date.now() > deadline) {
        throw new Error(`wechat-agent stderr did not contain ${JSON.stringify(text)} within ${timeoutMs} ms. ${diagnostics()}`)
      }
      await delay(25)
    }
  }

  const stop = async (signal: NodeJS.Signals = 'SIGTERM', timeoutMs = DEFAULT_STOP_TIMEOUT_MS): Promise<WechatRunResult> => {
    if (!exited) {
      child.kill(signal)
      const code = await Promise.race([exit.promise, delay(timeoutMs).then(() => 'timeout' as const)])
      if (code === 'timeout') {
        child.kill('SIGKILL')
        await exit.promise
        throw new Error(`wechat-agent did not exit within ${timeoutMs} ms of ${signal}. ${diagnostics()}`)
      }
    }
    return { exitCode: await exit.promise, stdout, stderr }
  }

  const dispose = async (): Promise<void> => {
    if (!exited) {
      child.kill('SIGKILL')
      await exit.promise.catch(() => undefined)
    }
    await rm(cwd, { recursive: true, force: true })
  }

  return { cwd, sessionsRoot, stderrText: () => stderr, waitForStderr, stop, dispose }
}

/**
 * Read and decode every persisted session log under `sessionsRoot`, expanding
 * the JSONL backend's appended Zstandard frames to plain JSONL text.
 * @param sessionsRoot - the run's `$DSH_SNAPSHOT_SESSIONS_ROOT` directory.
 * @returns decoded JSONL log contents in directory order; empty when the run persisted nothing.
 */
export async function readPersistedSessionLogs(sessionsRoot: string): Promise<string[]> {
  let files: string[]
  try {
    files = (await readdir(sessionsRoot, { recursive: true }))
      .filter(file => file.endsWith('.jsonl') || file.endsWith('.jsonl.zstd'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return []
    throw error
  }
  return Promise.all(files.map(async (file) => {
    const content = await readFile(join(sessionsRoot, file))
    if (!file.endsWith('.zstd')) return content.toString('utf8')
    const scan = scanZstdFrames(content)
    if (scan.tornStart !== undefined) throw new Error(`persisted session log has a torn Zstandard frame: ${file}`)
    const decoded: Buffer[] = []
    for (const frame of scan.frames) {
      decoded.push(await decompressZstdFrame(content.subarray(frame.start, frame.end)))
    }
    return Buffer.concat(decoded).toString('utf8')
  }))
}
