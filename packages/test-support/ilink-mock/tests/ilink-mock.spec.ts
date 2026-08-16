import { afterEach, describe, expect, it } from 'vitest'
import { startIlinkMock } from '../src/index.ts'
import type { IlinkMockMessage, IlinkMockServer } from '../src/index.ts'

let mock: IlinkMockServer | undefined

afterEach(async () => {
  await mock?.close()
  mock = undefined
})

/** POST one `getupdates` long poll against the running mock. */
function pollUpdates(server: IlinkMockServer, signal?: AbortSignal): Promise<Response> {
  return fetch(`${server.url}/ilink/bot/getupdates`, {
    method: 'POST',
    body: JSON.stringify({ get_updates_buf: '' }),
    ...signal === undefined ? {} : { signal },
  })
}

describe('iLink mock server', () => {
  it('serves the QR login flow and confirms on the first status poll by default', async () => {
    mock = await startIlinkMock({ qrcodeContent: 'https://example.invalid/qr', botToken: 'token-1' })
    const qr: unknown = await (await fetch(`${mock.url}/ilink/bot/get_bot_qrcode?bot_type=3`)).json()
    expect(qr).toEqual({ ret: 0, qrcode: 'ilink-mock-poll-key', qrcode_img_content: 'https://example.invalid/qr' })
    const status: unknown = await (await fetch(`${mock.url}/ilink/bot/get_qrcode_status?qrcode=ilink-mock-poll-key`)).json()
    expect(status).toEqual({ ret: 0, bot_token: 'token-1' })
    expect(mock.paths).toEqual([
      '/ilink/bot/get_bot_qrcode?bot_type=3',
      '/ilink/bot/get_qrcode_status?qrcode=ilink-mock-poll-key',
    ])
  })

  it('serves default QR content and bot token when the script omits them', async () => {
    mock = await startIlinkMock()
    const qr = await (await fetch(`${mock.url}/ilink/bot/get_bot_qrcode?bot_type=3`)).json() as { qrcode_img_content?: string }
    expect(qr.qrcode_img_content).toBe('https://weixin.qq.com/x/ilink-mock')
    const status: unknown = await (await fetch(`${mock.url}/ilink/bot/get_qrcode_status?qrcode=k`)).json()
    expect(status).toEqual({ ret: 0, bot_token: 'ilink-mock-bot-token' })
  })

  it('holds the status poll at pending in scan-only mode', async () => {
    mock = await startIlinkMock({ scanOnly: true })
    const status: unknown = await (await fetch(`${mock.url}/ilink/bot/get_qrcode_status?qrcode=k`)).json()
    expect(status).toEqual({ ret: 0 })
  })

  it('parks an empty long poll and answers it when a message is injected', async () => {
    mock = await startIlinkMock()
    const parked = pollUpdates(mock)
    await expect.poll(() => mock?.paths.length).toBe(1)
    mock.injectMessage({
      message_type: 1,
      context_token: 'ctx-1',
      from_user_id: 'wx-user',
      item_list: [{ type: 1, text_item: { text: 'hello' } }],
    })
    const batch: unknown = await (await parked).json()
    expect(batch).toEqual({
      ret: 0,
      get_updates_buf: 'cursor-1',
      msgs: [{
        message_type: 1,
        context_token: 'ctx-1',
        from_user_id: 'wx-user',
        item_list: [{ type: 1, text_item: { text: 'hello' } }],
      }],
    })
  })

  it('drains queued messages immediately and advances the cursor per served batch', async () => {
    mock = await startIlinkMock()
    mock.injectMessage({ message_type: 1, context_token: 'first' })
    mock.injectMessage({ message_type: 1, context_token: 'second' })
    const first = await (await pollUpdates(mock)).json() as { get_updates_buf: string; msgs: unknown[] }
    expect(first.get_updates_buf).toBe('cursor-1')
    expect(first.msgs).toEqual([
      { message_type: 1, context_token: 'first' },
      { message_type: 1, context_token: 'second' },
    ])
    mock.injectMessage({ context_token: 'third' })
    const second = await (await pollUpdates(mock)).json() as { get_updates_buf: string; msgs: unknown[] }
    expect(second.get_updates_buf).toBe('cursor-2')
    expect(second.msgs).toEqual([{ context_token: 'third' }])
  })

  it('serves an injected message id and timestamp verbatim on every delivery', async () => {
    mock = await startIlinkMock()
    const redelivered: IlinkMockMessage = {
      message_type: 1,
      context_token: 'ctx-1',
      from_user_id: 'wx-user',
      msg_id: 'msg-1',
      create_time_ms: 1_700_000_000_123,
      item_list: [{ type: 1, text_item: { text: 'hello' } }],
    }
    mock.injectMessage(redelivered)
    const first = await (await pollUpdates(mock)).json() as { msgs: unknown[] }
    expect(first.msgs).toEqual([redelivered])
    mock.injectMessage(redelivered)
    const second = await (await pollUpdates(mock)).json() as { msgs: unknown[] }
    expect(second.msgs).toEqual([redelivered])
  })

  it('serves ret -14 from the scripted poll onward', async () => {
    mock = await startIlinkMock({ expireUpdatesAfter: 2 })
    mock.injectMessage({ context_token: 'before-expiry' })
    expect(await (await pollUpdates(mock)).json()).toEqual({
      ret: 0,
      get_updates_buf: 'cursor-1',
      msgs: [{ context_token: 'before-expiry' }],
    })
    expect(await (await pollUpdates(mock)).json()).toEqual({ ret: -14 })
    expect(await (await pollUpdates(mock)).json()).toEqual({ ret: -14 })
    expect(mock.pendingPolls()).toBe(0)
  })

  it('expires the first poll ahead of a queued message when scripted with 1', async () => {
    mock = await startIlinkMock({ expireUpdatesAfter: 1 })
    mock.injectMessage({ context_token: 'never-served' })
    expect(await (await pollUpdates(mock)).json()).toEqual({ ret: -14 })
    expect(mock.pendingPolls()).toBe(0)
  })

  it('records sendmessage requests and resolves firstSendmessage', async () => {
    mock = await startIlinkMock()
    const response = await fetch(`${mock.url}/ilink/bot/sendmessage`, {
      method: 'POST',
      headers: { authorization: 'Bearer token-1' },
      body: JSON.stringify({
        msg: { to_user_id: 'wx-user', context_token: 'ctx-1', item_list: [{ type: 1, text_item: { text: 'pong' } }] },
      }),
    })
    expect(await response.json()).toEqual({ ret: 0 })
    await mock.firstSendmessage
    expect(mock.sent).toEqual([{
      authorization: 'Bearer token-1',
      msg: { to_user_id: 'wx-user', context_token: 'ctx-1', item_list: [{ type: 1, text_item: { text: 'pong' } }] },
    }])
  })

  it('records an empty msg when the sendmessage body omits it', async () => {
    mock = await startIlinkMock()
    await (await fetch(`${mock.url}/ilink/bot/sendmessage`, { method: 'POST', body: '{}' })).json()
    expect(mock.sent).toEqual([{ authorization: undefined, msg: {} }])
  })

  it('rejects unknown paths with 404', async () => {
    mock = await startIlinkMock()
    expect((await fetch(`${mock.url}/other`)).status).toBe(404)
  })

  it('drops an aborted parked poll instead of answering a dead socket', async () => {
    mock = await startIlinkMock()
    const controller = new AbortController()
    const parked = pollUpdates(mock, controller.signal)
    await expect.poll(() => mock?.pendingPolls()).toBe(1)
    controller.abort()
    await expect(parked).rejects.toThrow()
    await expect.poll(() => mock?.pendingPolls()).toBe(0)
    mock.injectMessage({ context_token: 'later' })
    const batch = await (await pollUpdates(mock)).json() as { msgs: unknown[] }
    expect(batch.msgs).toEqual([{ context_token: 'later' }])
  })

  it('close() releases a parked long poll and is idempotent', async () => {
    const closing = await startIlinkMock()
    const parked = pollUpdates(closing)
    await expect.poll(() => closing.paths.length).toBe(1)
    await Promise.all([closing.close(), closing.close()])
    await expect(parked).rejects.toThrow()
  })
})
