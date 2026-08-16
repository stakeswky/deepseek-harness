/** Plugin entry: schema-config propagation into the channel pieces and HMR-safe disposal. */

import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import type { ConversationHub } from '../src/hub.ts'
import type { IlinkClient, IlinkClientOptions } from '../src/ilink.ts'
import * as plugin from '../src/index.ts'
import type { LoginIo } from '../src/login.ts'
import type { ChannelStateSink, RuntimeOptions, WechatChannelRuntime } from '../src/runtime.ts'
import { serializeState } from '../src/state.ts'
import type { SessionState } from '../src/state.ts'

const captured = vi.hoisted((): {
  clientOptions: IlinkClientOptions[]
  clients: IlinkClient[]
  runtimeArgs: {
    client: IlinkClient
    hub: ConversationHub
    io: LoginIo
    options: RuntimeOptions
    sink: ChannelStateSink
    restoredCursor: string | undefined
  }[]
  runtimes: WechatChannelRuntime[]
} => ({ clientOptions: [], clients: [], runtimeArgs: [], runtimes: [] }))

vi.mock('../src/ilink.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ilink.ts')>()
  /** Delegating subclass recording the constructor options `apply` passes. */
  class RecordingIlinkClient extends actual.IlinkClient {
    constructor(options: IlinkClientOptions) {
      super(options)
      captured.clientOptions.push(options)
      captured.clients.push(this)
    }
  }
  return { ...actual, IlinkClient: RecordingIlinkClient }
})

vi.mock('../src/runtime.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/runtime.ts')>()
  /** Delegating subclass recording the constructor arguments `apply` passes. */
  class RecordingWechatChannelRuntime extends actual.WechatChannelRuntime {
    constructor(
      client: IlinkClient,
      hub: ConversationHub,
      io: LoginIo,
      options: RuntimeOptions,
      sink: ChannelStateSink,
      restoredCursor?: string,
    ) {
      super(client, hub, io, options, sink, restoredCursor)
      captured.runtimeArgs.push({ client, hub, io, options, sink, restoredCursor })
      captured.runtimes.push(this)
    }
  }
  return { ...actual, WechatChannelRuntime: RecordingWechatChannelRuntime }
})

const LINKED_LINE = 'wechat-clawbot: WeChat linked; forwarding messages to the agent\n'
const RESUMED_LINE = 'wechat-clawbot: resumed the stored WeChat session; no scan needed\n'
const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'

const originalInternals = { ...plugin.internals }

const disposers: (() => Promise<void>)[] = []

/** Temporary directory holding this test's channel state; replaced per test. */
let stateHome: string

const unhandled: unknown[] = []
const onUnhandledRejection = (reason: unknown): void => { unhandled.push(reason) }

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init })
}

/** Let queued event-loop turns run so unhandled rejections would surface. */
async function drainEventLoop(): Promise<void> {
  for (let index = 0; index < 4; index += 1) {
    await new Promise<void>((resolve) => { setImmediate(() => { resolve() }) })
  }
}

/** One wired Context: fake core services, captured stderr, and a scripted iLink fetch. */
interface Bench {
  ctx: Context
  /** Everything the channel wrote to its substituted stderr. */
  writes: string[]
  /** Every fetched URL, in request order. */
  urls: string[]
  /** The substituted `internals.stderr` capture object. */
  stderr: { write(chunk: string): unknown }
  /** Resolves when the NEXT `getupdates` long poll arrives; create before triggering it. */
  nextUpdatesPoll: () => Promise<void>
}

/**
 * Wire a Context with fake core services and a scripted iLink fetch: the QR
 * fetch and status poll confirm immediately, and the long poll parks until the
 * runtime aborts it (rejecting with the abort reason, like undici).
 * @param qrcodeHttpStatus - HTTP status served for `get_bot_qrcode`; 500 makes login terminal.
 */
