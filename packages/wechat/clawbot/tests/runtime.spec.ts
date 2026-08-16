import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import type { ConversationHub } from '../src/hub.ts'
import { IlinkError } from '../src/ilink.ts'
import type { IlinkClient } from '../src/ilink.ts'
import type { LoginIo } from '../src/login.ts'
import { WechatChannelRuntime } from '../src/runtime.ts'
import type { RuntimeOptions } from '../src/runtime.ts'
import type { SessionState } from '../src/state.ts'
import type { IlinkIncomingMessage, IlinkQrcode, IlinkQrcodeStatus, IlinkUpdates } from '../src/types.ts'

const defaultOptions: RuntimeOptions = {
  scanTimeoutMs: 600_000,
  statusPollIntervalMs: 2_000,
  retryInitialMs: 1_000,
  retryMaxMs: 8_000,
  dedupe: { ttlMs: 300_000, maxEntries: 1_000 },
}

/** The client slice the runtime drives, with observable mocks. */
interface FakeClient {
  authenticated: boolean
  session: { botToken: string; baseURL: string } | undefined
  fetchQrcode: Mock<(signal?: AbortSignal) => Promise<IlinkQrcode>>
  pollQrcodeStatus: Mock<(qrcode: string, signal?: AbortSignal) => Promise<IlinkQrcodeStatus>>
  adopt: Mock<(botToken: string, baseurl?: string) => void>
  getUpdates: Mock<(cursor: string, signal?: AbortSignal) => Promise<IlinkUpdates>>
}

/** The durable-store slice the runtime writes through, with observable mocks. */
interface FakeSink {
  filename: string
  save: Mock<(state: SessionState) => Promise<void>>
  clear: Mock<() => Promise<void>>
}

/** The stderr line the expiry branch writes; it must say the channel stopped, not just that a rescan is due. */
const EXPIRED_LINE = 'wechat-clawbot: WeChat session expired;'
  + " this process's channel has stopped, so restart dsh and rescan the QR code\n"

/** The document path the fake sink reports; clear-failure guidance must name it. */
const STATE_FILENAME = '/state/wechat-clawbot/v1/session.json'

/** The hub slice the runtime drives, with observable mocks. */
interface FakeHub {
  enqueue: Mock<(message: IlinkIncomingMessage) => void>
  disposeAll: Mock<() => Promise<void>>
}

/** Mirror of the real client's stop behavior: park until the signal aborts, then reject `ILINK_ABORTED`. */
function hangUntilAbort<T>(signal?: AbortSignal): Promise<T> {
  return new Promise<T>((_resolve, reject) => {
    signal?.addEventListener('abort', () => {
      reject(new IlinkError('iLink request aborted', 'ILINK_ABORTED'))
    }, { once: true })
  })
}

/**
 * Build a client whose login confirms immediately and whose long poll parks
 * until abort. `adopt` installs the session the real client would expose, so
 * the runtime observes the same authenticated-or-not surface.
 */
function makeClient(): FakeClient {
  const client: FakeClient = {
    authenticated: false,
    session: undefined,
    fetchQrcode: vi.fn((_signal?: AbortSignal) => Promise.resolve({ qrcode: 'poll-key', content: 'qr-content' })),
    pollQrcodeStatus: vi.fn((_qrcode: string, _signal?: AbortSignal) =>
      Promise.resolve<IlinkQrcodeStatus>({ botToken: 't' })),
    adopt: vi.fn((_botToken: string, _baseurl?: string) => undefined),
    getUpdates: vi.fn((_cursor: string, signal?: AbortSignal) => hangUntilAbort<IlinkUpdates>(signal)),
  }
  client.adopt = vi.fn((botToken: string, baseurl?: string) => {
    client.authenticated = true
    client.session = { botToken, baseURL: baseurl ?? 'https://base.test' }
  })
  return client
}

/** One runtime under test plus its observable fakes. */
interface RuntimeHarness {
  runtime: WechatChannelRuntime
  client: FakeClient
  hub: FakeHub
  sink: FakeSink
  writes: string[]
}

function makeRuntime(overrides: Partial<RuntimeOptions> = {}, restoredCursor?: string): RuntimeHarness {
  const client = makeClient()
  const hub: FakeHub = { enqueue: vi.fn(), disposeAll: vi.fn(() => Promise.resolve()) }
  const sink: FakeSink = {
    filename: STATE_FILENAME,
    save: vi.fn((_state: SessionState) => Promise.resolve()),
    clear: vi.fn(() => Promise.resolve()),
  }
  const writes: string[] = []
  const io: LoginIo = { stderr: { write: (chunk: string) => { writes.push(chunk); return true } } }
  const runtime = new WechatChannelRuntime(
    client as unknown as IlinkClient,
    hub as unknown as ConversationHub,
    io,
    { ...defaultOptions, ...overrides },
    sink,
    restoredCursor,
  )
  return { runtime, client, hub, sink, writes }
}

