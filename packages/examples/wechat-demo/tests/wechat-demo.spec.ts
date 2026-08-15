import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import * as wechatClawbot from '@deepseek-ai/dsh-wechat-clawbot'
import * as wechatDemo from '../src/index.ts'

/**
 * In-process unit coverage for the @deepseek-ai/dsh-wechat-demo composition:
 * mounting it brings up the agent-spine-demo spine + the default-model entry +
 * JSONL persistence + checkpointing + the WeChat channel in one `ctx.plugin`.
 * It loads no Loader-only plugin (no hmr), so it mounts in a plain Context.
 * The channel's iLink traffic runs against a scripted fetch stub: the QR fetch
 * and status poll confirm immediately and the long poll parks until disposal
 * aborts it, so no test touches the network.
 */

const LINKED_LINE = 'wechat-clawbot: WeChat linked; forwarding messages to the agent\n'

const disposers: (() => Promise<void>)[] = []
// `string | undefined` (not optional properties): the values come straight
// from `process.env` reads, which `exactOptionalPropertyTypes` refuses to
// assign into optional `string` slots.
const savedEnv: { DSH_HOME: string | undefined; DSH_AGENTS_HOME: string | undefined } = {
  DSH_HOME: undefined,
  DSH_AGENTS_HOME: undefined,
}
const originalStderr = wechatClawbot.internals.stderr

/** Everything the channel wrote to its substituted stderr. */
let writes: string[] = []
/** Resolvers for the NEXT `getupdates` long poll; login has settled by then. */
let updatesWaiters: (() => void)[] = []

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

/** Script the iLink endpoints: instant QR confirm, then a parked long poll. */
function stubIlinkFetch(): void {
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    const signal = init.signal as AbortSignal
    if (url.includes('/ilink/bot/get_bot_qrcode')) {
      return Promise.resolve(jsonResponse({ ret: 0, qrcode: 'poll-key', qrcode_img_content: 'https://weixin.qq.com/x/demo' }))
    }
    if (url.includes('/ilink/bot/get_qrcode_status')) {
      return Promise.resolve(jsonResponse({ ret: 0, bot_token: 'bot-token' }))
    }
    for (const resolve of updatesWaiters.splice(0)) resolve()
    return new Promise<Response>((_resolve, reject) => {
      const rejectWithReason = (): void => {
        const reason: unknown = signal.reason
        reject(reason instanceof Error ? reason : new DOMException('aborted', 'AbortError'))
      }
      if (signal.aborted) {
        rejectWithReason()
        return
      }
      signal.addEventListener('abort', rejectWithReason, { once: true })
    })
  }))
}

/** Resolves when the channel starts long-polling, i.e. QR login completed. */
function nextUpdatesPoll(): Promise<void> {
  return new Promise((resolve) => { updatesWaiters.push(resolve) })
}

async function mount(config: Partial<wechatDemo.Config>): Promise<Context> {
  const ctx = new Context()
  config.persistenceRoot ??= await mkdtemp(join(tmpdir(), 'dsh-wechat-demo-persistence-'))
  disposers.push(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(wechatDemo, config as wechatDemo.Config)
  return ctx
}

beforeEach(async () => {
  // Isolate skill discovery from the developer's real ~/.dsh home.
  const home = await mkdtemp(join(tmpdir(), 'dsh-wechat-demo-skills-'))
  savedEnv.DSH_HOME = process.env.DSH_HOME
  savedEnv.DSH_AGENTS_HOME = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = join(home, '.dsh')
  process.env.DSH_AGENTS_HOME = join(home, '.agents')
  writes = []
  updatesWaiters = []
  wechatClawbot.internals.stderr = { write: (chunk: string): boolean => { writes.push(chunk); return true } }
  stubIlinkFetch()
})

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
  wechatClawbot.internals.stderr = originalStderr
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  if (savedEnv.DSH_HOME === undefined) {
    delete process.env.DSH_HOME
  } else {
    process.env.DSH_HOME = savedEnv.DSH_HOME
  }
  if (savedEnv.DSH_AGENTS_HOME === undefined) {
    delete process.env.DSH_AGENTS_HOME
  } else {
    process.env.DSH_AGENTS_HOME = savedEnv.DSH_AGENTS_HOME
  }
})

describe('dsh-wechat-demo composition', () => {
  it('brings up the spine + default model + persistence + the WeChat channel', async () => {
    const firstPoll = nextUpdatesPoll()
    const ctx = await mount({
      provider: 'mock',
      model: 'mock-model',
      persona: 'hi',
      wechat: { statusPollIntervalMs: 25 } as wechatClawbot.Config,
    })
    await firstPoll

    expect(ctx.get('agents')).toBeDefined()
    expect(ctx.get('sessions')).toBeDefined()
    expect(ctx.get('sessionPersistence')).toBeDefined()
    expect(ctx.get('agentLoop')).toBeDefined()
    expect(ctx.get('agentDefaultModel')?.currentSelection()).toEqual({ provider: 'mock', model: 'mock-model' })
    // Deliberate omissions: no session-query consumer, and no bash/workspace
    // context because this pure-conversation app composes no shell executor.
    expect(ctx.get('sessionQuery')).toBeUndefined()
    expect(ctx.get('tools')?.get('bash')).toBeUndefined()
    expect(ctx.get('tools')?.get('skill')).toBeDefined()
    expect(ctx.get('goals')).toBeDefined()
    // No pre-created agents — the channel creates them per WeChat user.
    expect(ctx.get('agents')!.list()).toHaveLength(0)
    expect(writes).toContain(LINKED_LINE)
    await ctx.fiber.dispose()
    expect(writes.some(chunk => chunk.includes('channel failed'))).toBe(false)
  })

  it('defaults the persistence root when apply is called directly without one', async () => {
    // Exercises the `DEFAULT_PERSISTENCE_ROOT` fallback for a direct-apply caller
    // that bypasses the schema's `.default(...)`; the channel config comes from
    // its own schema's defaults. No persona: covers the omitted-persona branch.
    const ctx = new Context()
    disposers.push(async () => { await ctx.fiber.dispose() })
    const firstPoll = nextUpdatesPoll()
    await wechatDemo.apply(ctx, {
      provider: 'mock',
      model: 'mock-model',
      wechat: new wechatClawbot.Config(),
    })
    await firstPoll
    expect(ctx.get('sessionPersistence')).toBeDefined()
    await ctx.fiber.dispose()
  })

  it('has the namespace-plugin export shape (no stray default) so the Loader keeps name/Config/apply', () => {
    // A default export would make `unwrapExports` collapse this inject-less namespace and silently
    // drop `name`/`Config` while the app still boots. Guard the postmortem-0001 shape directly.
    expect('default' in wechatDemo).toBe(false)
    expect(typeof wechatDemo.apply).toBe('function')

    const loader = Object.create(Loader.prototype) as Loader
    const unwrapped = loader.unwrapExports(wechatDemo) as Record<string, unknown>
    expect(unwrapped).toBe(wechatDemo)
    expect(unwrapped.name).toBe('wechat-demo')
    expect(unwrapped.Config).toBeDefined()
    expect(typeof unwrapped.apply).toBe('function')
  })
})
