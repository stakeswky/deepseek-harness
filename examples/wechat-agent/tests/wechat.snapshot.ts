/**
 * Keyless dual-mock snapshots for the wechat-agent example: a scripted iLink
 * mock confirms the QR scan and injects one WeChat text, the local mock LLM
 * server answers the real DeepSeek adapter with a fixed reply behind a fake
 * key, and each run pins the outbound `sendmessage`, the persisted session
 * log, and the stderr transcript. `scan-and-reply` starts with no stored
 * session; `resume-without-scan` seeds one under the child's `$DSH_HOME`, so
 * the transcripts differ exactly where a restart is visible to the operator;
 * `redelivered-once` has the server repeat one `msg_id` across two polls;
 * `expired-clears-state` answers the second poll with `ret === -14` over a
 * seeded session and pins that the document is gone afterwards.
 * Replay compares committed expected outputs; `DSH_SNAPSHOT=refresh` rewrites
 * them (there is nothing to record — both ends are mocks, so refresh is the
 * only write-back mode).
 */

import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { normalizeSessionLog, scrubRequestHeaders } from '@deepseek-ai/dsh-acp-snapshot'
import type { NormalizeContext } from '@deepseek-ai/dsh-acp-snapshot'
import { startIlinkMock } from '@deepseek-ai/dsh-ilink-mock'
import type { IlinkMockMessage, IlinkMockScript, IlinkMockServer } from '@deepseek-ai/dsh-ilink-mock'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import type { MockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import { afterEach, describe, expect, it } from 'vitest'
import { launchWechatAgent, readPersistedSessionLogs } from './support/launch.ts'
import type { WechatRunHandle } from './support/launch.ts'

const SNAPSHOTS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'snapshots')

/** Committed expected outputs of one scenario. */
interface ScenarioGoldens {
  /** The outbound `sendmessage` request, with the per-send `client_id` normalized. */
  sendmessage: string
  /** The persisted session JSONL log, normalized. */
  session: string
  /** The stderr transcript, with the QR block normalized away. */
  stderr: string
}

/**
 * Locate one scenario's expected outputs.
 * @param scenario - the snapshot directory name.
 * @returns the three expected-output paths.
 */
function goldensOf(scenario: string): ScenarioGoldens {
  const dir = join(SNAPSHOTS_DIR, scenario)
  return {
    sendmessage: join(dir, 'sendmessage.expected.json'),
    session: join(dir, 'session.expected.jsonl'),
    stderr: join(dir, 'stderr.expected.txt'),
  }
}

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

/** Ceiling for {@link waitForPolls}; a channel that stopped polling never reaches it. */
const POLL_WAIT_TIMEOUT_MS = 60_000

const refreshing = process.env.DSH_SNAPSHOT === 'refresh'

let ilink: IlinkMockServer | undefined
let llm: MockLlmServer | undefined
let run: WechatRunHandle | undefined
let seedHome: string | undefined

