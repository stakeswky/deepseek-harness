/**
 * `WechatChannelRuntime`: owns the login-then-poll lifecycle. One instance per
 * mounted plugin; `dispose` interrupts every wait and drains the hub.
 * @module @deepseek-ai/dsh-wechat-clawbot/runtime
 */

import type { ConversationHub } from './hub.ts'
import { IlinkError } from './ilink.ts'
import type { IlinkClient } from './ilink.ts'
import { loginViaQrcode, sleep } from './login.ts'
import type { LoginIo, LoginOptions } from './login.ts'

/** Poll-loop pacing, filled from plugin config. */
export interface RuntimeOptions extends LoginOptions {
  /** First retry delay after a failed poll; doubles per consecutive failure. */
  retryInitialMs: number
  /** Retry delay cap. */
  retryMaxMs: number
}

/** The channel lifecycle: QR login, then long-poll until disposed or expired. */
export class WechatChannelRuntime {
  private readonly stopController = new AbortController()
  private stopping = false
  private cursor = ''
  private disposal: Promise<void> | undefined

  /**
   * @param client - authenticated-or-not iLink client (login installs the token).
   * @param hub - per-user conversation dispatcher.
   * @param io - terminal surface for the QR code and channel warnings.
   * @param options - login and poll pacing.
   */
  constructor(
    private readonly client: IlinkClient,
    private readonly hub: ConversationHub,
    private readonly io: LoginIo,
    private readonly options: RuntimeOptions,
  ) {}

  /** True once disposal began; teardown-phase errors must stay silent. */
  get stopped(): boolean {
    return this.stopping
  }

  /**
   * Run login and the poll loop to completion. A teardown-triggered abort
   * returns cleanly; other rejections are terminal for the channel.
   */
  async run(): Promise<void> {
    try {
      await loginViaQrcode(this.client, this.io, this.options, this.stopController.signal)
    } catch (error: unknown) {
      // Ctrl-C during the scan wait is the ordinary shutdown path, not a failure.
      if (this.stopping || (error instanceof IlinkError && error.code === 'ILINK_ABORTED')) return
      throw error
    }
    await this.poll()
  }

  /** Interrupt every wait, drain the hub, and settle. Idempotent. */
  dispose(): Promise<void> {
    this.disposal ??= (async () => {
      this.stopping = true
      this.stopController.abort()
      await this.hub.disposeAll()
    })()
    return this.disposal
  }

  /** The long-poll loop with exponential backoff; exits on stop or expiry. */
  private async poll(): Promise<void> {
    let backoffMs = this.options.retryInitialMs
    while (!this.stopping) {
      try {
        const batch = await this.client.getUpdates(this.cursor, this.stopController.signal)
        this.cursor = batch.cursor
        backoffMs = this.options.retryInitialMs
        for (const message of batch.messages) {
          if (message.message_type === 2) continue
          this.hub.enqueue(message)
        }
      } catch (error: unknown) {
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- dispose() can flip stopping while getUpdates is awaited.
        if (this.stopping) return
        if (error instanceof IlinkError && error.code === 'ILINK_ABORTED') return
        if (error instanceof IlinkError && error.code === 'ILINK_SESSION_EXPIRED') {
          this.io.stderr.write('wechat-clawbot: WeChat session expired; restart dsh and rescan the QR code\n')
          return
        }
        this.io.stderr.write(`wechat-clawbot: poll failed (${error instanceof Error ? error.message : String(error)}); retrying in ${backoffMs} ms\n`)
        try {
          await sleep(backoffMs, this.stopController.signal)
        } catch {
          // Swallows the stop abort's rejection; nothing else rejects the global-timer sleep.
          return
        }
        backoffMs = Math.min(backoffMs * 2, this.options.retryMaxMs)
      }
    }
  }
}
