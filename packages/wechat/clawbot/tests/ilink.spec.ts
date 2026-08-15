import { afterEach, describe, expect, it, vi } from 'vitest'
import { IlinkClient, IlinkError } from '../src/ilink.ts'
import type { IlinkClientOptions } from '../src/ilink.ts'

const options: IlinkClientOptions = { baseURL: 'https://ilink.test', pollTimeoutMs: 60_000, requestTimeoutMs: 15_000 }

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init })
}

/** The `[url, init]` pair of one recorded fetch call. */
function call(fetchMock: ReturnType<typeof vi.fn>, index = 0): [string, RequestInit] {
  return fetchMock.mock.calls[index] as unknown as [string, RequestInit]
}

/**
 * Stub fetch with a request that stays pending until the composed signal
 * aborts, then rejects with the signal's reason (undici's request-phase
 * behavior: the abort reason itself is thrown).
 */
function pendingFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    const signal = init.signal as AbortSignal
    const rejectWithReason = (): void => {
      // AbortSignal.reason is typed any; the TimeoutReason under test is an
      // Error, and any other reason maps to undici's plain AbortError.
      const reason: unknown = signal.reason
      reject(reason instanceof Error ? reason : new DOMException('aborted', 'AbortError'))
    }
    if (signal.aborted) {
      rejectWithReason()
      return
    }
    signal.addEventListener('abort', rejectWithReason)
  }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/**
 * Stub fetch with a 200 response whose body read stays pending until the
 * composed signal aborts, then rejects with a bare AbortError (undici's
 * body-read behavior: the reader surfaces its own AbortError, not the reason).
 */
function pendingBodyFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn((_url: string, init: RequestInit) => {
    const signal = init.signal as AbortSignal
    const body = {
      ok: true,
      status: 200,
      json: () => new Promise((_resolve, reject) => {
        if (signal.aborted) {
          reject(new DOMException('aborted', 'AbortError'))
          return
        }
        signal.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')) })
      }),
    }
    return Promise.resolve(body as unknown as Response)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('IlinkClient QR login requests', () => {
  it('fetches a QR code over GET with the unauthenticated login headers', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ret: 0, qrcode: 'poll-key', qrcode_img_content: 'https://weixin.qq.com/x/abc' }))
    vi.stubGlobal('fetch', fetchMock)

    const client = new IlinkClient(options)
    expect(client.authenticated).toBe(false)
    await expect(client.fetchQrcode()).resolves.toEqual({ qrcode: 'poll-key', content: 'https://weixin.qq.com/x/abc' })

    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = call(fetchMock)
    expect(url).toBe('https://ilink.test/ilink/bot/get_bot_qrcode?bot_type=3')
    expect(init).toMatchObject({ method: 'GET', redirect: 'error' })
    expect(init.body).toBeUndefined()
    // Read through Headers: fetch normalizes header-name case on the wire.
    const headers = new Headers(init.headers)
    expect(headers.get('authorizationtype')).toBe('ilink_bot_token')
    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get('accept')).toBe('application/json')
    expect(headers.get('authorization')).toBeNull()
  })

  it('regenerates X-WECHAT-UIN as fresh base64 on every request', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ret: 0, qrcode: 'k', qrcode_img_content: 'c' }))
    vi.stubGlobal('fetch', fetchMock)

    const client = new IlinkClient(options)
    await client.fetchQrcode()
    await client.fetchQrcode()

    const uins = [0, 1].map((index) => {
      const uin = new Headers(call(fetchMock, index)[1].headers).get('x-wechat-uin')
      expect(uin).not.toBeNull()
      const decoded = Buffer.from(uin as string, 'base64').toString()
      expect(decoded).toMatch(/^\d+$/)
      expect(Buffer.from(decoded).toString('base64')).toBe(uin)
      return uin
    })
    expect(uins[0]).not.toBe(uins[1])
  })

  it('reports a pending scan as an empty status', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ret: 0 }))
    vi.stubGlobal('fetch', fetchMock)

    const client = new IlinkClient(options)
    await expect(client.pollQrcodeStatus('key/with?chars')).resolves.toEqual({})
    const [url] = call(fetchMock)
    expect(url).toBe(`https://ilink.test/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent('key/with?chars')}`)
  })

  it('treats an empty bot_token as still pending', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: 0, bot_token: '' })))
    await expect(new IlinkClient(options).pollQrcodeStatus('k')).resolves.toEqual({})
  })

  it('returns the bot token and relocated base once confirmed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: 0, bot_token: 'tok', baseurl: 'https://relocated.test' })))
    await expect(new IlinkClient(options).pollQrcodeStatus('k'))
      .resolves.toEqual({ botToken: 'tok', baseurl: 'https://relocated.test' })
  })

  it('omits baseurl from the status when the wire sends none or an empty one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: 0, bot_token: 'tok' })))
    await expect(new IlinkClient(options).pollQrcodeStatus('k')).resolves.toEqual({ botToken: 'tok' })
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: 0, bot_token: 'tok', baseurl: '' })))
    await expect(new IlinkClient(options).pollQrcodeStatus('k')).resolves.toEqual({ botToken: 'tok' })
  })

  it('adopt installs bearer auth and the relocated base for later requests', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ret: 0, qrcode: 'k', qrcode_img_content: 'c' }))
    vi.stubGlobal('fetch', fetchMock)

    const client = new IlinkClient(options)
    client.adopt('tok', 'https://relocated.test')
    expect(client.authenticated).toBe(true)
    await client.fetchQrcode()

    const [url, init] = call(fetchMock)
    expect(url).toBe('https://relocated.test/ilink/bot/get_bot_qrcode?bot_type=3')
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer tok')
  })

  it('adopt keeps the configured base when the scan returned no baseurl', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ret: 0, qrcode: 'k', qrcode_img_content: 'c' }))
    vi.stubGlobal('fetch', fetchMock)

    const client = new IlinkClient(options)
    client.adopt('tok')
    await client.fetchQrcode()
    expect(call(fetchMock)[0]).toBe('https://ilink.test/ilink/bot/get_bot_qrcode?bot_type=3')

    client.adopt('tok', '')
    await client.fetchQrcode()
    expect(call(fetchMock, 1)[0]).toBe('https://ilink.test/ilink/bot/get_bot_qrcode?bot_type=3')
  })

  it('adopt ignores a baseurl that does not parse as a URL and keeps the configured base', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ret: 0, qrcode: 'k', qrcode_img_content: 'c' }))
    vi.stubGlobal('fetch', fetchMock)

    const client = new IlinkClient(options)
    client.adopt('tok', 'not a url')
    await client.fetchQrcode()

    expect(call(fetchMock)[0]).toBe('https://ilink.test/ilink/bot/get_bot_qrcode?bot_type=3')
    expect(new Headers(call(fetchMock)[1].headers).get('authorization')).toBe('Bearer tok')
  })
})

describe('IlinkClient adopted session', () => {
  it('reports no session before a scan installed one', () => {
    expect(new IlinkClient(options).session).toBeUndefined()
  })

  it('reports the configured base when the scan returned no relocation', () => {
    const client = new IlinkClient(options)
    client.adopt('t')
    expect(client.session).toEqual({ botToken: 't', baseURL: 'https://ilink.test' })
  })

  it('reports the relocated base the scan returned', () => {
    const client = new IlinkClient(options)
    client.adopt('t', 'https://relocated.test')
    expect(client.session).toEqual({ botToken: 't', baseURL: 'https://relocated.test' })
  })

  it('reports the base in effect after a rejected malformed relocation', () => {
    const client = new IlinkClient(options)
    client.adopt('t', 'not a url')
    expect(client.session).toEqual({ botToken: 't', baseURL: 'https://ilink.test' })
  })
})