afterEach(async () => {
  await run?.dispose()
  run = undefined
  await ilink?.close()
  ilink = undefined
  await llm?.close()
  llm = undefined
  if (seedHome !== undefined) await rm(seedHome, { recursive: true, force: true })
  seedHome = undefined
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

/**
 * The one inbound WeChat text every scenario answers.
 * @param overrides - wire fields one scenario needs beyond the shared ones.
 * @returns the message to inject into the mock.
 */
function inboundMessage(overrides: Partial<IlinkMockMessage> = {}): IlinkMockMessage {
  return {
    message_type: 1,
    context_token: CONTEXT_TOKEN,
    from_user_id: WECHAT_USER,
    to_user_id: 'bot',
    item_list: [{ type: 1, text_item: { text: INBOUND_TEXT } }],
    ...overrides,
  }
}

/**
 * Start both mocks and queue the inbound WeChat text before boot, so the
 * channel's first long poll returns it.
 * @param script - iLink mock behavior beyond the shared QR content and bot token.
 * @param message - the message to queue; defaults to the shared inbound text.
 * @returns the running iLink mock, which `afterEach` also closes.
 */
async function startMocks(script: IlinkMockScript = {}, message: IlinkMockMessage = inboundMessage()): Promise<IlinkMockServer> {
  const server = await startIlinkMock({ qrcodeContent: QRCODE_CONTENT, botToken: BOT_TOKEN, ...script })
  ilink = server
  server.injectMessage(message)
  llm = await startMockLlmServer({
    sequence: ['success'],
    successText: REPLY_TEXT,
    apiKey: FAKE_KEY,
  })
  return server
}

/** Long polls the mock has answered so far. */
function pollsReceived(server: IlinkMockServer): number {
  return server.paths.filter(path => path.startsWith('/ilink/bot/getupdates')).length
}

/**
 * Wait until the mock has received `count` long polls. A batch the channel
 * drops leaves no other observable trace, so the poll that follows it is what
 * proves the channel is done with it.
 * @param server - the running iLink mock.
 * @param count - the poll ordinal to wait for.
 */
async function waitForPolls(server: IlinkMockServer, count: number): Promise<void> {
  const deadline = Date.now() + POLL_WAIT_TIMEOUT_MS
  while (pollsReceived(server) < count) {
    if (Date.now() > deadline) {
      throw new Error(`the channel issued ${String(pollsReceived(server))} long polls, expected ${String(count)}`)
    }
    await delay(25)
  }
}

/**
 * The stored-session document under one child's `$DSH_HOME`.
 * @param home - the child's `$DSH_HOME`.
 * @returns the absolute document path.
 */
function storedSessionPath(home: string): string {
  return join(home, 'wechat-clawbot', 'v1', 'session.json')
}

/**
 * Write the stored session a previous run leaves behind, in the on-disk
 * location and owner-only mode the channel requires of it.
 * @param home - the child's `$DSH_HOME`.
 * @param baseURL - the iLink endpoint the stored session belongs to.
 */
async function seedStoredSession(home: string, baseURL: string): Promise<void> {
  const statePath = storedSessionPath(home)
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 })
  const document = `${JSON.stringify({ version: 1, botToken: BOT_TOKEN, baseURL, cursor: '' }, undefined, 2)}\n`
  await writeFile(statePath, document, { mode: 0o600 })
  // writeFile's mode is masked by the process umask; the channel refuses a
  // document readable beyond its owner, so pin the exact bits.
  await chmod(statePath, 0o600)
}

/** How one scenario differs from the shared boot-answer-stop run. */
interface ScenarioOptions {
  /** Child environment beyond the two mock endpoints and the fake key. */
  env?: Record<string, string>
  /** Traffic to drive after the first reply lands and before the child is stopped. */
  drive?: (handle: WechatRunHandle) => Promise<void>
}

/** The two normalized transcripts a scenario asserts over beyond its goldens. */
interface ScenarioOutcome {
  /** The stderr transcript, with the QR block normalized away. */
  stderr: string
  /** The persisted session JSONL log, normalized. */
  session: string
}

/**
 * Boot the example against both mocks, let it answer the queued WeChat text,
 * stop the child, and pin the scenario's three expected outputs.
 * @param scenario - the snapshot directory owning this run's expected outputs.
 * @param options - the child environment and any traffic driven mid-run.
 * @returns the normalized transcripts, for the scenario's own assertions.
 */