function bench(qrcodeHttpStatus = 200): Bench {
  const ctx = new Context()
  ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) } as never)
  ctx.provide('agents', { get: () => undefined } as never)
  const writes: string[] = []
  const stderr = { write: (chunk: string): boolean => { writes.push(chunk); return true } }
  plugin.internals.stderr = stderr
  const urls: string[] = []
  const updatesWaiters: (() => void)[] = []
  const fetchMock = vi.fn((url: string, init: RequestInit) => {
    urls.push(url)
    const signal = init.signal as AbortSignal
    if (url.includes('/ilink/bot/get_bot_qrcode')) {
      return Promise.resolve(qrcodeHttpStatus === 200
        ? jsonResponse({ ret: 0, qrcode: 'poll-key', qrcode_img_content: 'https://weixin.qq.com/x/demo' })
        : jsonResponse({ ret: 0 }, { status: qrcodeHttpStatus }))
    }
    if (url.includes('/ilink/bot/get_qrcode_status')) {
      return Promise.resolve(jsonResponse({ ret: 0, bot_token: 'bot-token' }))
    }
    if (url.includes('/ilink/bot/getupdates')) {
      for (const resolve of updatesWaiters.splice(0)) resolve()
    }
    return new Promise<Response>((_resolve, reject) => {
      const rejectWithReason = (): void => {
        // AbortSignal.reason is typed any; an Error reason propagates as-is,
        // any other maps to undici's plain AbortError.
        const reason: unknown = signal.reason
        reject(reason instanceof Error ? reason : new DOMException('aborted', 'AbortError'))
      }
      if (signal.aborted) {
        rejectWithReason()
        return
      }
      signal.addEventListener('abort', rejectWithReason, { once: true })
    })
  })
  vi.stubGlobal('fetch', fetchMock)
  disposers.push(async () => { await ctx.fiber.dispose() })
  return {
    ctx,
    writes,
    urls,
    stderr,
    nextUpdatesPoll: () => new Promise((resolve) => { updatesWaiters.push(resolve) }),
  }
}

/** This test's state document, inside its own {@link stateHome}. */
function statePath(): string {
  return join(stateHome, 'session.json')
}

/** The single-instance lock the channel takes beside {@link statePath}. */
function lockPath(): string {
  return `${statePath()}.instance-lock`
}

/** Whether the single-instance lock file is currently on disk. */
async function lockExists(): Promise<boolean> {
  try {
    await stat(lockPath())
    return true
  } catch {
    // Inside this test's own temporary directory the only reachable rejection
    // is ENOENT, which is exactly the "no lock held" answer.
    return false
  }
}

/**
 * Write a stored session document for the next mount to find.
 * @param state - the session to store.
 * @param mode - permission bits for the document; `0o644` makes it unusable.
 */
async function seedState(state: SessionState, mode = 0o600): Promise<void> {
  await writeFile(statePath(), serializeState(state), { mode })
  // writeFile's mode is masked by the process umask; the loosened-permission
  // case needs the exact bits, not the umask's opinion of them.
  await chmod(statePath(), mode)
}

/**
 * Mount the plugin through cordis; the fiber's schema validation fills config
 * defaults. Every mount is directed at {@link stateHome}, so the channel's
 * durable state stays inside this test rather than the developer's harness
 * home, and no two parallel workers address the same state document.
 */
function mount(ctx: Context, config: Partial<plugin.Config> = {}): Fiber & PromiseLike<Fiber> {
  return ctx.plugin(plugin, { statePath: statePath(), ...config } as plugin.Config)
}

/** The runtime instance the mounted plugin constructed, in mount order. */
function mountedRuntime(index = 0): WechatChannelRuntime {
  const runtime = captured.runtimes[index]
  if (runtime === undefined) throw new Error(`no runtime constructed at index ${index}`)
  return runtime
}

/** The text the channel stored at {@link statePath}. */
function readState(): Promise<string> {
  return readFile(statePath(), 'utf8')
}

/**
 * Make the mounted runtime's teardown reject after it has really settled, so a
 * disposer that lets the rejection escape would strand the instance lock: the
 * effect's disposer chain is fail-fast and the lock release sits at its tail.
 * @param reason - what the stubbed teardown rejects with.
 */
function failTeardownWith(reason: unknown): void {
  const runtime = mountedRuntime()
  const settle = runtime.dispose.bind(runtime)
  vi.spyOn(runtime, 'dispose').mockImplementation(async () => {
    await settle()
    throw reason
  })
}

beforeEach(async () => {
  captured.clientOptions.length = 0
  captured.clients.length = 0
  captured.runtimeArgs.length = 0
  captured.runtimes.length = 0
  stateHome = await mkdtemp(join(tmpdir(), 'dsh-wechat-plugin-'))
  // setImmediate stays real: the unhandled-rejection drain needs live
  // event-loop turns, while deadline/sleep only schedule through setTimeout.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  process.on('unhandledRejection', onUnhandledRejection)
})

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
  vi.useRealTimers()
  await drainEventLoop()
  process.off('unhandledRejection', onUnhandledRejection)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  Object.assign(plugin.internals, originalInternals)
  // After the disposers above, so teardown still sees the state it wrote.
  await rm(stateHome, { recursive: true, force: true })
  try {
    expect(unhandled).toEqual([])
  } finally {
    unhandled.length = 0
  }
})