/** Build one wire-valid user message. */
function userMessage(text: string): IlinkIncomingMessage {
  return { from_user_id: 'user-1', context_token: 'token-1', item_list: [{ type: 1, text_item: { text } }] }
}

/** Reduce the write log to the poll-retry warnings. */
function pollFailures(writes: string[]): string[] {
  return writes.filter(chunk => chunk.includes('poll failed'))
}

/** Flush microtasks so promise chains settle between fake-timer advances. */
async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
  await vi.advanceTimersByTimeAsync(0)
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
}

/** Convert a run into an always-resolving settlement probe (no unhandled rejections). */
function observe(promise: Promise<void>): Promise<unknown> {
  return promise.then(() => 'resolved' as const, (error: unknown) => error)
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('WechatChannelRuntime', () => {
  it('filters the bot echo and enqueues only the user message', async () => {
    const { runtime, client, hub } = makeRuntime()
    const echo: IlinkIncomingMessage = { message_type: 2, item_list: [{ type: 1, text_item: { text: 'echo: hi' } }] }
    const inbound = userMessage('hi')
    client.getUpdates.mockImplementationOnce(() => Promise.resolve({ cursor: 'c1', messages: [echo, inbound] }))
    const outcome = observe(runtime.run())
    await settle()

    expect(hub.enqueue).toHaveBeenCalledTimes(1)
    expect(hub.enqueue).toHaveBeenCalledWith(inbound)

    await runtime.dispose()
    expect(await outcome).toBe('resolved')
  })

  it('advances the cursor into the next long poll', async () => {
    const { runtime, client } = makeRuntime()
    client.getUpdates
      .mockImplementationOnce(() => Promise.resolve({ cursor: 'c1', messages: [] }))
      .mockImplementationOnce(() => Promise.resolve({ cursor: 'c2', messages: [] }))
    const outcome = observe(runtime.run())
    await settle()

    expect(client.getUpdates.mock.calls.map(call => call[0])).toEqual(['', 'c1', 'c2'])

    await runtime.dispose()
    expect(await outcome).toBe('resolved')
  })

  it('doubles the retry delay per consecutive failure and resets it after a success', async () => {
    const { runtime, client, writes } = makeRuntime()
    const failure = (): Promise<IlinkUpdates> =>
      Promise.reject(new IlinkError('iLink HTTP 500 on /ilink/bot/getupdates', 'ILINK_HTTP'))
    client.getUpdates
      .mockImplementationOnce(failure)
      .mockImplementationOnce(failure)
      .mockImplementationOnce(() => Promise.resolve({ cursor: 'c1', messages: [] }))
      .mockImplementationOnce(failure)
    const outcome = observe(runtime.run())
    await settle()
    expect(client.getUpdates).toHaveBeenCalledTimes(1)

    // First retry waits retryInitialMs.
    await vi.advanceTimersByTimeAsync(999)
    await settle()
    expect(client.getUpdates).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await settle()
    expect(client.getUpdates).toHaveBeenCalledTimes(2)

    // Second consecutive failure doubles the wait.
    await vi.advanceTimersByTimeAsync(1_999)
    await settle()
    expect(client.getUpdates).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    await settle()
    // The success polls again immediately and the next failure waits retryInitialMs again.
    expect(client.getUpdates).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(1_000)
    await settle()
    expect(client.getUpdates).toHaveBeenCalledTimes(5)

    const failures = pollFailures(writes)
    expect(failures[0]).toContain('retrying in 1000 ms')
    expect(failures[1]).toContain('retrying in 2000 ms')
    expect(failures[2]).toContain('retrying in 1000 ms')
    expect(failures).toHaveLength(3)

    await runtime.dispose()
    expect(await outcome).toBe('resolved')
  })

  it('caps the retry delay at retryMaxMs', async () => {
    const { runtime, client, writes } = makeRuntime({ retryMaxMs: 2_500 })
    const failure = (): Promise<IlinkUpdates> =>
      Promise.reject(new IlinkError('iLink request failed: fetch failed', 'ILINK_HTTP'))
    client.getUpdates
      .mockImplementationOnce(failure)
      .mockImplementationOnce(failure)
      .mockImplementationOnce(failure)
      .mockImplementationOnce(failure)
    const outcome = observe(runtime.run())
    await settle()
    expect(client.getUpdates).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    await settle()
    expect(client.getUpdates).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(2_000)
    await settle()
    expect(client.getUpdates).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(2_500)
    await settle()
    expect(client.getUpdates).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(2_500)
    await settle()
    expect(client.getUpdates).toHaveBeenCalledTimes(5)

    const failures = pollFailures(writes)
    expect(failures.map(chunk => / in (\d+) ms/.exec(chunk)?.[1])).toEqual(['1000', '2000', '2500', '2500'])

    await runtime.dispose()
    expect(await outcome).toBe('resolved')
  })

  it('renders a non-Error rejection in the retry warning', async () => {
    const { runtime, client, writes } = makeRuntime()
    client.getUpdates.mockImplementationOnce(async () => { throw 'wire glitch' })
    const outcome = observe(runtime.run())
    await settle()

    expect(pollFailures(writes)).toEqual(['wechat-clawbot: poll failed (wire glitch); retrying in 1000 ms\n'])

    await runtime.dispose()
    expect(await outcome).toBe('resolved')
  })

  it('reports an expired session and stops polling', async () => {
    const { runtime, client, writes } = makeRuntime()
    client.getUpdates.mockImplementationOnce(() =>
      Promise.reject(new IlinkError('iLink bot session expired; rescan required', 'ILINK_SESSION_EXPIRED')))
    const outcome = observe(runtime.run())
    await settle()

    expect(await outcome).toBe('resolved')
    expect(writes).toContain(EXPIRED_LINE)
    expect(client.getUpdates).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(60_000)
    await settle()
    expect(client.getUpdates).toHaveBeenCalledTimes(1)
  })

  it('aborts the in-flight poll on dispose, drains the hub, and memoizes the disposal', async () => {
    const { runtime, client, hub, writes } = makeRuntime()
    const outcome = observe(runtime.run())
    await settle()
    expect(client.getUpdates).toHaveBeenCalledTimes(1)
    expect(runtime.stopped).toBe(false)

    const first = runtime.dispose()
    const second = runtime.dispose()
    expect(second).toBe(first)
    await first

    expect(runtime.stopped).toBe(true)
    expect(hub.disposeAll).toHaveBeenCalledTimes(1)
    expect(await outcome).toBe('resolved')
    expect(pollFailures(writes)).toEqual([])
    // A settled disposal still hands back the same promise.
    expect(runtime.dispose()).toBe(first)
    expect(hub.disposeAll).toHaveBeenCalledTimes(1)
  })

  it('resolves run() cleanly when disposed during the QR login', async () => {
    const { runtime, client, writes } = makeRuntime()
    client.pollQrcodeStatus.mockImplementation((_qrcode, signal) => hangUntilAbort<IlinkQrcodeStatus>(signal))
    const outcome = observe(runtime.run())
    await settle()

    await runtime.dispose()
    expect(await outcome).toBe('resolved')
    expect(client.getUpdates).not.toHaveBeenCalled()
    // Only the QR code and the scan hint reached the terminal; no failure line.
    expect(writes).toHaveLength(2)
    expect(writes.some(chunk => chunk.includes('failed'))).toBe(false)
  })

  it('resolves run() cleanly when the login surfaces a bare abort', async () => {
    const { runtime, client } = makeRuntime()
    client.fetchQrcode.mockImplementationOnce(() =>
      Promise.reject(new IlinkError('iLink request aborted', 'ILINK_ABORTED')))

    expect(await observe(runtime.run())).toBe('resolved')
    expect(client.getUpdates).not.toHaveBeenCalled()
  })

  it('rethrows a terminal login failure', async () => {
    const { runtime, client } = makeRuntime()
    client.fetchQrcode.mockImplementationOnce(() =>
      Promise.reject(new IlinkError('iLink HTTP 500 on /ilink/bot/get_bot_qrcode', 'ILINK_HTTP')))

    const result = await observe(runtime.run())
    expect(result).toBeInstanceOf(IlinkError)
    expect((result as IlinkError).code).toBe('ILINK_HTTP')
    expect(client.getUpdates).not.toHaveBeenCalled()
  })

  it('exits the loop cleanly on a bare abort from the long poll', async () => {
    const { runtime, client, writes } = makeRuntime()
    client.getUpdates.mockImplementationOnce(() =>
      Promise.reject(new IlinkError('iLink request aborted', 'ILINK_ABORTED')))
    const outcome = observe(runtime.run())
    await settle()

    expect(await outcome).toBe('resolved')
    expect(client.getUpdates).toHaveBeenCalledTimes(1)
    expect(pollFailures(writes)).toEqual([])
  })

  it('stays silent about a poll error that surfaces after disposal began', async () => {
    const { runtime, client, writes } = makeRuntime()
    const gate = Promise.withResolvers<IlinkUpdates>()
    client.getUpdates.mockImplementationOnce(() => gate.promise)
    const outcome = observe(runtime.run())
    await settle()
    expect(client.getUpdates).toHaveBeenCalledTimes(1)

    const disposal = runtime.dispose()
    gate.reject(new IlinkError('iLink HTTP 502 on /ilink/bot/getupdates', 'ILINK_HTTP'))
    await disposal
    expect(await outcome).toBe('resolved')
    expect(pollFailures(writes)).toEqual([])
    expect(client.getUpdates).toHaveBeenCalledTimes(1)
  })

  it('stops retrying when disposed during the backoff pause', async () => {
    const { runtime, client, writes } = makeRuntime()
    client.getUpdates.mockImplementationOnce(() =>
      Promise.reject(new IlinkError('iLink HTTP 500 on /ilink/bot/getupdates', 'ILINK_HTTP')))
    const outcome = observe(runtime.run())
    await settle()
    expect(pollFailures(writes)).toHaveLength(1)

    await runtime.dispose()
    expect(await outcome).toBe('resolved')
    expect(client.getUpdates).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(60_000)
    await settle()
    expect(client.getUpdates).toHaveBeenCalledTimes(1)
    expect(pollFailures(writes)).toHaveLength(1)
  })

  it('resumes an adopted session without a second scan', async () => {
    const { runtime, client, sink, writes } = makeRuntime()
    client.authenticated = true
    client.session = { botToken: 'stored', baseURL: 'https://base.test' }
    const outcome = observe(runtime.run())
    await settle()

    expect(client.fetchQrcode).not.toHaveBeenCalled()
    expect(writes).toEqual(['wechat-clawbot: resumed the stored WeChat session; no scan needed\n'])
    expect(client.getUpdates).toHaveBeenCalledTimes(1)
    // Nothing changed yet, so the resumed run leaves the stored document alone.
    expect(sink.save).not.toHaveBeenCalled()

    await runtime.dispose()
    expect(await outcome).toBe('resolved')
  })

  it('starts the first long poll from the restored cursor', async () => {
    const { runtime, client } = makeRuntime({}, 'stored-cursor')
    client.authenticated = true
    client.session = { botToken: 'stored', baseURL: 'https://base.test' }
    const outcome = observe(runtime.run())
    await settle()

    expect(client.getUpdates.mock.calls.map(call => call[0])).toEqual(['stored-cursor'])

    await runtime.dispose()
    expect(await outcome).toBe('resolved')
  })

  it('stores the session as soon as the scan confirms it', async () => {
    const { runtime, sink } = makeRuntime()
    const outcome = observe(runtime.run())
    await settle()

    expect(sink.save).toHaveBeenCalledTimes(1)
    expect(sink.save).toHaveBeenCalledWith({ botToken: 't', baseURL: 'https://base.test', cursor: '' })

    await runtime.dispose()
    expect(await outcome).toBe('resolved')
  })

  it('stores the advanced cursor and skips the round that did not move it', async () => {
    const { runtime, client, sink } = makeRuntime()
    client.getUpdates
      .mockImplementationOnce(() => Promise.resolve({ cursor: 'c1', messages: [] }))
      .mockImplementationOnce(() => Promise.resolve({ cursor: 'c1', messages: [] }))
    const outcome = observe(runtime.run())
    await settle()

    expect(client.getUpdates).toHaveBeenCalledTimes(3)
    expect(sink.save.mock.calls.map(([state]) => state.cursor)).toEqual(['', 'c1'])

    await runtime.dispose()
    expect(await outcome).toBe('resolved')
  })

  it('stores the cursor only after the batch reached the hub', async () => {
    const { runtime, client, hub, sink } = makeRuntime()
    client.getUpdates.mockImplementationOnce(() =>
      Promise.resolve({ cursor: 'c1', messages: [userMessage('hi')] }))
    const outcome = observe(runtime.run())
    await settle()

    expect(hub.enqueue).toHaveBeenCalledTimes(1)
    // The login save plus the cursor save; only the latter races the dispatch.
    expect(sink.save).toHaveBeenCalledTimes(2)
    // A crash between dispatch and store replays the batch, which dedupe absorbs;
    // the reverse order would drop the batch outright.
    expect(Math.max(...hub.enqueue.mock.invocationCallOrder))
      .toBeLessThan(Math.max(...sink.save.mock.invocationCallOrder))

    await runtime.dispose()
    expect(await outcome).toBe('resolved')
  })

  it('warns once when the store keeps refusing the session', async () => {
    const { runtime, client, sink, writes } = makeRuntime()
    sink.save.mockRejectedValue(new Error('disk full'))
    client.getUpdates
      .mockImplementationOnce(() => Promise.resolve({ cursor: 'c1', messages: [] }))
      .mockImplementationOnce(() => Promise.resolve({ cursor: 'c2', messages: [] }))
    const outcome = observe(runtime.run())
    await settle()

    expect(sink.save).toHaveBeenCalledTimes(3)
    expect(writes.filter(chunk => chunk.includes('could not save'))).toEqual([
      'wechat-clawbot: could not save the stored session (disk full);'
      + ' this run continues but the next start will need a fresh scan\n',
    ])
    expect(client.getUpdates).toHaveBeenCalledTimes(3)

    await runtime.dispose()
    expect(await outcome).toBe('resolved')
  })

  it('drops the stored session when the server expires it', async () => {
    const { runtime, client, sink, writes } = makeRuntime()
    client.getUpdates.mockImplementationOnce(() =>
      Promise.reject(new IlinkError('iLink bot session expired; rescan required', 'ILINK_SESSION_EXPIRED')))
    const outcome = observe(runtime.run())
    await settle()

    expect(await outcome).toBe('resolved')
    expect(sink.clear).toHaveBeenCalledTimes(1)
    expect(writes).toContain(EXPIRED_LINE)
  })

  it('warns when dropping the expired session fails', async () => {
    const { runtime, client, sink, writes } = makeRuntime()
    sink.clear.mockImplementationOnce(async () => { throw 'store vanished' })
    client.getUpdates.mockImplementationOnce(() =>
      Promise.reject(new IlinkError('iLink bot session expired; rescan required', 'ILINK_SESSION_EXPIRED')))
    const outcome = observe(runtime.run())
    await settle()

    expect(await outcome).toBe('resolved')
    expect(writes).toContain(
      'wechat-clawbot: could not clear the stored session (store vanished);'
      + ` the next start will resume the rejected session until ${STATE_FILENAME} is deleted\n`,
    )
  })

  it('still reports a failed clear after a failed save silenced nothing else', async () => {
    // The two failures carry opposite guidance, so one must never mask the
    // other: a save failure costs a rescan, an unclearable document costs a
    // restart that resumes the token the server just rejected.
    const { runtime, client, sink, writes } = makeRuntime()
    sink.save.mockRejectedValue(new Error('disk full'))
    sink.clear.mockRejectedValue(new Error('read-only file system'))
    client.getUpdates.mockImplementationOnce(() =>
      Promise.reject(new IlinkError('iLink bot session expired; rescan required', 'ILINK_SESSION_EXPIRED')))
    const outcome = observe(runtime.run())
    await settle()

    expect(await outcome).toBe('resolved')
    expect(writes).toContain(
      'wechat-clawbot: could not save the stored session (disk full);'
      + ' this run continues but the next start will need a fresh scan\n',
    )
    expect(writes).toContain(
      'wechat-clawbot: could not clear the stored session (read-only file system);'
      + ` the next start will resume the rejected session until ${STATE_FILENAME} is deleted\n`,
    )
  })

  it('enqueues a redelivered message only once', async () => {
    const { runtime, client, hub } = makeRuntime()
    const message: IlinkIncomingMessage = { ...userMessage('hi'), msg_id: 'm-1' }
    client.getUpdates
      .mockImplementationOnce(() => Promise.resolve({ cursor: 'c1', messages: [message] }))
      .mockImplementationOnce(() => Promise.resolve({ cursor: 'c2', messages: [message] }))
    const outcome = observe(runtime.run())
    await settle()

    expect(client.getUpdates).toHaveBeenCalledTimes(3)
    expect(hub.enqueue).toHaveBeenCalledTimes(1)

    await runtime.dispose()
    expect(await outcome).toBe('resolved')
  })

  it('honors a stop requested while a batch is dispatched', async () => {
    const { runtime, client, hub } = makeRuntime()
    client.getUpdates.mockImplementationOnce(() =>
      Promise.resolve({ cursor: 'c1', messages: [userMessage('stop me')] }))
    hub.enqueue.mockImplementation(() => { void runtime.dispose() })
    const outcome = observe(runtime.run())
    await settle()

    expect(await outcome).toBe('resolved')
    expect(client.getUpdates).toHaveBeenCalledTimes(1)
    expect(hub.disposeAll).toHaveBeenCalledTimes(1)
  })
})
