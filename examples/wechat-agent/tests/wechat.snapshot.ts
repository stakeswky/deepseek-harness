/**
 * Keyless dual-mock snapshot for the wechat-agent example: a scripted iLink
 * mock confirms the QR scan and injects one WeChat text, the local mock LLM
 * server answers the real DeepSeek adapter with a fixed reply behind a fake
 * key, and the run pins the outbound `sendmessage`, the persisted session
 * log, and the stderr transcript. Replay compares committed expected outputs;
 * `DSH_SNAPSHOT=refresh` rewrites them (there is nothing to record — both
 * ends are mocks, so refresh is the only write-back mode).
 */

import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeSessionLog, scrubRequestHeaders } from '@deepseek-ai/dsh-acp-snapshot'
import type { NormalizeContext } from '@deepseek-ai/dsh-acp-snapshot'
import { startIlinkMock } from '@deepseek-ai/dsh-ilink-mock'
import type { IlinkMockServer } from '@deepseek-ai/dsh-ilink-mock'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import type { MockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import { afterEach, describe, expect, it } from 'vitest'
import { launchWechatAgent, readPersistedSessionLogs } from './support/launch.ts'
import type { WechatRunHandle } from './support/launch.ts'

const SCENARIO_DIR = join(dirname(fileURLToPath(import.meta.url)), 'snapshots', 'scan-and-reply')
const SENDMESSAGE_EXPECTED = join(SCENARIO_DIR, 'sendmessage.expected.json')
const SESSION_EXPECTED = join(SCENARIO_DIR, 'session.expected.jsonl')
const STDERR_EXPECTED = join(SCENARIO_DIR, 'stderr.expected.txt')

const FAKE_KEY = 'dsh-wechat-snapshot-fake-key'
const QRCODE_CONTENT = 'https://weixin.qq.com/x/dsh-wechat-snapshot'
const BOT_TOKEN = 'snapshot-bot-token'
const INBOUND_TEXT = 'Reply with exactly: pong'
const REPLY_TEXT = 'pong'
const WECHAT_USER = 'wx-user-snapshot'
const CONTEXT_TOKEN = 'ctx-snapshot-1'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** A terminal QR block line: only Unicode half/full block characters and spaces. */
const QR_BLOCK_LINE_RE = /^[\s█▀▄▌▐]+$/u

const refreshing = process.env.DSH_SNAPSHOT === 'refresh'

let ilink: IlinkMockServer | undefined
let llm: MockLlmServer | undefined
let run: WechatRunHandle | undefined

afterEach(async () => {
  await run?.dispose()
  run = undefined
  await ilink?.close()
  ilink = undefined
  await llm?.close()
  llm = undefined
})

/** Drop the QR block lines; every other stderr line stays pinned. */
function normalizeStderr(raw: string): string {
  return raw.split('\n')
    .filter(line => line.trim().length === 0 || !QR_BLOCK_LINE_RE.test(line))
    .join('\n')
}

/** Compare against (or under refresh, rewrite) one committed expected output. */
async function expectGolden(actual: string, expectedPath: string): Promise<void> {
  if (refreshing) await writeFile(expectedPath, actual)
  expect(actual).toBe(await readFile(expectedPath, 'utf8'))
}

describe('wechat-agent keyless snapshot', () => {
  it('scan-and-reply: bridges one WeChat text through the composed example and back', async () => {
    ilink = await startIlinkMock({ qrcodeContent: QRCODE_CONTENT, botToken: BOT_TOKEN })
    // Queued before boot, so the channel's first long poll returns it.
    ilink.injectMessage({
      message_type: 1,
      context_token: CONTEXT_TOKEN,
      from_user_id: WECHAT_USER,
      to_user_id: 'bot',
      item_list: [{ type: 1, text_item: { text: INBOUND_TEXT } }],
    })
    llm = await startMockLlmServer({
      sequence: ['success'],
      successText: REPLY_TEXT,
      apiKey: FAKE_KEY,
    })
    run = await launchWechatAgent({
      snapshot: true,
      env: {
        DSH_ILINK_BASE_URL: ilink.url,
        DSH_MOCK_LLM_BASE_URL: llm.baseURL,
        DEEPSEEK_API_KEY: FAKE_KEY,
      },
    })

    await ilink.firstSendmessage
    const result = await run.stop()
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('')

    // One adapter request reached the mock LLM, for the composed model.
    expect(llm.requests).toHaveLength(1)
    expect(llm.requests[0]?.body).toMatchObject({ model: 'deepseek-v4-pro' })

    // The outbound reply: normalize the per-send client_id, pin the rest.
    const record = ilink.sent[0]
    expect(ilink.sent).toHaveLength(1)
    if (record === undefined) throw new Error('the channel sent no sendmessage')
    expect(record.msg.client_id).toMatch(UUID_RE)
    const sendmessage = `${JSON.stringify(
      { authorization: record.authorization, msg: { ...record.msg, client_id: '{{clientId}}' } },
      undefined,
      2,
    )}\n`
    await expectGolden(sendmessage, SENDMESSAGE_EXPECTED)
    expect(record.msg.item_list?.[0]?.text_item?.text).toBe(REPLY_TEXT)
    expect(record.msg.context_token).toBe(CONTEXT_TOKEN)
    expect(record.msg.to_user_id).toBe(WECHAT_USER)

    // The persisted session log: user text in, assistant reply out.
    const logs = await readPersistedSessionLogs(run.sessionsRoot)
    expect(logs).toHaveLength(1)
    const content = logs[0]
    if (content === undefined) throw new Error('the run persisted no session log')
    const header = JSON.parse(content.slice(0, content.indexOf('\n'))) as { id?: unknown; cwd?: unknown }
    const context: NormalizeContext = {
      sessionIds: typeof header.id === 'string' ? [header.id] : [],
      cwd: typeof header.cwd === 'string' ? header.cwd : '\0no-cwd\0',
    }
    const session = scrubRequestHeaders(normalizeSessionLog(content, context))
      .split(llm.baseURL).join('{{mockLlmBaseUrl}}')
      .split(ilink.url).join('{{ilinkMockBaseUrl}}')
    await expectGolden(session, SESSION_EXPECTED)
    expect(session).toContain(INBOUND_TEXT)
    expect(session).toContain('"type":"assistant/message"')
    expect(session).toContain(`"text":"${REPLY_TEXT}"`)

    // The stderr transcript, with the QR block normalized away.
    const stderr = normalizeStderr(result.stderr)
    await expectGolden(stderr, STDERR_EXPECTED)
    expect(stderr).toContain(`wechat-clawbot: scan the QR code above in WeChat to connect this agent (${QRCODE_CONTENT})`)
    expect(stderr).toContain('wechat-clawbot: WeChat linked; forwarding messages to the agent')
  })
})
