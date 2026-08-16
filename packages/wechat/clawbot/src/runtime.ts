/**
 * `WechatChannelRuntime`: owns the login-then-poll lifecycle. One instance per
 * mounted plugin; `dispose` interrupts every wait and drains the hub.
 * @module @deepseek-ai/dsh-wechat-clawbot/runtime
 */

import { MessageDeduper } from './dedupe.ts'
import type { DedupeOptions } from './dedupe.ts'
import type { ConversationHub } from './hub.ts'
import { IlinkError } from './ilink.ts'
import type { IlinkClient } from './ilink.ts'
import { loginViaQrcode, sleep } from './login.ts'
import type { LoginIo, LoginOptions } from './login.ts'
import type { SessionState } from './state.ts'

/** Poll-loop pacing, filled from plugin config. */
export interface RuntimeOptions extends LoginOptions {
  /** First retry delay after a failed poll; doubles per consecutive failure. */
  retryInitialMs: number
  /** Retry delay cap. */
  retryMaxMs: number
  /** Duplicate-suppression window sizing. */
  dedupe: DedupeOptions
}

/** The durable slice the runtime writes through. */
export interface ChannelStateSink {
  /** Absolute path of the document, named by the warning an operator has to act on. */
  readonly filename: string
  /**
   * Replace the stored session.
   * @param state - session and cursor to persist.
   */
  save(state: SessionState): Promise<void>
  /** Remove the stored session after the server rejected it. */
  clear(): Promise<void>
}

/** The two ways a store failure reaches an operator, each with its own consequence. */
type PersistOperation = 'save' | 'clear'

/** The channel lifecycle: QR login, then long-poll until disposed or expired. */
export class WechatChannelRuntime {
  private readonly stopController = new AbortController()
  private cursor: string
  private disposal: Promise<void> | undefined
  private readonly deduper: MessageDeduper
  private readonly persistFailureReported: Record<PersistOperation, boolean> = { save: false, clear: false }

  /**
   * @param client - iLink client; an already-adopted session skips the scan.
   * @param hub - per-user conversation dispatcher.
   * @param io - terminal surface for the QR code and channel warnings.
   * @param options - login, poll, and dedupe pacing.
   * @param sink - durable state writer.
   * @param restoredCursor - cursor recovered from a previous run.
   */
  constructor(
    private readonly client: IlinkClient,
    private readonly hub: ConversationHub,
    private readonly io: LoginIo,
    private readonly options: RuntimeOptions,
    private readonly sink: ChannelStateSink,
    restoredCursor = '',
  ) {
    this.cursor = restoredCursor
    this.deduper = new MessageDeduper(options.dedupe)
  }

  /** True once disposal began; teardown-phase errors must stay silent. */
  get stopped(): boolean {
    return this.stopController.signal.aborted
  }

  /**
   * Run login and the poll loop to completion. A teardown-triggered abort
   * returns cleanly; other rejections are terminal for the channel.
   */
  async run(): Promise<void> {
    if (this.client.authenticated) {
      this.io.stderr.write('wechat-clawbot: resumed the stored WeChat session; no scan needed\n')
    } else {
      try {
        await loginViaQrcode(this.client, this.io, this.options, this.stopController.signal)
      } catch (error: unknown) {
        // Ctrl-C during the scan wait is the ordinary shutdown path, not a failure.
        if (this.stopped || (error instanceof IlinkError && error.code === 'ILINK_ABORTED')) return
        throw error
      }
      await this.persist()
    }
    await this.poll()
  }

  /** Interrupt every wait, drain the hub, and settle. Idempotent. */
  dispose(): Promise<void> {
    this.disposal ??= (async () => {
      this.stopController.abort()
      await this.hub.disposeAll()
    })()
    return this.disposal
  }

  /** The long-poll loop with exponential backoff; exits on stop or expiry. */
  private async poll(): Promise<void> {
    let backoffMs = this.options.retryInitialMs
    while (!this.stopped) {
      try {
        const batch = await this.client.getUpdates(this.cursor, this.stopController.signal)
        const advanced = batch.cursor !== this.cursor
        this.cursor = batch.cursor
        backoffMs = this.options.retryInitialMs
        for (const message of batch.messages) {
          if (message.message_type === 2) continue
          if (this.deduper.isDuplicate(message)) continue
          this.hub.enqueue(message)
        }
        // Persist after dispatch: a crash inside this window replays the batch,
        // and a duplicate reply is recoverable where a dropped message is not.
        if (advanced) await this.persist()
      } catch (error: unknown) {
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- dispose() can abort the stop signal while getUpdates is awaited.
        if (this.stopped) return
        if (error instanceof IlinkError && error.code === 'ILINK_ABORTED') return
        if (error instanceof IlinkError && error.code === 'ILINK_SESSION_EXPIRED') {
          // The stored token died with the server session: leaving it on disk
          // would make every restart resume it, skip the scan, and expire again.
          await this.forget()
          this.io.stderr.write(
            'wechat-clawbot: WeChat session expired;'
            + " this process's channel has stopped, so restart dsh and rescan the QR code\n",
          )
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

  /** Write the current session and cursor; a failing store never stops the channel. */
  private async persist(): Promise<void> {
    const session = this.client.session
    /* v8 ignore next -- persist() only runs after a scan or on an adopted session, so the client always has one. */
    if (session === undefined) return
    try {
      await this.sink.save({ ...session, cursor: this.cursor })
    } catch (error: unknown) {
      this.reportPersistFailure('save', error)
    }
  }

  /** Drop the stored session; a failing store never stops the channel. */
  private async forget(): Promise<void> {
    try {
      await this.sink.clear()
    } catch (error: unknown) {
      this.reportPersistFailure('clear', error)
    }
  }

  /**
   * Warn once per operation and run: a broken store repeats every poll and
   * would flood stderr, while a save failure must not silence the clear whose
   * consequence is the opposite one.
   */
  private reportPersistFailure(operation: PersistOperation, error: unknown): void {
    if (this.persistFailureReported[operation]) return
    this.persistFailureReported[operation] = true
    const consequence = operation === 'save'
      ? 'this run continues but the next start will need a fresh scan'
      // The rejected token stays on disk, so the next start adopts it, skips
      // the scan, and expires again until the document is gone.
      : `the next start will resume the rejected session until ${this.sink.filename} is deleted`
    this.io.stderr.write(
      `wechat-clawbot: could not ${operation} the stored session (${error instanceof Error ? error.message : String(error)});`
      + ` ${consequence}\n`,
    )
  }
}
