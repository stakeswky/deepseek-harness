import { renderUnicodeCompact } from 'uqr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IlinkClient, IlinkError } from '../src/ilink.ts'
import type { IlinkClientOptions } from '../src/ilink.ts'
import { loginViaQrcode, sleep } from '../src/login.ts'
import type { LoginIo, LoginOptions } from '../src/login.ts'
import type { IlinkQrcodeStatus } from '../src/types.ts'

const clientOptions: IlinkClientOptions = { baseURL: 'https://ilink.test', pollTimeoutMs: 60_000, requestTimeoutMs: 15_000 }
const loginOptions: LoginOptions = { scanTimeoutMs: 600_000, statusPollIntervalMs: 2_000 }

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

/** stderr capture standing in for the process stream. */
function captureIo(): { io: LoginIo; writes: string[] } {
  const writes: string[] = []
  return { io: { stderr: { write: (chunk: string) => { writes.push(chunk); return true } } }, writes }
}

/** Flush microtasks so promise chains settle between fake-timer advances. */
async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
  await vi.advanceTimersByTimeAsync(0)
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
}

/** Convert a login run into an always-resolving settlement probe (no unhandled rejections). */
function observe(promise: Promise<void>): Promise<unknown> {
  return promise.then(() => 'resolved' as const, (error: unknown) => error)
}