describe('wechat-clawbot plugin face', () => {
  it('exposes the loader-facing face: name, core injections, and process stderr', () => {
    expect(plugin.name).toBe('wechat-clawbot')
    expect(plugin.inject).toEqual(['agentDefaultModel', 'agents'])
    expect(originalInternals.stderr).toBe(process.stderr)
  })

  it('fills every pacing default at the schema layer and rejects out-of-range values', () => {
    expect(new plugin.Config()).toEqual({
      baseURL: 'https://ilinkai.weixin.qq.com',
      scanTimeoutMs: 600_000,
      statusPollIntervalMs: 2_000,
      pollTimeoutMs: 50_000,
      requestTimeoutMs: 15_000,
      retryInitialMs: 2_000,
      retryMaxMs: 300_000,
      dedupeTtlMs: 300_000,
      dedupeMaxEntries: 1_000,
    })
    expect(() => new plugin.Config({ pollTimeoutMs: 0 } as never)).toThrow()
    expect(() => new plugin.Config({ retryInitialMs: 1.5 } as never)).toThrow()
    expect(() => new plugin.Config({ dedupeMaxEntries: 0 } as never)).toThrow()
  })
})

describe('wechat-clawbot plugin mount', () => {
  it('passes the schema defaults into the client and runtime constructors', async () => {
    const { ctx, stderr } = bench()
    await mount(ctx)

    expect(captured.clientOptions).toEqual([{
      baseURL: 'https://ilinkai.weixin.qq.com',
      pollTimeoutMs: 50_000,
      requestTimeoutMs: 15_000,
    }])
    expect(captured.runtimeArgs).toHaveLength(1)
    expect(captured.runtimeArgs[0]?.options).toEqual({
      scanTimeoutMs: 600_000,
      statusPollIntervalMs: 2_000,
      retryInitialMs: 2_000,
      retryMaxMs: 300_000,
      dedupe: { ttlMs: 300_000, maxEntries: 1_000 },
    })
    // The runtime polls through the same client instance the hub replies through.
    expect(captured.runtimeArgs[0]?.client).toBe(captured.clients[0])
    expect(captured.runtimeArgs[0]?.io.stderr).toBe(stderr)
    // No stored document, so the runtime starts from an empty cursor.
    expect(captured.runtimeArgs[0]?.restoredCursor).toBe('')
  })

  it('passes every cordis.yml override into the client and runtime constructors', async () => {
    const { ctx, urls, nextUpdatesPoll } = bench()
    const firstPoll = nextUpdatesPoll()
    await mount(ctx, {
      baseURL: 'http://127.0.0.1:19',
      scanTimeoutMs: 11,
      statusPollIntervalMs: 22,
      pollTimeoutMs: 33,
      requestTimeoutMs: 44,
      retryInitialMs: 55,
      retryMaxMs: 66,
      dedupeTtlMs: 77,
      dedupeMaxEntries: 88,
    })
    await firstPoll

    expect(captured.clientOptions).toEqual([{ baseURL: 'http://127.0.0.1:19', pollTimeoutMs: 33, requestTimeoutMs: 44 }])
    expect(captured.runtimeArgs[0]?.options).toEqual({
      scanTimeoutMs: 11,
      statusPollIntervalMs: 22,
      retryInitialMs: 55,
      retryMaxMs: 66,
      dedupe: { ttlMs: 77, maxEntries: 88 },
    })
    expect(urls[0]).toBe('http://127.0.0.1:19/ilink/bot/get_bot_qrcode?bot_type=3')
  })

  it('awaits Loader settlement before contacting iLink', async () => {
    const { ctx, urls, nextUpdatesPoll } = bench()
    const gate: PromiseWithResolvers<void> = Promise.withResolvers()
    ctx.provide('loader', { await: () => gate.promise } as never)
    const firstPoll = nextUpdatesPoll()
    const fiber = mount(ctx)
    await fiber
    await drainEventLoop()
    expect(urls).toEqual([])

    gate.resolve()
    await firstPoll
    expect(urls[0]).toContain('/ilink/bot/get_bot_qrcode')
    await fiber.dispose()
  })

  it('stays silent when the awaited Loader settlement fails after teardown began', async () => {
    const { ctx, writes } = bench()
    const gate: PromiseWithResolvers<void> = Promise.withResolvers()
    ctx.provide('loader', { await: () => gate.promise } as never)
    const fiber = mount(ctx)
    await fiber

    const disposal = fiber.dispose()
    await drainEventLoop()
    expect(mountedRuntime().stopped).toBe(true)
    gate.reject(new Error('loader settlement failed'))
    await disposal
    await drainEventLoop()

    expect(writes.some(chunk => chunk.includes('channel failed'))).toBe(false)
  })

  it('renders a non-Error channel failure through its string form', async () => {
    const { ctx, writes } = bench()
    const gate: PromiseWithResolvers<void> = Promise.withResolvers()
    ctx.provide('loader', { await: () => gate.promise } as never)
    await mount(ctx)

    gate.reject('loader exploded')
    await drainEventLoop()

    expect(writes).toContain('wechat-clawbot: channel failed: loader exploded\n')
  })

  it('reports a terminal login failure once and still disposes cleanly', async () => {
    const { ctx, writes } = bench(500)
    const fiber = mount(ctx)
    await fiber
    await drainEventLoop()

    expect(writes.filter(chunk => chunk.includes('channel failed'))).toEqual([
      'wechat-clawbot: channel failed: iLink HTTP 500 on /ilink/bot/get_bot_qrcode?bot_type=3\n',
    ])
    await fiber.dispose()
    expect(mountedRuntime().stopped).toBe(true)
  })

  it('disposes a mounted channel cleanly and remounts fresh over the same context', async () => {
    const { ctx, writes, nextUpdatesPoll } = bench()
    const firstPoll = nextUpdatesPoll()
    const fiber = mount(ctx)
    await fiber
    await firstPoll
    expect(writes).toContain(LINKED_LINE)

    const runtime = mountedRuntime()
    const disposeSpy = vi.spyOn(runtime, 'dispose')
    await fiber.dispose()
    expect(disposeSpy).toHaveBeenCalled()
    expect(runtime.stopped).toBe(true)
    await drainEventLoop()
    expect(vi.getTimerCount()).toBe(0)
    expect(unhandled).toEqual([])
    expect(writes.some(chunk => chunk.includes('channel failed'))).toBe(false)

    // The HMR reload path: a remount over the same context starts a fresh
    // runtime, and the released lock plus the session the first mount stored
    // let it resume rather than send the operator back to the QR code.
    const secondPoll = nextUpdatesPoll()
    const remounted = mount(ctx)
    await remounted
    await secondPoll
    const second = mountedRuntime(1)
    expect(second).not.toBe(runtime)
    expect(second.stopped).toBe(false)
    expect(writes.filter(chunk => chunk === LINKED_LINE)).toHaveLength(1)
    expect(writes.filter(chunk => chunk === RESUMED_LINE)).toHaveLength(1)

    await remounted.dispose()
    expect(second.stopped).toBe(true)
    await drainEventLoop()
    expect(vi.getTimerCount()).toBe(0)
    expect(unhandled).toEqual([])
  })
})

