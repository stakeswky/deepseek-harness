/**
 * `IlinkClient`: a minimal HTTP client for the WeChat ClawBot iLink bot API.
 * Pure request/response with runtime JSON validation; no polling loops or
 * session state beyond the adopted `bot_token` and relocated base URL.
 * @module @deepseek-ai/dsh-wechat-clawbot/ilink
 */

import { randomInt } from 'node:crypto'
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import type { IlinkQrcode, IlinkQrcodeStatus } from './types.ts'

/** Public iLink endpoint; deployments override per config (tests point at a mock). */
export const ILINK_DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'

/** Protocol constant selecting the personal-account bot QR flow. */
const BOT_TYPE = 3

/** Failure taxonomy for one iLink request. */
export type IlinkErrorCode =
  | 'ILINK_HTTP'            // transport failure or non-2xx status
  | 'ILINK_PROTOCOL'        // body is not the JSON the endpoint promises
  | 'ILINK_API'             // wire `ret` is a non-zero application error
  | 'ILINK_SESSION_EXPIRED' // wire `ret === -14`: the bot token lapsed, rescan required
  | 'ILINK_ABORTED'         // the caller's signal aborted the request
  | 'ILINK_TIMEOUT'         // this client's own deadline elapsed

/** Error thrown by every {@link IlinkClient} method, tagged with {@link IlinkErrorCode}. */
export class IlinkError extends Error {
  /**
   * @param message - human-readable failure description.
   * @param code - the {@link IlinkErrorCode} classifying this failure.
   * @param options - standard error options; `cause` carries the underlying throw.
   */
  constructor(message: string, readonly code: IlinkErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'IlinkError'
  }
}

/** Wire `ret` signalling an expired bot session. */
const RET_SESSION_EXPIRED = -14

/** Resolved client options; the plugin's `apply` fills config defaults. */
export interface IlinkClientOptions {
  /** Endpoint base; a confirmed QR scan may relocate it via `adopt`. */
  baseURL: string
  /** Client-side cap for one `getupdates` long poll; must exceed the server's 35 s hold. */
  pollTimeoutMs: number
  /** Cap for every other request. */
  requestTimeoutMs: number
}

/** The iLink HTTP client. One instance per channel; `adopt` installs the scanned token. */
export class IlinkClient {
  private token = ''
  private base: string

  /** @param options - resolved endpoint base and timeout caps. */
  constructor(private readonly options: IlinkClientOptions) {
    this.base = options.baseURL
  }

  /** True once a confirmed QR scan installed a bot token. */
  get authenticated(): boolean {
    return this.token.length > 0
  }

  /**
   * Install the token (and optional relocated base URL) a confirmed scan returned.
   * @param botToken - the wire `bot_token`.
   * @param baseurl - optional wire `baseurl` replacing the configured base.
   */
  adopt(botToken: string, baseurl?: string): void {
    this.token = botToken
    if (baseurl !== undefined && baseurl.length > 0) this.base = baseurl
  }

  /**
   * Fetch a fresh login QR code.
   * @param signal - optional caller cancellation.
   * @returns the poll key and the content to render as a QR image.
   */
  async fetchQrcode(signal?: AbortSignal): Promise<IlinkQrcode> {
    const body = await this.request(`/ilink/bot/get_bot_qrcode?bot_type=${BOT_TYPE}`, undefined, this.options.requestTimeoutMs, signal)
    const qrcode = stringField(body, 'qrcode')
    const content = stringField(body, 'qrcode_img_content')
    if (qrcode === undefined || content === undefined) {
      throw new IlinkError('get_bot_qrcode returned no qrcode/qrcode_img_content', 'ILINK_PROTOCOL')
    }
    return { qrcode, content }
  }

  /**
   * Poll whether the QR code was scanned and confirmed.
   * @param qrcode - the poll key from {@link fetchQrcode}.
   * @param signal - optional caller cancellation.
   * @returns the bot token once confirmed; empty object while pending.
   */
  async pollQrcodeStatus(qrcode: string, signal?: AbortSignal): Promise<IlinkQrcodeStatus> {
    const body = await this.request(`/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`, undefined, this.options.requestTimeoutMs, signal)
    const botToken = stringField(body, 'bot_token')
    if (botToken === undefined || botToken.length === 0) return {}
    const baseurl = stringField(body, 'baseurl')
    return { botToken, ...baseurl !== undefined && baseurl.length > 0 ? { baseurl } : {} }
  }

