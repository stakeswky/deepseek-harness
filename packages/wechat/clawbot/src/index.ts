/**
 * `@deepseek-ai/dsh-wechat-clawbot`: the WeChat ClawBot channel plugin. On
 * mount it runs the terminal QR login against Tencent's iLink bot API, then
 * long-polls inbound WeChat messages, drives one dsh agent per WeChat user,
 * and sends each turn's final assistant text back into the conversation.
 * @module @deepseek-ai/dsh-wechat-clawbot
 */

/** Stable Cordis plugin name. */
export const name = 'wechat-clawbot'

/** Mount the channel. Scaffold no-op; the channel lifecycle replaces it. */
export const apply = (): void => {}