describe('wechat-clawbot stored session', () => {
  it('resumes a stored session instead of scanning again', async () => {
    await seedState({ botToken: 'stored-token', baseURL: DEFAULT_BASE_URL, cursor: 'stored-cursor' })
    const { ctx, urls, writes, nextUpdatesPoll } = bench()
    const firstPoll = nextUpdatesPoll()
    await mount(ctx)
    await firstPoll

    expect(captured.clients[0]?.authenticated).toBe(true)
    expect(captured.runtimeArgs[0]?.restoredCursor).toBe('stored-cursor')
    expect(writes).toContain(RESUMED_LINE)
    expect(writes).not.toContain(LINKED_LINE)
    expect(urls.some(url => url.includes('get_bot_qrcode'))).toBe(false)
  })

  it('warns when the stored session targets another endpoint and resumes against it', async () => {
    await seedState({ botToken: 'stored-token', baseURL: 'http://127.0.0.1:19', cursor: '' })
    const { ctx, urls, writes, nextUpdatesPoll } = bench()
    const firstPoll = nextUpdatesPoll()
    await mount(ctx)
    await firstPoll

    expect(writes).toContain(
      `wechat-clawbot: resuming against http://127.0.0.1:19 which differs from the configured ${DEFAULT_BASE_URL};`
      + ` delete ${statePath()} to switch endpoints\n`,
    )
    // The stored base wins: the client polls where the session actually lives.
    expect(urls[0]?.startsWith('http://127.0.0.1:19/')).toBe(true)
    expect(captured.runtimeArgs[0]?.restoredCursor).toBe('')
  })

  it('ignores a stored document it cannot parse and scans again', async () => {
    await writeFile(statePath(), 'half a document', { mode: 0o600 })
    const { ctx, urls, writes, nextUpdatesPoll } = bench()
    const firstPoll = nextUpdatesPoll()
    await mount(ctx)
    await firstPoll

    expect(writes).toContain(
      'wechat-clawbot: ignoring the stored session (the document is not JSON); a fresh scan is required\n',
    )
    expect(urls[0]).toContain('/ilink/bot/get_bot_qrcode')
    expect(captured.runtimeArgs[0]?.restoredCursor).toBe('')
    expect(writes).toContain(LINKED_LINE)
  })

  it.skipIf(process.platform === 'win32')('ignores a stored document readable beyond its owner', async () => {
    await seedState({ botToken: 'stored-token', baseURL: DEFAULT_BASE_URL, cursor: 'stored-cursor' }, 0o644)
    const { ctx, urls, writes, nextUpdatesPoll } = bench()
    const firstPoll = nextUpdatesPoll()
    await mount(ctx)
    await firstPoll

    expect(writes.some(chunk => chunk.startsWith(
      'wechat-clawbot: ignoring the stored session (it is readable beyond its owner (mode 644);',
    ))).toBe(true)
    expect(urls[0]).toContain('/ilink/bot/get_bot_qrcode')
    expect(captured.runtimeArgs[0]?.restoredCursor).toBe('')
  })

  it('hands the runtime a sink that writes the confirmed scan to the state document', async () => {
    const { ctx, nextUpdatesPoll } = bench()
    const firstPoll = nextUpdatesPoll()
    const fiber = mount(ctx)
    await fiber
    await firstPoll
    await fiber.dispose()

    expect(JSON.parse(await readState())).toEqual({
      version: 1,
      botToken: 'bot-token',
      baseURL: DEFAULT_BASE_URL,
      cursor: '',
    })
  })
})