describe('IlinkClient error taxonomy', () => {
  it('maps a response missing qrcode to ILINK_PROTOCOL', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: 0, qrcode_img_content: 'c' })))
    await expect(new IlinkClient(options).fetchQrcode())
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_PROTOCOL' }))
  })

  it('maps a non-string qrcode to ILINK_PROTOCOL', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: 0, qrcode: 42, qrcode_img_content: 'c' })))
    await expect(new IlinkClient(options).fetchQrcode())
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_PROTOCOL' }))
  })

  it('maps a response missing qrcode_img_content to ILINK_PROTOCOL', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: 0, qrcode: 'k' })))
    await expect(new IlinkClient(options).fetchQrcode())
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_PROTOCOL' }))
  })

  it('maps a non-JSON body to ILINK_PROTOCOL', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not json', { status: 200 })))
    await expect(new IlinkClient(options).fetchQrcode())
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_PROTOCOL' }))
  })

  it('maps a non-object JSON body to ILINK_PROTOCOL', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(42)))
    await expect(new IlinkClient(options).fetchQrcode())
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_PROTOCOL' }))
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(null)))
    await expect(new IlinkClient(options).fetchQrcode())
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_PROTOCOL' }))
  })

  it('maps a non-zero ret to ILINK_API', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: 1, qrcode: 'k', qrcode_img_content: 'c' })))
    await expect(new IlinkClient(options).fetchQrcode())
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_API' }))
  })

  it('maps ret -14 to ILINK_SESSION_EXPIRED', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: -14 })))
    await expect(new IlinkClient(options).pollQrcodeStatus('k'))
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_SESSION_EXPIRED' }))
  })

  it('maps a non-2xx status to ILINK_HTTP', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 500 })))
    await expect(new IlinkClient(options).fetchQrcode())
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_HTTP' }))
  })

  it('maps a network failure to ILINK_HTTP', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('connection refused'))))
    await expect(new IlinkClient(options).fetchQrcode())
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_HTTP' }))
  })

  it('maps an external abort during the request to ILINK_ABORTED', async () => {
    pendingFetch()
    const controller = new AbortController()
    const pending = new IlinkClient(options).fetchQrcode(controller.signal)
    controller.abort()
    await expect(pending).rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_ABORTED' }))
  })

  it('maps its own elapsed deadline to ILINK_TIMEOUT', async () => {
    pendingFetch()
    await expect(new IlinkClient({ ...options, requestTimeoutMs: 5 }).fetchQrcode())
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_TIMEOUT' }))
  })

  it('maps an external abort during the body read to ILINK_ABORTED', async () => {
    pendingBodyFetch()
    const controller = new AbortController()
    const pending = new IlinkClient(options).fetchQrcode(controller.signal)
    controller.abort()
    await expect(pending).rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_ABORTED' }))
  })

  it('maps its own deadline elapsing during the body read to ILINK_TIMEOUT', async () => {
    pendingBodyFetch()
    await expect(new IlinkClient({ ...options, requestTimeoutMs: 5 }).fetchQrcode())
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_TIMEOUT' }))
  })

  it('spends the long-poll budget on get_qrcode_status, not the request one', async () => {
    // The real endpoint holds an unscanned wait for ~35 s, so the request
    // budget would expire mid-hold and turn every wait into a retry. Only the
    // long-poll budget is small enough here to settle this call.
    pendingFetch()
    await expect(new IlinkClient({ ...options, requestTimeoutMs: 600_000, pollTimeoutMs: 5 }).pollQrcodeStatus('key'))
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_TIMEOUT' }))
  })

  it('exposes the taxonomy on IlinkError instances', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 502 })))
    const failure = await new IlinkClient(options).fetchQrcode().then(
      () => { throw new Error('expected fetchQrcode to reject') },
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(IlinkError)
    expect((failure as IlinkError).code).toBe('ILINK_HTTP')
  })
})