  /** Per-request headers; `X-WECHAT-UIN` is regenerated every call per protocol. */
  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      'accept': 'application/json',
      'AuthorizationType': 'ilink_bot_token',
      'X-WECHAT-UIN': Buffer.from(String(randomInt(0, 4_294_967_296))).toString('base64'),
      ...this.token.length > 0 ? { 'authorization': `Bearer ${this.token}` } : {},
    }
  }

  /**
   * One HTTP round trip with timeout, error taxonomy, and `ret` validation.
   * @param path - endpoint path (plus query for GETs).
   * @param payload - JSON body; `undefined` sends a GET.
   * @param timeoutMs - this request's deadline.
   * @param signal - optional caller cancellation composed with the deadline.
   * @returns the parsed JSON body with `ret` already checked.
   */
  private async request(path: string, payload: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    using guard = deadline(signal, timeoutMs, 'ILINK_TIMEOUT')
    let response: Response
    try {
      response = await fetch(`${this.base}${path}`, {
        method: payload === undefined ? 'GET' : 'POST',
        redirect: 'error',
        headers: this.headers(),
        ...payload === undefined ? {} : { body: JSON.stringify(payload) },
        signal: guard.signal,
      })
    } catch (error: unknown) {
      throw translateAbortOrNetwork(error, guard.signal, path)
    }
    if (!response.ok) {
      throw new IlinkError(`iLink HTTP ${response.status} on ${path}`, 'ILINK_HTTP')
    }
    let body: unknown
    try {
      body = await response.json()
    } catch (error: unknown) {
      throw translateAbortOrBody(error, guard.signal, path)
    }
    if (typeof body !== 'object' || body === null) {
      throw new IlinkError(`iLink returned a non-object body on ${path}`, 'ILINK_PROTOCOL')
    }
    const ret = (body as { ret?: unknown }).ret
    if (typeof ret === 'number' && ret !== 0) {
      if (ret === RET_SESSION_EXPIRED) {
        throw new IlinkError('iLink bot session expired; rescan required', 'ILINK_SESSION_EXPIRED')
      }
      throw new IlinkError(`iLink error ret=${ret} on ${path}`, 'ILINK_API')
    }
    return body
  }
}

/** Read an optional string field off a validated-object wire body. */
function stringField(body: unknown, key: string): string | undefined {
  const value = (body as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : undefined
}

/**
 * Translate a thrown fetch error, classified by the deadline signal rather than
 * the thrown value (request-phase fetch rejects with the abort reason while the
 * body reader surfaces a bare AbortError). `timeoutOf(signal, 'ILINK_TIMEOUT')`
 * recovering OUR reason means this client's deadline fired; any other abort —
 * an upstream cancel or an outer deadline under nesting — is `ILINK_ABORTED`;
 * a throw with the signal not aborted is a transport failure.
 */
function translateAbortOrNetwork(error: unknown, signal: AbortSignal, path: string): IlinkError {
  const timeout = timeoutOf(signal, 'ILINK_TIMEOUT')
  if (timeout !== undefined) return new IlinkError(`iLink request timed out on ${path}`, 'ILINK_TIMEOUT', { cause: timeout })
  if (signal.aborted) return new IlinkError('iLink request aborted', 'ILINK_ABORTED', { cause: error })
  return new IlinkError(`iLink request failed: ${String(error)}`, 'ILINK_HTTP', { cause: error })
}

/** Body-read variant of {@link translateAbortOrNetwork}: non-abort failures are protocol errors. */
function translateAbortOrBody(error: unknown, signal: AbortSignal, path: string): IlinkError {
  const timeout = timeoutOf(signal, 'ILINK_TIMEOUT')
  if (timeout !== undefined) return new IlinkError(`iLink request timed out on ${path}`, 'ILINK_TIMEOUT', { cause: timeout })
  if (signal.aborted) return new IlinkError('iLink request aborted', 'ILINK_ABORTED', { cause: error })
  return new IlinkError(`iLink returned an unprocessable body on ${path}`, 'ILINK_PROTOCOL', { cause: error })
}
