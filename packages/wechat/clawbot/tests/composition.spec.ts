/** REAL-composition: one WeChat text through a Loader-booted spine and back out as a sendmessage. */

import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { startIlinkMock } from '@deepseek-ai/dsh-ilink-mock'
import type { IlinkMockServer } from '@deepseek-ai/dsh-ilink-mock'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentDefaultModel from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as wechatClawbot from '../src/index.ts'
import { serializeState } from '../src/state.ts'
import type { SessionState } from '../src/state.ts'

/** The fixed text the fake adapter streams for every turn. */
const FAKE_REPLY = 'fake-adapter reply: pong'
/** The one inbound WeChat text the mock iLink server injects. */
const INBOUND_TEXT = 'hello from wechat'
const WECHAT_USER = 'wx-user-1'
const CONTEXT_TOKEN = 'context-token-1'
const BOT_TOKEN = 'bot-token-composition'
const LINKED_LINE = 'wechat-clawbot: WeChat linked; forwarding messages to the agent\n'
const RESUMED_LINE = 'wechat-clawbot: resumed the stored WeChat session; no scan needed\n'
/** Owner-only permission bits the channel requires of its state document. */
const OWNER_ONLY = 0o600

/** Streams {@link FAKE_REPLY} for every request: the composed spine's model boundary. */
class FixedReplyAdapter extends LlmAdapter {
  async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: FAKE_REPLY }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: FAKE_REPLY } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** Test fixture plugin mounted through the Loader: registers the fixed-reply adapter on the `mock` route. */
const fakeLlmAdapterPlugin = {
  name: 'wechat-composition-fake-llm',
  inject: ['llm'],
  apply(ctx: Context): void {
    ctx.llm.registerAdapter(['mock'], new FixedReplyAdapter())
  },
}

let root: string | undefined
let context: Context | undefined
let mock: IlinkMockServer | undefined

const originalStderr = wechatClawbot.internals.stderr

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  wechatClawbot.internals.stderr = originalStderr
  await mock?.close()
  mock = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** The channel state document inside the temporary root of the current run. */
function stateFile(): string {
  if (root === undefined) throw new Error('no loader root: call loadYaml first')
  return join(root, 'session.json')
}

/** Whether the channel's single-instance lock is currently on disk. */
async function lockExists(): Promise<boolean> {
  try {
    await stat(`${stateFile()}.instance-lock`)
    return true
  } catch {
    // Inside this test's own temporary root the only reachable rejection is
    // ENOENT, which is exactly the "no lock held" answer.
    return false
  }
}

/**
 * Boot a Loader over a cordis.yml written into a fresh temporary root.
 * @param buildLines - the cordis.yml lines, given the channel state path inside
 * that root; only this function knows the root, and the channel must be pointed
 * at it so the composed spine never writes into the developer's harness home.
 * @param seed - a stored session written before boot, so the channel resumes it
 * instead of running the QR login.
 * @returns the booted Context, after the Loader has settled.
 */
async function loadYaml(buildLines: (statePath: string) => readonly string[], seed?: SessionState): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-wechat-clawbot-loader-'))
  if (seed !== undefined) {
    await writeFileAtomic(stateFile(), serializeState(seed), { mode: OWNER_ONLY, dirMode: 0o700 })
    // The fresh inode's mode is masked by the process umask; the channel
    // refuses a document readable beyond its owner, so pin the exact bits.
    await chmod(stateFile(), OWNER_ONLY)
  }
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [...buildLines(stateFile()), ''].join('\n'))

  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-llm', LlmRuntime],
    ['@deepseek-ai/dsh-session', SessionStore],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-agent-default-model', AgentDefaultModel],
    ['@deepseek-ai/dsh-agent-loop', AgentLoop],
    ['wechat-composition-fake-llm', fakeLlmAdapterPlugin],
    ['@deepseek-ai/dsh-wechat-clawbot', wechatClawbot],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await context.loader.await()
  return context
}

/**
 * Start the mock endpoint and queue the one inbound WeChat text before boot, so
 * the channel's first getupdates returns it; every later poll parks until
 * teardown aborts it client-side.
 * @returns the running mock, which `afterEach` also closes.
 */
async function startMockWithInbound(): Promise<IlinkMockServer> {
  const server = await startIlinkMock({ botToken: BOT_TOKEN })
  mock = server
  server.injectMessage({
    message_type: 1,
    context_token: CONTEXT_TOKEN,
    from_user_id: WECHAT_USER,
    to_user_id: 'bot',
    item_list: [{ type: 1, text_item: { text: INBOUND_TEXT } }],
  })
  return server
}

/** Capture the channel's stderr for the rest of the test. @returns the accumulated chunks. */
function captureStderr(): string[] {
  const writes: string[] = []
  wechatClawbot.internals.stderr = { write: (chunk: string): boolean => { writes.push(chunk); return true } }
  return writes
}

