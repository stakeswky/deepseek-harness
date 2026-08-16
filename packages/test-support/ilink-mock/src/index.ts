/**
 * Scriptable mock of Tencent's iLink ClawBot bot HTTP API
 * (`get_bot_qrcode` / `get_qrcode_status` / `getupdates` / `sendmessage`) for
 * WeChat channel tests: the QR scan confirms on the first status poll (or
 * holds pending in scan-only mode), `injectMessage` feeds the long poll —
 * waking a parked one immediately and serving each message verbatim — a
 * scripted poll ordinal fails the long poll with the session-expired code,
 * and every `sendmessage` is recorded.
 *
 * @module @deepseek-ai/dsh-ilink-mock
 */

import { createServer } from 'node:http'
import type { ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** One `item_list` entry on an inbound or outbound wire message. */
export interface IlinkMockItem {
  type?: number
  text_item?: { text?: string }
}

/** One inbound wire message the mock serves through `getupdates`. */
export interface IlinkMockMessage {
  message_type?: number
  context_token?: string
  from_user_id?: string
  to_user_id?: string
  ilink_user_id?: string
  /** Server-assigned message id, served verbatim so a scenario can redeliver one message twice. */
  msg_id?: string
  /** Millisecond send timestamp, served verbatim beside {@link IlinkMockMessage.msg_id}. */
  create_time_ms?: number
  item_list?: IlinkMockItem[]
}

/** The `sendmessage` payload's wire `msg` as the client sent it. */
export interface IlinkMockSentMsg {
  from_user_id?: string
  to_user_id?: string
  client_id?: string
  message_type?: number
  message_state?: number
  context_token?: string
  item_list?: IlinkMockItem[]
}

/** One recorded `sendmessage` request: its bearer header and wire `msg`. */
export interface IlinkMockSendRecord {
  /** The request's `authorization` header; `undefined` when the client sent none. */
  authorization: string | undefined
  /** The parsed wire `msg`; `{}` when the body omitted it. */
  msg: IlinkMockSentMsg
}

/** Behavior script for one mock instance. */
export interface IlinkMockScript {
  /** Content `get_bot_qrcode` returns for terminal rendering. */
  qrcodeContent?: string
  /** Hold `get_qrcode_status` at pending forever (a boot that only reaches the scan prompt). */
  scanOnly?: boolean
  /** Bot token a confirmed scan returns. */
  botToken?: string
  /**
   * Poll ordinal, counted from 1, at which `getupdates` starts answering
   * `{ ret: -14 }` (session expired). The Nth poll and every later one fail,
   * so `1` expires the very first poll and `2` lets exactly one poll through
   * first. Expiry precedes the queue: a message injected before the Nth poll
   * is never served. When omitted, no poll expires.
   */
  expireUpdatesAfter?: number
}

/** Running mock server: recorded traffic plus the message-injection control. */
export interface IlinkMockServer {
  /** Base URL on a dynamic loopback port. */
  url: string
  /** Request paths in arrival order. */
  paths: string[]
  /** Recorded `sendmessage` requests in arrival order. */
  sent: IlinkMockSendRecord[]
  /** Resolves when the first `sendmessage` arrives. */
  firstSendmessage: Promise<void>
  /** Number of currently parked `getupdates` responses; lets tests sequence park/abort windows deterministically. */
  pendingPolls(): number
  /** Queue one inbound message; a parked long poll is answered immediately. */
  injectMessage(message: IlinkMockMessage): void
  /** Stop listening and force-close parked connections; idempotent. */
  close(): Promise<void>
}

const DEFAULT_QRCODE_CONTENT = 'https://weixin.qq.com/x/ilink-mock'
const DEFAULT_BOT_TOKEN = 'ilink-mock-bot-token'

/** Poll ordinal an unscripted mock never reaches, so `getupdates` keeps serving. */
const NEVER_EXPIRE = Number.POSITIVE_INFINITY

/** Wire `ret` for a lapsed bot session; the channel treats it as rescan-required. */
const RET_SESSION_EXPIRED = -14

/**
 * Start the scripted iLink mock on a dynamic loopback port.
 * @param script - QR content, scan-only mode, and bot token overrides.
 * @returns the running server's URL, request records, and controls.
 */
export async function startIlinkMock(script: IlinkMockScript = {}): Promise<IlinkMockServer> {
  const qrcodeContent = script.qrcodeContent ?? DEFAULT_QRCODE_CONTENT
  const botToken = script.botToken ?? DEFAULT_BOT_TOKEN
  const scanOnly = script.scanOnly ?? false
  const expireUpdatesAfter = script.expireUpdatesAfter ?? NEVER_EXPIRE
  const paths: string[] = []
  const sent: IlinkMockSendRecord[] = []
  const queue: IlinkMockMessage[] = []
  const parked: ServerResponse[] = []
  let cursor = 0
  let updatesPolls = 0
  const firstSend: PromiseWithResolvers<void> = Promise.withResolvers()

  const respond = (response: ServerResponse, body: unknown): void => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body))
  }

  /** Answer one `getupdates` with everything queued and a fresh cursor. */
  const serveUpdates = (response: ServerResponse): void => {
    cursor += 1
    respond(response, { ret: 0, get_updates_buf: `cursor-${cursor}`, msgs: queue.splice(0) })
  }

  const injectMessage = (message: IlinkMockMessage): void => {
    queue.push(message)
    const waiting = parked.shift()
    if (waiting !== undefined) serveUpdates(waiting)
  }

  const server = createServer((request, response) => {
    /* v8 ignore next -- node:http always sets url on server-received requests; the ?? narrows its client-side-optional type. */
    const path = request.url ?? ''
    paths.push(path)
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      if (path.startsWith('/ilink/bot/get_bot_qrcode')) {
        respond(response, { ret: 0, qrcode: 'ilink-mock-poll-key', qrcode_img_content: qrcodeContent })
        return
      }
      if (path.startsWith('/ilink/bot/get_qrcode_status')) {
        respond(response, scanOnly ? { ret: 0 } : { ret: 0, bot_token: botToken })
        return
      }
      if (path.startsWith('/ilink/bot/getupdates')) {
        updatesPolls += 1
        // An expired session answers before the queue is consulted and never
        // parks: the real server rejects the poll instead of holding it open.
        if (updatesPolls >= expireUpdatesAfter) {
          respond(response, { ret: RET_SESSION_EXPIRED })
          return
        }
        if (queue.length > 0) {
          serveUpdates(response)
          return
        }
        parked.push(response)
        // An aborted parked poll must not swallow a later injection: drop it
        // from the wake list so the message stays queued for the next poll.
        response.once('close', () => {
          const index = parked.indexOf(response)
          if (index >= 0) parked.splice(index, 1)
        })
        return
      }
      if (path.startsWith('/ilink/bot/sendmessage')) {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { msg?: IlinkMockSentMsg }
        sent.push({ authorization: request.headers.authorization, msg: body.msg ?? {} })
        respond(response, { ret: 0 })
        firstSend.resolve()
        return
      }
      // Every test-support mock server shares this 404 tail and close/listen
      // plumbing (llm-mock-server is the template); each mock stays self-contained.
      /* jscpd:ignore-start */
      response.writeHead(404)
      response.end()
    })
  })

  let closing: Promise<void> | undefined
  const close = (): Promise<void> => (closing ??= new Promise((resolveClose) => {
    server.close(() => { resolveClose() })
    server.closeAllConnections()
  }))

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  /* jscpd:ignore-end */

  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}`,
    paths,
    sent,
    firstSendmessage: firstSend.promise,
    pendingPolls: () => parked.length,
    injectMessage,
    close,
  }
}
