import { describe, expect, it } from 'vitest'
import { MessageDeduper, dedupeKey } from '../src/dedupe.ts'
import type { DedupeOptions } from '../src/dedupe.ts'
import type { IlinkIncomingMessage } from '../src/types.ts'

/** A window wide enough that only the tests narrowing it observe expiry or eviction. */
const WINDOW: DedupeOptions = { ttlMs: 60_000, maxEntries: 100 }

/** A deduper over `WINDOW` unless a test narrows it; an absent `now` leaves the wall clock in place. */
function deduper(options: Partial<DedupeOptions> = {}, now?: () => number): MessageDeduper {
  return new MessageDeduper({ ...WINDOW, ...options }, now)
}

/** One inbound wire message whose single item carries `text`. */
function inbound(fields: IlinkIncomingMessage, text = 'ping'): IlinkIncomingMessage {
  return { ...fields, item_list: [{ type: 1, text_item: { text } }] }
}

/** The key of a message that must be keyable; fails the test when it is not. */
function keyOf(message: IlinkIncomingMessage): string {
  const key = dedupeKey(message)
  if (key === undefined) throw new Error('expected the message to be keyable')
  return key
}

describe('dedupeKey', () => {
  it('keys a message by its server-assigned msg_id', () => {
    expect(dedupeKey(inbound({ msg_id: 'm-1', from_user_id: 'peer', create_time_ms: 5 }))).toBe('m-1')
  })

  it('falls back to peer, timestamp, and text when msg_id is empty', () => {
    const fallback = keyOf(inbound({ msg_id: '', from_user_id: 'peer', create_time_ms: 5 }))
    expect(fallback).toBe(keyOf(inbound({ from_user_id: 'peer', create_time_ms: 5 })))
    expect(fallback.startsWith('peer:5:')).toBe(true)
  })

  it('leaves a message carrying neither msg_id nor create_time_ms unkeyed', () => {
    expect(dedupeKey(inbound({ from_user_id: 'peer' }))).toBeUndefined()
  })

  it('leaves a message without any peer id unkeyed', () => {
    expect(dedupeKey(inbound({ create_time_ms: 5 }))).toBeUndefined()
  })
})

describe('MessageDeduper', () => {
  it('reports the second delivery of one msg_id and passes a different one', () => {
    const seen = deduper()
    const message = inbound({ msg_id: 'm-1', from_user_id: 'peer' })
    expect(seen.isDuplicate(message)).toBe(false)
    expect(seen.isDuplicate(message)).toBe(true)
    expect(seen.isDuplicate(inbound({ msg_id: 'm-2', from_user_id: 'peer' }))).toBe(false)
  })

  it('delivers every repeat of a message carrying neither msg_id nor create_time_ms', () => {
    // The same contact sending the same text twice is a real second message as
    // often as it is a redelivery, and a dropped message cannot be recovered.
    const seen = deduper({}, () => 0)
    const message = inbound({ from_user_id: 'peer' }, '在吗')
    expect(seen.isDuplicate(message)).toBe(false)
    expect(seen.isDuplicate(message)).toBe(false)
  })

  it('separates untagged messages by timestamp and by text', () => {
    const seen = deduper({}, () => 0)
    const message = inbound({ from_user_id: 'peer', create_time_ms: 1_000 })
    expect(seen.isDuplicate(message)).toBe(false)
    expect(seen.isDuplicate(message)).toBe(true)
    expect(seen.isDuplicate(inbound({ from_user_id: 'peer', create_time_ms: 1_001 }))).toBe(false)
    expect(seen.isDuplicate(inbound({ from_user_id: 'peer', create_time_ms: 1_000 }, 'other'))).toBe(false)
  })

  it('reports a redelivery that carries a fresh context_token', () => {
    const seen = deduper({}, () => 0)
    expect(seen.isDuplicate(inbound({ msg_id: 'm-1', from_user_id: 'peer', context_token: 'token-1' }))).toBe(false)
    expect(seen.isDuplicate(inbound({ msg_id: 'm-1', from_user_id: 'peer', context_token: 'token-2' }))).toBe(true)
  })

  it('forgets a message once the window has passed', () => {
    let clock = 0
    const seen = deduper({ ttlMs: 1_000 }, () => clock)
    const message = inbound({ msg_id: 'm-1', from_user_id: 'peer' })
    expect(seen.isDuplicate(message)).toBe(false)
    clock = 999
    expect(seen.isDuplicate(message)).toBe(true)
    clock = 1_000
    expect(seen.isDuplicate(message)).toBe(false)
  })

  it('reports a redelivery while the table holds a single entry', () => {
    const seen = deduper({ maxEntries: 1 }, () => 0)
    const message = inbound({ msg_id: 'm-1', from_user_id: 'peer' })
    expect(seen.isDuplicate(message)).toBe(false)
    expect(seen.isDuplicate(message)).toBe(true)
  })

  it('evicts the oldest entry once the table exceeds its cap', () => {
    const seen = deduper({ maxEntries: 2 }, () => 0)
    for (const id of ['m-1', 'm-2', 'm-3']) {
      expect(seen.isDuplicate(inbound({ msg_id: id, from_user_id: 'peer' }))).toBe(false)
    }
    expect(seen.isDuplicate(inbound({ msg_id: 'm-3', from_user_id: 'peer' }))).toBe(true)
    expect(seen.isDuplicate(inbound({ msg_id: 'm-2', from_user_id: 'peer' }))).toBe(true)
    // Recording m-1 again puts the table back over the cap, so m-2 goes next.
    expect(seen.isDuplicate(inbound({ msg_id: 'm-1', from_user_id: 'peer' }))).toBe(false)
    expect(seen.isDuplicate(inbound({ msg_id: 'm-2', from_user_id: 'peer' }))).toBe(false)
  })

  it('treats an ilink_user_id-only message like a from_user_id one', () => {
    const seen = deduper({}, () => 0)
    const viaIlink = inbound({ ilink_user_id: 'peer', create_time_ms: 7 })
    expect(keyOf(viaIlink)).toBe(keyOf(inbound({ from_user_id: 'peer', create_time_ms: 7 })))
    expect(seen.isDuplicate(viaIlink)).toBe(false)
    expect(seen.isDuplicate(viaIlink)).toBe(true)
  })

  it('remembers nothing about a message that carries no text', () => {
    const seen = deduper({}, () => 0)
    const message: IlinkIncomingMessage = { from_user_id: 'peer', create_time_ms: 7, item_list: [{ type: 2 }] }
    expect(dedupeKey(message)).toBeUndefined()
    expect(seen.isDuplicate(message)).toBe(false)
    expect(seen.isDuplicate(message)).toBe(false)
  })
})