/**
 * The cordis.yml both scenarios boot: the spine, the fake adapter, and the
 * channel pointed at the mock endpoint and this run's state document.
 * @param ilinkURL - the mock endpoint base.
 * @returns the {@link loadYaml} line builder.
 */
function channelYaml(ilinkURL: string): (statePath: string) => readonly string[] {
  return statePath => [
    "- name: '@deepseek-ai/dsh-llm'",
    "- name: '@deepseek-ai/dsh-session'",
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    "- name: '@deepseek-ai/dsh-agent'",
    "- name: '@deepseek-ai/dsh-agent-default-model'",
    '  config:',
    '    provider: mock',
    '    model: mock-model',
    "- name: 'wechat-composition-fake-llm'",
    "- name: '@deepseek-ai/dsh-agent-loop'",
    "- name: '@deepseek-ai/dsh-wechat-clawbot'",
    '  config:',
    `    baseURL: '${ilinkURL}'`,
    `    statePath: '${statePath}'`,
    '    scanTimeoutMs: 30000',
    '    statusPollIntervalMs: 25',
    '    pollTimeoutMs: 30000',
    '    requestTimeoutMs: 10000',
    '    retryInitialMs: 25',
    '    retryMaxMs: 100',
  ]
}

describe('real Loader composition', () => {
  // Real-Loader composition resolves workspace packages through tsx at test
  // time; first resolution after the host/client program split is slow enough
  // to trip the default 5s budget on cold caches.
  it('bridges one WeChat text through the composed spine and back', { timeout: 60_000 }, async () => {
    const server = await startMockWithInbound()
    const writes = captureStderr()
    const loaded = await loadYaml(channelYaml(server.url))

    const unloaded = [...loaded.loader.entries()]
      .filter(entry => entry.fiber === undefined && !entry.disabled)
      .map(entry => entry.options.name)
    expect(unloaded).toEqual([])

    await server.firstSendmessage
    const record = server.sent[0]
    expect(server.sent).toHaveLength(1)
    expect(record?.msg.item_list?.[0]?.text_item?.text).toBe(FAKE_REPLY)
    expect(record?.msg.context_token).toBe(CONTEXT_TOKEN)
    expect(record?.msg.to_user_id).toBe(WECHAT_USER)
    expect(record?.authorization).toBe(`Bearer ${BOT_TOKEN}`)
    expect(writes).toContain(LINKED_LINE)

    const agent = loaded.agents.list()[0]
    if (agent === undefined) throw new Error('the channel created no agent')
    expect(loaded.agents.list()).toHaveLength(1)
    expect(agent.id.startsWith('session-wechat-')).toBe(true)
    const userMessages = agent.session.events.flatMap(event => event.type === 'user/message' ? [event.data] : [])
    expect(userMessages).toHaveLength(1)
    expect(userMessages[0]?.content).toEqual([{ type: 'text', text: INBOUND_TEXT }])
    expect(agent.session.deriveMessages().at(-1)).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: FAKE_REPLY }],
    })

    // The confirmed scan is on disk, owner-only, for the next start to resume.
    const stored = JSON.parse(await readFile(stateFile(), 'utf8')) as Record<string, unknown>
    expect(stored).toMatchObject({ version: 1, botToken: BOT_TOKEN, baseURL: server.url })
    if (process.platform !== 'win32') {
      expect((await stat(stateFile())).mode & 0o777).toBe(OWNER_ONLY)
    }

    await loaded.fiber.dispose()
    context = undefined
    const settled = server.paths.length
    await new Promise<void>((resolve) => { setTimeout(() => { resolve() }, 150) })
    expect(server.paths.length).toBe(settled)
  })

  it('resumes a stored session through the composed spine without a scan', { timeout: 60_000 }, async () => {
    const server = await startMockWithInbound()
    const writes = captureStderr()
    const loaded = await loadYaml(
      channelYaml(server.url),
      { botToken: BOT_TOKEN, baseURL: server.url, cursor: '' },
    )

    const unloaded = [...loaded.loader.entries()]
      .filter(entry => entry.fiber === undefined && !entry.disabled)
      .map(entry => entry.options.name)
    expect(unloaded).toEqual([])

    await server.firstSendmessage
    const record = server.sent[0]
    expect(server.sent).toHaveLength(1)
    expect(record?.msg.item_list?.[0]?.text_item?.text).toBe(FAKE_REPLY)
    expect(record?.msg.to_user_id).toBe(WECHAT_USER)
    // The stored token authorizes the reply: it was never re-issued by a scan.
    expect(record?.authorization).toBe(`Bearer ${BOT_TOKEN}`)
    expect(server.paths.filter(path => path.startsWith('/ilink/bot/get_bot_qrcode'))).toHaveLength(0)
    expect(writes).toContain(RESUMED_LINE)
    expect(writes).not.toContain(LINKED_LINE)
    expect(await lockExists()).toBe(true)

    await loaded.fiber.dispose()
    context = undefined
    expect(await lockExists()).toBe(false)
  })
})
