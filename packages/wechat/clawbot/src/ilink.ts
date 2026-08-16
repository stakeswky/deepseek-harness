/**
 * `IlinkClient`: a minimal HTTP client for the WeChat ClawBot iLink bot API.
 * Pure request/response with runtime JSON validation; no polling loops or
 * session state beyond the adopted `bot_token` and relocated base URL.
 * @module @deepseek-ai/dsh-wechat-clawbot/ilink
 */

import { randomInt, randomUUID } from 'node:crypto'
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import type { IlinkIncomingMessage, IlinkQrcode, IlinkQrcodeStatus, IlinkUpdates } from './types.ts'

/** Public iLink endpoint; deployments override per config (tests point at a mock). */
export const ILINK_DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'

/** Protocol constant sent as `base_info.channel_version` on every POST. */
const CHANNEL_VERSION = '1.0.2'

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
  /**
   * Client-side cap for one long poll; must exceed the server's 35 s hold.
   * Both `getupdates` and `get_qrcode_status` hold the connection open until
   * their event arrives, so both spend this budget rather than the request one.
   */
  pollTimeoutMs: number
  /** Cap for every request the server answers immediately. */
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
   * The adopted session, or `undefined` before a scan installed one. Reports
   * the base URL actually in effect, which differs from the wire `baseurl`
   * when {@link adopt} rejected a malformed relocation.
   */
  get session(): { botToken: string; baseURL: string } | undefined {
    return this.token.length > 0 ? { botToken: this.token, baseURL: this.base } : undefined
  }

  /**
   * Install the token (and optional relocated base URL) a confirmed scan returned.
   * @param botToken - the wire `bot_token`.
   * @param baseurl - optional wire `baseurl` replacing the configured base; a
   *   value `URL.canParse` rejects is ignored and the current base kept, so a
   *   malformed wire relocation cannot break every later request.
   */
  adopt(botToken: string, baseurl?: string): void {
    this.token = botToken
    if (baseurl !== undefined && URL.canParse(baseurl)) this.base = baseurl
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
   * Long-poll whether the QR code was scanned and confirmed. The server holds
   * the connection until the scan lands or its own ~35 s hold elapses, so this
   * spends the long-poll budget; the request budget would expire mid-hold and
   * turn every unscanned wait into a retry.
   * @param qrcode - the poll key from {@link fetchQrcode}.
   * @param signal - optional caller cancellation.
   * @returns the bot token once confirmed; empty object while pending.
   */
  async pollQrcodeStatus(qrcode: string, signal?: AbortSignal): Promise<IlinkQrcodeStatus> {
    const body = await this.request(`/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`, undefined, this.options.pollTimeoutMs, signal)
    const botToken = stringField(body, 'bot_token')
    if (botToken === undefined || botToken.length === 0) return {}
    const baseurl = stringField(body, 'baseurl')
    return { botToken, ...baseurl !== undefined && baseurl.length > 0 ? { baseurl } : {} }
  }

  /**
   * Long-poll for inbound messages. An empty batch after the server's ~35 s
   * hold is a normal return, not an error, and may omit `get_updates_buf` (the
   * previous cursor stays in effect). A batch that DELIVERS messages without a
   * string `get_updates_buf` is `ILINK_PROTOCOL`: retrying such a batch on the
   * stale cursor would redeliver it every poll.
   * @param cursor - the last `get_updates_buf`; empty string on the first call.
   * @param signal - optional caller cancellation.
   * @returns the advanced cursor and the inbound batch.
   */
  async getUpdates(cursor: string, signal?: AbortSignal): Promise<IlinkUpdates> {
    const body = await this.request('/ilink/bot/getupdates', {
      get_updates_buf: cursor,
      base_info: { channel_version: CHANNEL_VERSION },
    }, this.options.pollTimeoutMs, signal)
    const next = stringField(body, 'get_updates_buf')
    const record = body as { msgs?: unknown }
    const msgs: unknown[] = Array.isArray(record.msgs) ? record.msgs : []
    if (next === undefined && msgs.length > 0) {
      throw new IlinkError('getupdates delivered messages without a get_updates_buf cursor', 'ILINK_PROTOCOL')
    }
    return {
      cursor: next ?? cursor,
      messages: msgs.filter((message): message is IlinkIncomingMessage => typeof message === 'object' && message !== null),
    }
  }

  /**
   * Send one text reply into a conversation window.
   * @param toUserId - wire user id of the recipient (the inbound `from_user_id`).
   * @param contextToken - the inbound message's `context_token`, echoed as required.
   * @param text - reply text.
   * @param signal - optional caller cancellation.
   */
  async sendText(toUserId: string, contextToken: string, text: string, signal?: AbortSignal): Promise<void> {
    await this.request('/ilink/bot/sendmessage', {
      msg: {
        from_user_id: '',
        to_user_id: toUserId,
        client_id: randomUUID(),
        message_type: 2,
        message_state: 2,
        context_token: contextToken,
        item_list: [{ type: 1, text_item: { text } }],
      },
      base_info: { channel_version: CHANNEL_VERSION },
    }, this.options.requestTimeoutMs, signal)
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
 * matches by code, so an outer deadline armed with the same `'ILINK_TIMEOUT'`
 * code (the login scan window) is also claimed here as `ILINK_TIMEOUT`; the
 * login layer re-checks its own guard to attribute such a timeout to the scan
 * window. A differently-tagged abort is `ILINK_ABORTED`; a throw with the
 * signal not aborted is a transport failure.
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