describe('IlinkClient long-poll updates', () => {
  it('advances the cursor, passes the batch through, and POSTs the protocol body', async () => {
    const messages = [
      { message_type: 1, from_user_id: 'u1', context_token: 'ctx', item_list: [{ type: 1, text_item: { text: 'hi' } }] },
      { message_type: 2 },
    ]
    const fetchMock = vi.fn(async () => jsonResponse({ ret: 0, get_updates_buf: 'cursor-2', msgs: messages }))
    vi.stubGlobal('fetch', fetchMock)

    const client = new IlinkClient(options)
    await expect(client.getUpdates('cursor-1')).resolves.toEqual({ cursor: 'cursor-2', messages })

    const [url, init] = call(fetchMock)
    expect(url).toBe('https://ilink.test/ilink/bot/getupdates')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toMatchObject({
      get_updates_buf: 'cursor-1',
      base_info: { channel_version: '1.0.2' },
    })
  })

  it('returns an empty batch when the server holds with no messages', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: 0, get_updates_buf: 'cursor-2', msgs: [] })))
    await expect(new IlinkClient(options).getUpdates('cursor-1')).resolves.toEqual({ cursor: 'cursor-2', messages: [] })
  })

  it('keeps the previous cursor when an empty hold omits get_updates_buf', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: 0, msgs: [] })))
    await expect(new IlinkClient(options).getUpdates('cursor-1')).resolves.toEqual({ cursor: 'cursor-1', messages: [] })
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: 0 })))
    await expect(new IlinkClient(options).getUpdates('cursor-1')).resolves.toEqual({ cursor: 'cursor-1', messages: [] })
  })

  it('rejects ILINK_PROTOCOL when messages arrive without a get_updates_buf cursor', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: 0, msgs: [{ message_type: 1 }] })))
    await expect(new IlinkClient(options).getUpdates('c1'))
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_PROTOCOL' }))
  })

  it('rejects ILINK_PROTOCOL when messages arrive with a non-string get_updates_buf', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: 0, get_updates_buf: 42, msgs: [{ message_type: 1 }] })))
    await expect(new IlinkClient(options).getUpdates('c1'))
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_PROTOCOL' }))
  })

  it('treats a non-array msgs as an empty batch', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: 0, get_updates_buf: 'c2', msgs: 'nope' })))
    await expect(new IlinkClient(options).getUpdates('c1')).resolves.toEqual({ cursor: 'c2', messages: [] })
  })

  it('drops non-object elements from msgs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: 0, get_updates_buf: 'c2', msgs: [null, 42, { message_type: 1 }] })))
    await expect(new IlinkClient(options).getUpdates('c1')).resolves.toEqual({ cursor: 'c2', messages: [{ message_type: 1 }] })
  })

  it('maps ret -14 on getupdates to ILINK_SESSION_EXPIRED', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ret: -14 })))
    await expect(new IlinkClient(options).getUpdates('c1'))
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_SESSION_EXPIRED' }))
  })
})

describe('IlinkClient text send', () => {
  it('POSTs the reply with the echoed context token and text item', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ret: 0 }))
    vi.stubGlobal('fetch', fetchMock)

    const client = new IlinkClient(options)
    await expect(client.sendText('user-1', 'ctx-token', 'hello')).resolves.toBeUndefined()

    const [url, init] = call(fetchMock)
    expect(url).toBe('https://ilink.test/ilink/bot/sendmessage')
    expect(init.method).toBe('POST')
    const body = JSON.parse(init.body as string) as { msg: Record<string, unknown>; base_info: { channel_version: string } }
    expect(body.base_info.channel_version).toBe('1.0.2')
    expect(body.msg).toMatchObject({
      to_user_id: 'user-1',
      context_token: 'ctx-token',
      message_type: 2,
      message_state: 2,
      item_list: [{ type: 1, text_item: { text: 'hello' } }],
    })
  })

  it('generates a distinct client_id per send', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ret: 0 }))
    vi.stubGlobal('fetch', fetchMock)

    const client = new IlinkClient(options)
    await client.sendText('u', 'c', 'one')
    await client.sendText('u', 'c', 'two')

    const ids = [0, 1].map((index) => {
      const body = JSON.parse(call(fetchMock, index)[1].body as string) as { msg: { client_id: unknown } }
      expect(typeof body.msg.client_id).toBe('string')
      expect((body.msg.client_id as string).length).toBeGreaterThan(0)
      return body.msg.client_id as string
    })
    expect(ids[0]).not.toBe(ids[1])
  })

  it('resolves without throwing on a bare success body', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({})))
    await expect(new IlinkClient(options).sendText('u', 'c', 'text')).resolves.toBeUndefined()
  })

  it('maps HTTP 500 on sendmessage to ILINK_HTTP', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 500 })))
    await expect(new IlinkClient(options).sendText('u', 'c', 'text'))
      .rejects.toThrow(expect.objectContaining({ name: 'IlinkError', code: 'ILINK_HTTP' }))
  })
})