/** Stub `pollQrcodeStatus` to hang until its signal aborts, then reject `ILINK_ABORTED`. */
function stubPollHangingUntilAbort(client: IlinkClient): void {
  vi.spyOn(client, 'pollQrcodeStatus').mockImplementation((_qrcode, signal) =>
    new Promise<IlinkQrcodeStatus>((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        reject(new IlinkError('iLink request aborted', 'ILINK_ABORTED'))
      }, { once: true })
    }))
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('loginViaQrcode', () => {
  it('renders the QR code, polls until confirmed, adopts the token, and reports the link', async () => {
    const client = new IlinkClient(clientOptions)
    const fetchQrcode = vi.spyOn(client, 'fetchQrcode')
      .mockResolvedValue({ qrcode: 'poll-key', content: 'https://weixin.qq.com/x/abc' })
    const poll = vi.spyOn(client, 'pollQrcodeStatus')
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ botToken: 't', baseurl: 'http://b' })
    const adopt = vi.spyOn(client, 'adopt')
    const { io, writes } = captureIo()

    const outcome = observe(loginViaQrcode(client, io, loginOptions))
    await settle()

    expect(fetchQrcode).toHaveBeenCalledWith(expect.any(AbortSignal))
    expect(poll).toHaveBeenCalledTimes(1)
    expect(poll).toHaveBeenCalledWith('poll-key', expect.any(AbortSignal))
    expect(writes[0]).toBe(renderUnicodeCompact('https://weixin.qq.com/x/abc') + '\n')
    expect(writes[0]).toMatch(/[█▀▄]/)
    expect(writes[1]).toContain('scan the QR code')
    expect(writes[1]).toContain('https://weixin.qq.com/x/abc')
    expect(writes).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(2_000)
    await settle()

    expect(await outcome).toBe('resolved')
    expect(poll).toHaveBeenCalledTimes(2)
    expect(adopt).toHaveBeenCalledTimes(1)
    expect(adopt).toHaveBeenCalledWith('t', 'http://b')
    expect(writes[2]).toContain('WeChat linked')
    expect(writes).toHaveLength(3)
  })

  it('waits statusPollIntervalMs before the next status poll', async () => {
    const client = new IlinkClient(clientOptions)
    vi.spyOn(client, 'fetchQrcode').mockResolvedValue({ qrcode: 'k', content: 'c' })
    const poll = vi.spyOn(client, 'pollQrcodeStatus').mockResolvedValue({})
    const controller = new AbortController()
    const { io } = captureIo()

    const outcome = observe(loginViaQrcode(client, io, loginOptions, controller.signal))
    await settle()
    expect(poll).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1_999)
    await settle()
    expect(poll).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    await settle()
    expect(poll).toHaveBeenCalledTimes(2)

    controller.abort()
    const result = await outcome
    expect(result).toBeInstanceOf(IlinkError)
    expect((result as IlinkError).code).toBe('ILINK_ABORTED')
  })

  it('rejects ILINK_TIMEOUT once the scan window elapses without a confirmation', async () => {
    const client = new IlinkClient(clientOptions)
    vi.spyOn(client, 'fetchQrcode').mockResolvedValue({ qrcode: 'k', content: 'c' })
    const poll = vi.spyOn(client, 'pollQrcodeStatus').mockResolvedValue({})
    const { io, writes } = captureIo()

    const outcome = observe(loginViaQrcode(client, io, { scanTimeoutMs: 9_000, statusPollIntervalMs: 2_000 }))
    await settle()
    await vi.advanceTimersByTimeAsync(9_000)

    const result = await outcome
    expect(result).toBeInstanceOf(IlinkError)
    expect((result as IlinkError).code).toBe('ILINK_TIMEOUT')
    // Polls at 0 s, 2 s, 4 s, 6 s, and 8 s; the window elapses mid-pause.
    expect(poll).toHaveBeenCalledTimes(5)
    expect(writes.some(chunk => chunk.includes('WeChat linked'))).toBe(false)
  })

  it('rejects ILINK_ABORTED when the caller aborts during the poll pause', async () => {
    const client = new IlinkClient(clientOptions)
    vi.spyOn(client, 'fetchQrcode').mockResolvedValue({ qrcode: 'k', content: 'c' })
    vi.spyOn(client, 'pollQrcodeStatus').mockResolvedValue({})
    const controller = new AbortController()
    const { io } = captureIo()

    const outcome = observe(loginViaQrcode(client, io, loginOptions, controller.signal))
    await settle()

    controller.abort()
    const result = await outcome
    expect(result).toBeInstanceOf(IlinkError)
    expect((result as IlinkError).code).toBe('ILINK_ABORTED')
  })

  it('keeps ILINK_ABORTED when the caller aborts an in-flight status request', async () => {
    const client = new IlinkClient(clientOptions)
    vi.spyOn(client, 'fetchQrcode').mockResolvedValue({ qrcode: 'k', content: 'c' })
    stubPollHangingUntilAbort(client)
    const controller = new AbortController()
    const { io } = captureIo()

    const outcome = observe(loginViaQrcode(client, io, loginOptions, controller.signal))
    await settle()

    controller.abort()
    const result = await outcome
    expect(result).toBeInstanceOf(IlinkError)
    expect((result as IlinkError).code).toBe('ILINK_ABORTED')
  })

  it('upgrades a client ILINK_ABORTED to ILINK_TIMEOUT once the scan deadline fired', async () => {
    const client = new IlinkClient(clientOptions)
    vi.spyOn(client, 'fetchQrcode').mockResolvedValue({ qrcode: 'k', content: 'c' })
    stubPollHangingUntilAbort(client)
    const { io } = captureIo()

    const outcome = observe(loginViaQrcode(client, io, { scanTimeoutMs: 5_000, statusPollIntervalMs: 2_000 }))
    await settle()
    await vi.advanceTimersByTimeAsync(5_000)

    const result = await outcome
    expect(result).toBeInstanceOf(IlinkError)
    expect((result as IlinkError).code).toBe('ILINK_TIMEOUT')
    expect((result as IlinkError).message).toContain('scan window')
  })

  it('retries after a transient status-poll failure and links on the next round', async () => {
    const client = new IlinkClient(clientOptions)
    vi.spyOn(client, 'fetchQrcode').mockResolvedValue({ qrcode: 'k', content: 'c' })
    const poll = vi.spyOn(client, 'pollQrcodeStatus')
      .mockRejectedValueOnce(new IlinkError('iLink HTTP 500 on /ilink/bot/get_qrcode_status', 'ILINK_HTTP'))
      .mockResolvedValueOnce({ botToken: 't' })
    const adopt = vi.spyOn(client, 'adopt')
    const { io, writes } = captureIo()

    const outcome = observe(loginViaQrcode(client, io, loginOptions))
    await settle()
    expect(poll).toHaveBeenCalledTimes(1)
    expect(writes.some(chunk => chunk.includes('QR status poll failed (iLink HTTP 500 on /ilink/bot/get_qrcode_status); retrying in 2000 ms'))).toBe(true)

    await vi.advanceTimersByTimeAsync(2_000)
    await settle()
    expect(await outcome).toBe('resolved')
    expect(poll).toHaveBeenCalledTimes(2)
    expect(adopt).toHaveBeenCalledWith('t', undefined)
    expect(writes.some(chunk => chunk.includes('WeChat linked'))).toBe(true)
  })

  it('treats a single-request timeout as transient while the scan window is open', async () => {
    const client = new IlinkClient(clientOptions)
    vi.spyOn(client, 'fetchQrcode').mockResolvedValue({ qrcode: 'k', content: 'c' })
    const poll = vi.spyOn(client, 'pollQrcodeStatus')
      .mockRejectedValueOnce(new IlinkError('iLink request timed out on /ilink/bot/get_qrcode_status', 'ILINK_TIMEOUT'))
      .mockResolvedValueOnce({ botToken: 't' })
    const { io, writes } = captureIo()

    const outcome = observe(loginViaQrcode(client, io, loginOptions))
    await settle()
    await vi.advanceTimersByTimeAsync(2_000)
    await settle()
    expect(await outcome).toBe('resolved')
    expect(poll).toHaveBeenCalledTimes(2)
    expect(writes.some(chunk => chunk.includes('QR status poll failed'))).toBe(true)
  })

  it('keeps retrying transient failures until the scan window elapses', async () => {
    const client = new IlinkClient(clientOptions)
    vi.spyOn(client, 'fetchQrcode').mockResolvedValue({ qrcode: 'k', content: 'c' })
    const poll = vi.spyOn(client, 'pollQrcodeStatus')
      .mockRejectedValue(new IlinkError('iLink HTTP 502 on /ilink/bot/get_qrcode_status', 'ILINK_HTTP'))
    const { io, writes } = captureIo()

    const outcome = observe(loginViaQrcode(client, io, { scanTimeoutMs: 5_000, statusPollIntervalMs: 2_000 }))
    await settle()
    await vi.advanceTimersByTimeAsync(5_000)

    const result = await outcome
    expect(result).toBeInstanceOf(IlinkError)
    expect((result as IlinkError).code).toBe('ILINK_TIMEOUT')
    expect((result as IlinkError).message).toContain('scan window')
    // Polls at 0 s, 2 s, and 4 s; every failure warns, and the window elapses mid-pause.
    expect(poll).toHaveBeenCalledTimes(3)
    expect(writes.filter(chunk => chunk.includes('QR status poll failed'))).toHaveLength(3)
  })

  it('rethrows ILINK_SESSION_EXPIRED from the status poll', async () => {
    const client = new IlinkClient(clientOptions)
    vi.spyOn(client, 'fetchQrcode').mockResolvedValue({ qrcode: 'k', content: 'c' })
    vi.spyOn(client, 'pollQrcodeStatus')
      .mockRejectedValueOnce(new IlinkError('iLink bot session expired; rescan required', 'ILINK_SESSION_EXPIRED'))
    const { io, writes } = captureIo()

    const result = await observe(loginViaQrcode(client, io, loginOptions))
    expect(result).toBeInstanceOf(IlinkError)
    expect((result as IlinkError).code).toBe('ILINK_SESSION_EXPIRED')
    expect(writes.some(chunk => chunk.includes('poll failed'))).toBe(false)
  })

  it('renders a non-Error status-poll failure in the retry warning', async () => {
    const client = new IlinkClient(clientOptions)
    vi.spyOn(client, 'fetchQrcode').mockResolvedValue({ qrcode: 'k', content: 'c' })
    vi.spyOn(client, 'pollQrcodeStatus')
      .mockImplementationOnce(async () => { throw 'wire glitch' })
      .mockResolvedValueOnce({ botToken: 't' })
    const { io, writes } = captureIo()

    const outcome = observe(loginViaQrcode(client, io, loginOptions))
    await settle()
    expect(writes.some(chunk => chunk.includes('QR status poll failed (wire glitch)'))).toBe(true)
    await vi.advanceTimersByTimeAsync(2_000)
    await settle()
    expect(await outcome).toBe('resolved')
  })

  it('surfaces the scan-window ILINK_TIMEOUT when the window elapses during the initial QR fetch', async () => {
    const client = new IlinkClient(clientOptions)
    vi.spyOn(client, 'fetchQrcode').mockImplementation(signal =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new IlinkError('iLink request aborted', 'ILINK_ABORTED'))
        }, { once: true })
      }))
    const { io, writes } = captureIo()

    const outcome = observe(loginViaQrcode(client, io, { scanTimeoutMs: 5_000, statusPollIntervalMs: 2_000 }))
    await settle()
    await vi.advanceTimersByTimeAsync(5_000)

    const result = await outcome
    expect(result).toBeInstanceOf(IlinkError)
    expect((result as IlinkError).code).toBe('ILINK_TIMEOUT')
    expect((result as IlinkError).message).toContain('scan window')
    expect(writes).toHaveLength(0)
  })

  it('surfaces ILINK_TIMEOUT when the scan window elapses under a real in-flight request', async () => {
    let calls = 0
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      calls += 1
      if (calls === 1) return Promise.resolve(jsonResponse({ ret: 0, qrcode: 'k', qrcode_img_content: 'content' }))
      return new Promise<Response>((_resolve, reject) => {
        const signal = init.signal as AbortSignal
        const rejectWithReason = (): void => {
          // AbortSignal.reason is typed any; the TimeoutReason under test is an
          // Error, and any other reason maps to undici's plain AbortError.
          const reason: unknown = signal.reason
          reject(reason instanceof Error ? reason : new DOMException('aborted', 'AbortError'))
        }
        if (signal.aborted) {
          rejectWithReason()
          return
        }
        signal.addEventListener('abort', rejectWithReason)
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const client = new IlinkClient(clientOptions)
    const { io, writes } = captureIo()

    const outcome = observe(loginViaQrcode(client, io, { scanTimeoutMs: 5_000, statusPollIntervalMs: 2_000 }))
    await settle()
    expect(calls).toBe(2)
    await vi.advanceTimersByTimeAsync(5_000)

    const result = await outcome
    expect(result).toBeInstanceOf(IlinkError)
    expect((result as IlinkError).code).toBe('ILINK_TIMEOUT')
    expect(writes.some(chunk => chunk.includes('WeChat linked'))).toBe(false)
  })
})

describe('sleep', () => {
  it('rejects with the standard AbortError when the signal is already aborted with a non-Error reason', async () => {
    const controller = new AbortController()
    controller.abort('caller stop token')

    const outcome = sleep(2_000, controller.signal)
    await expect(outcome).rejects.toMatchObject({ name: 'AbortError' })
    expect(vi.getTimerCount()).toBe(0)
  })
})
