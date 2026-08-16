/** Plugin entry: schema-config propagation into the channel pieces and HMR-safe disposal. */

import { mkdtemp, rm } from 'node:fs/promises'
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

const captured = vi.hoisted((): {
  clientOptions: IlinkClientOptions[]
  clients: IlinkClient[]
  runtimeArgs: { client: IlinkClient; hub: ConversationHub; io: LoginIo; options: RuntimeOptions }[]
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
      captured.runtimeArgs.push({ client, hub, io, options })
      captured.runtimes.push(this)
    }
  }
  return { ...actual, WechatChannelRuntime: RecordingWechatChannelRuntime }
})

const LINKED_LINE = 'wechat-clawbot: WeChat linked; forwarding messages to the agent\n'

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

/**
 * Mount the plugin through cordis; the fiber's schema validation fills config
 * defaults. Every mount is directed at {@link stateHome}, so the channel's
 * durable state stays inside this test rather than the developer's harness
 * home, and no two parallel workers address the same state document.
 */
function mount(ctx: Context, config: Partial<plugin.Config> = {}): Fiber & PromiseLike<Fiber> {
  return ctx.plugin(plugin, { statePath: join(stateHome, 'session.json'), ...config } as plugin.Config)
}

/** The runtime instance the mounted plugin constructed, in mount order. */
function mountedRuntime(index = 0): WechatChannelRuntime {
  const runtime = captured.runtimes[index]
  if (runtime === undefined) throw new Error(`no runtime constructed at index ${index}`)
  return runtime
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
    })
    expect(() => new plugin.Config({ pollTimeoutMs: 0 } as never)).toThrow()
    expect(() => new plugin.Config({ retryInitialMs: 1.5 } as never)).toThrow()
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
    })
    await firstPoll

    expect(captured.clientOptions).toEqual([{ baseURL: 'http://127.0.0.1:19', pollTimeoutMs: 33, requestTimeoutMs: 44 }])
    expect(captured.runtimeArgs[0]?.options).toEqual({
      scanTimeoutMs: 11,
      statusPollIntervalMs: 22,
      retryInitialMs: 55,
      retryMaxMs: 66,
      // The dedupe window has no cordis.yml field yet, so it stays at its constant.
      dedupe: { ttlMs: 300_000, maxEntries: 1_000 },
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

    // The HMR reload path: a remount over the same context starts a fresh runtime.
    const secondPoll = nextUpdatesPoll()
    const remounted = mount(ctx)
    await remounted
    await secondPoll
    const second = mountedRuntime(1)
    expect(second).not.toBe(runtime)
    expect(second.stopped).toBe(false)
    expect(writes.filter(chunk => chunk === LINKED_LINE)).toHaveLength(2)

    await remounted.dispose()
    expect(second.stopped).toBe(true)
    await drainEventLoop()
    expect(vi.getTimerCount()).toBe(0)
    expect(unhandled).toEqual([])
  })
})