describe('wechat-clawbot single-instance lock', () => {
  it('holds the lock for the mounted channel lifetime', async () => {
    const { ctx, nextUpdatesPoll } = bench()
    const firstPoll = nextUpdatesPoll()
    const fiber = mount(ctx)
    await fiber
    expect(await lockExists()).toBe(true)

    await firstPoll
    await fiber.dispose()
    expect(await lockExists()).toBe(false)
  })

  it('refuses a second channel over the same state document', async () => {
    const { ctx, nextUpdatesPoll } = bench()
    const firstPoll = nextUpdatesPoll()
    const fiber = mount(ctx)
    await fiber
    await firstPoll

    await expect(mount(ctx)).rejects.toThrow(/another instance holds .*\(pid /)
    // The refusal never reached the runtime, and the live holder keeps its lock.
    expect(captured.runtimes).toHaveLength(1)
    expect(await lockExists()).toBe(true)

    await fiber.dispose()
    expect(await lockExists()).toBe(false)
  })

  it('releases the lock when the runtime teardown fails', async () => {
    const { ctx, writes, nextUpdatesPoll } = bench()
    const firstPoll = nextUpdatesPoll()
    const fiber = mount(ctx)
    await fiber
    await firstPoll
    failTeardownWith(new Error('hub drain exploded'))

    await fiber.dispose()

    expect(writes).toContain('wechat-clawbot: teardown failed (hub drain exploded)\n')
    expect(await lockExists()).toBe(false)
  })

  it('renders a non-Error teardown failure through its string form', async () => {
    const { ctx, writes, nextUpdatesPoll } = bench()
    const firstPoll = nextUpdatesPoll()
    const fiber = mount(ctx)
    await fiber
    await firstPoll
    failTeardownWith('hub vanished')

    await fiber.dispose()

    expect(writes).toContain('wechat-clawbot: teardown failed (hub vanished)\n')
    expect(await lockExists()).toBe(false)
  })
})
