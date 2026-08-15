/**
 * Inbound duplicate suppression. The cursor alone does not guarantee
 * at-most-once: a client-side failure after the server delivered a batch
 * re-polls the old cursor, and a redelivery can carry a different
 * `context_token`, so the key must never include it.
 * @module @deepseek-ai/dsh-wechat-clawbot/dedupe
 */

import { extractText, resolvePeerId } from './hub.ts'
import type { IlinkIncomingMessage } from './types.ts'

/** Dedupe window sizing, filled from plugin config. */
export interface DedupeOptions {
  /** How long a delivered message stays remembered. */
  ttlMs: number
  /** Hard cap on remembered messages; the oldest go first. */
  maxEntries: number
}

/** Non-cryptographic string hash (djb2) for the fallback key. */
function hash(text: string): string {
  let value = 5381
  for (let index = 0; index < text.length; index += 1) {
    value = (value * 33) ^ text.charCodeAt(index)
  }
  return (value >>> 0).toString(36)
}

/**
 * Identity of one inbound message.
 *
 * Without a server-assigned id or timestamp an identical repeat from the same
 * contact is indistinguishable from a redelivery, and suppressing it would
 * drop a real message; a duplicate reply is the recoverable failure, so such a
 * message is left unkeyed and always delivered.
 *
 * @param message - the inbound wire message.
 * @returns the dedupe key, or `undefined` when the message cannot be keyed.
 */
export function dedupeKey(message: IlinkIncomingMessage): string | undefined {
  if (typeof message.msg_id === 'string' && message.msg_id.length > 0) return message.msg_id
  if (typeof message.create_time_ms !== 'number') return undefined
  const peer = resolvePeerId(message)
  if (peer === undefined) return undefined
  const text = extractText(message)
  if (text.length === 0) return undefined
  return `${peer}:${String(message.create_time_ms)}:${hash(text)}`
}

/** Remembers recently delivered messages inside a bounded time window. */
export class MessageDeduper {
  private readonly seen = new Map<string, number>()

  /**
   * @param options - window duration and capacity.
   * @param now - clock reader; tests substitute a controllable one.
   */
  constructor(
    private readonly options: DedupeOptions,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /**
   * Record one inbound message and report whether it already arrived.
   * @param message - the inbound wire message.
   * @returns true when this message was delivered inside the window.
   */
  isDuplicate(message: IlinkIncomingMessage): boolean {
    const key = dedupeKey(message)
    if (key === undefined) return false
    const at = this.now()
    this.expire(at)
    if (this.seen.has(key)) return true
    this.seen.set(key, at)
    this.trim()
    return false
  }

  /** Drop entries older than the window. */
  private expire(at: number): void {
    for (const [key, stamp] of this.seen) {
      if (at - stamp < this.options.ttlMs) break
      this.seen.delete(key)
    }
  }

  /** Drop the oldest entries once the table exceeds its cap. */
  private trim(): void {
    for (const key of this.seen.keys()) {
      if (this.seen.size <= this.options.maxEntries) break
      this.seen.delete(key)
    }
  }
}
