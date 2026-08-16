/**
 * Wire types for Tencent's WeChat ClawBot iLink bot HTTP API
 * (`ilinkai.weixin.qq.com`). Field names mirror the wire JSON.
 * @module @deepseek-ai/dsh-wechat-clawbot/types
 */

/** One entry of a message's `item_list`; only `type === 1` text items are consumed. */
export interface IlinkItem {
  type?: number
  text_item?: { text?: string }
}

/** One inbound message from `getupdates`. `message_type === 2` marks the bot's own echo. */
export interface IlinkIncomingMessage {
  message_type?: number
  item_list?: IlinkItem[]
  /** Must be echoed on the reply to associate it with the conversation window. */
  context_token?: string
  ilink_user_id?: string
  from_user_id?: string
  to_user_id?: string
  /**
   * Server-assigned message id when present. Community field lists report it,
   * but this project has not observed an inbound message from the real server,
   * so duplicate suppression degrades safely when it is absent.
   */
  msg_id?: string
  /** Millisecond send timestamp when present; part of the fallback dedupe key. */
  create_time_ms?: number
}

/** Parsed `get_bot_qrcode` response: the poll key and the content to render as a QR image. */
export interface IlinkQrcode {
  qrcode: string
  content: string
}

/** Parsed `get_qrcode_status` response; `botToken` present only once the user confirmed. */
export interface IlinkQrcodeStatus {
  botToken?: string
  baseurl?: string
}

/** Parsed `getupdates` response: the advanced cursor plus zero or more inbound messages. */
export interface IlinkUpdates {
  cursor: string
  messages: IlinkIncomingMessage[]
}