async function runScenario(scenario: string, options: ScenarioOptions = {}): Promise<ScenarioOutcome> {
  if (ilink === undefined || llm === undefined) throw new Error('the mocks are not running')
  const ilinkServer = ilink
  const llmServer = llm
  const goldens = goldensOf(scenario)
  run = await launchWechatAgent({
    snapshot: true,
    env: {
      DSH_ILINK_BASE_URL: ilinkServer.url,
      DSH_MOCK_LLM_BASE_URL: llmServer.baseURL,
      DEEPSEEK_API_KEY: FAKE_KEY,
      ...options.env,
    },
  })
  const handle = run

  await ilinkServer.firstSendmessage
  await options.drive?.(handle)
  const result = await handle.stop()
  expect(result.exitCode).toBe(0)
  expect(result.stdout).toBe('')

  // One adapter request reached the mock LLM, for the composed model.
  expect(llmServer.requests).toHaveLength(1)
  expect(llmServer.requests[0]?.body).toMatchObject({ model: 'deepseek-v4-pro' })

  // The outbound reply: normalize the per-send client_id, pin the rest.
  const record = ilinkServer.sent[0]
  expect(ilinkServer.sent).toHaveLength(1)
  if (record === undefined) throw new Error('the channel sent no sendmessage')
  expect(record.msg.client_id).toMatch(UUID_RE)
  const sendmessage = `${JSON.stringify(
    { authorization: record.authorization, msg: { ...record.msg, client_id: '{{clientId}}' } },
    undefined,
    2,
  )}\n`
  await expectGolden(sendmessage, goldens.sendmessage)
  expect(record.msg.item_list?.[0]?.text_item?.text).toBe(REPLY_TEXT)
  expect(record.msg.context_token).toBe(CONTEXT_TOKEN)
  expect(record.msg.to_user_id).toBe(WECHAT_USER)

  // The persisted session log: user text in, assistant reply out.
  const logs = await readPersistedSessionLogs(handle.sessionsRoot)
  expect(logs).toHaveLength(1)
  const content = logs[0]
  if (content === undefined) throw new Error('the run persisted no session log')
  const header = JSON.parse(content.slice(0, content.indexOf('\n'))) as { id?: unknown; cwd?: unknown }
  const context: NormalizeContext = {
    sessionIds: typeof header.id === 'string' ? [header.id] : [],
    cwd: typeof header.cwd === 'string' ? header.cwd : '\0no-cwd\0',
  }
  const session = scrubRequestHeaders(normalizeSessionLog(content, context))
    .split(llmServer.baseURL).join('{{mockLlmBaseUrl}}')
    .split(ilinkServer.url).join('{{ilinkMockBaseUrl}}')
  await expectGolden(session, goldens.session)
  expect(session).toContain(INBOUND_TEXT)
  expect(session).toContain('"type":"assistant/message"')
  expect(session).toContain(`"text":"${REPLY_TEXT}"`)

  // The stderr transcript, with the QR block normalized away.
  const stderr = normalizeStderr(result.stderr)
  await expectGolden(stderr, goldens.stderr)
  return { stderr, session }
}

describe('wechat-agent keyless snapshot', () => {
  it('scan-and-reply: bridges one WeChat text through the composed example and back', async () => {
    await startMocks()

    const { stderr } = await runScenario('scan-and-reply')
    expect(stderr).toContain(`wechat-clawbot: scan the QR code above in WeChat to connect this agent (${QRCODE_CONTENT})`)
    expect(stderr).toContain('wechat-clawbot: WeChat linked; forwarding messages to the agent')
  })

  it('resume-without-scan: restarts against a stored session and answers without a second scan', async () => {
    const server = await startMocks()
    seedHome = await mkdtemp(join(tmpdir(), 'wechat-agent-home-'))
    await seedStoredSession(seedHome, server.url)

    const { stderr } = await runScenario('resume-without-scan', { env: { DSH_HOME: seedHome } })
    // No QR code was ever requested: the run adopted the stored bot token.
    expect(server.paths.filter(path => path.startsWith('/ilink/bot/get_bot_qrcode'))).toHaveLength(0)
    expect(stderr).toContain('wechat-clawbot: resumed the stored WeChat session; no scan needed')
    expect(stderr).not.toContain('scan the QR code above in WeChat')
  })

  it('redelivered-once: answers a message the server delivers in two polls exactly once', async () => {
    const redelivered = inboundMessage({ msg_id: 'msg-snapshot-redelivered' })
    const server = await startMocks({}, redelivered)

    const { stderr, session } = await runScenario('redelivered-once', {
      drive: async () => {
        // The same `msg_id` again, after the first reply has already gone out:
        // it wakes the parked poll, and the poll after that one proves the
        // channel finished with the copy before the child is stopped.
        server.injectMessage(redelivered)
        await waitForPolls(server, 3)
      },
    })

    expect(session.split('"type":"user/message"')).toHaveLength(2)
    expect(stderr).toContain('wechat-clawbot: WeChat linked; forwarding messages to the agent')
  })

  it('expired-clears-state: stops the channel and deletes the session the server rejected', async () => {
    const server = await startMocks({ expireUpdatesAfter: 2 })
    seedHome = await mkdtemp(join(tmpdir(), 'wechat-agent-home-'))
    await seedStoredSession(seedHome, server.url)

    const { stderr } = await runScenario('expired-clears-state', {
      env: { DSH_HOME: seedHome },
      drive: handle => handle.waitForStderr('wechat-clawbot: WeChat session expired'),
    })

    expect(stderr).toContain("wechat-clawbot: WeChat session expired; this process's channel has stopped")
    await expect(stat(storedSessionPath(seedHome))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
