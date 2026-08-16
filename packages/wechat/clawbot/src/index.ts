/**
 * `@deepseek-ai/dsh-wechat-clawbot`: the WeChat ClawBot channel plugin. On
 * mount it runs the terminal QR login against Tencent's iLink bot API, then
 * long-polls inbound WeChat messages, drives one dsh agent per WeChat user,
 * and sends each turn's final assistant text back into the conversation.
 * @module @deepseek-ai/dsh-wechat-clawbot
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
// Empty type imports carry the loader Context merge for the settlement await
// and the agent-default-model Context merge for ctx.agentDefaultModel.
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { ConversationHub } from './hub.ts'
import { ILINK_DEFAULT_BASE_URL, IlinkClient, IlinkError } from './ilink.ts'
import { WechatChannelRuntime } from './runtime.ts'
import type { ChannelStateSink } from './runtime.ts'

/** Stable Cordis plugin name. */
export const name = 'wechat-clawbot'

/** Core services the channel drives. */
export const inject = ['agentDefaultModel', 'agents']

/**
 * Plugin config; every pacing knob is deployment-tunable from cordis.yml.
 * Cordis applies the schema defaults before invoking the plugin.
 */
export interface Config {
  /** iLink endpoint base. Defaults to Tencent's public endpoint. */
  baseURL: string
  /** Total window for the user to scan and confirm the QR code. */
  scanTimeoutMs: number
  /** Pause between QR status polls. */
  statusPollIntervalMs: number
  /** Client-side cap for one long poll; must exceed the server's 35 s hold. */
  pollTimeoutMs: number
  /** Cap for every non-poll request. */
  requestTimeoutMs: number
  /** First retry delay after a failed poll; doubles per consecutive failure. */
  retryInitialMs: number
  /** Retry delay cap. */
  retryMaxMs: number
}

export const Config: z<Config> = z.object({
  baseURL: z.string().default(ILINK_DEFAULT_BASE_URL),
  scanTimeoutMs: z.number().step(1).min(1).default(600_000),
  statusPollIntervalMs: z.number().step(1).min(1).default(2_000),
  pollTimeoutMs: z.number().step(1).min(1).default(50_000),
  requestTimeoutMs: z.number().step(1).min(1).default(15_000),
  retryInitialMs: z.number().step(1).min(1).default(2_000),
  retryMaxMs: z.number().step(1).min(1).default(300_000),
})

/** The process streams the channel writes to; tests substitute captures. */
export const internals: { stderr: { write(chunk: string): unknown } } = {
  stderr: process.stderr,
}

/**
 * TODO: mount the channel over the file-backed store, and turn the two dedupe
 * constants below into config fields. Until the store, its config, and the
 * single-instance lock are wired here, every durable write is discarded, each
 * start rescans, and the dedupe window cannot be tuned from cordis.yml.
 */
function discardState(): Promise<void> {
  return Promise.resolve()
}

/** How long a delivered inbound message stays remembered for duplicate suppression. */
const DEDUPE_TTL_MS = 300_000

/** Hard cap on remembered inbound messages. */
const DEDUPE_MAX_ENTRIES = 1_000

/**
 * Mount the channel: build the client/hub/runtime and tie them to plugin lifetime.
 * @param ctx - plugin context carrying the agent registry and default model.
 * @param config - validated channel config (schema defaults already applied).
 */
export function apply(ctx: Context, config: Config): void {
  const client = new IlinkClient({
    baseURL: config.baseURL,
    pollTimeoutMs: config.pollTimeoutMs,
    requestTimeoutMs: config.requestTimeoutMs,
  })
  const io = { stderr: internals.stderr }
  const sink: ChannelStateSink = { save: discardState, clear: discardState }
  const runtime = new WechatChannelRuntime(
    client,
    new ConversationHub({ agents: ctx.agents, defaultModel: ctx.agentDefaultModel, io, client, cwd: process.cwd() }),
    io,
    {
      scanTimeoutMs: config.scanTimeoutMs,
      statusPollIntervalMs: config.statusPollIntervalMs,
      retryInitialMs: config.retryInitialMs,
      retryMaxMs: config.retryMaxMs,
      dedupe: { ttlMs: DEDUPE_TTL_MS, maxEntries: DEDUPE_MAX_ENTRIES },
    },
    sink,
  )
  ctx.effect(() => {
    const running = (async () => {
      // Loader siblings mount concurrently; await the full application before
      // creating agents so tools and adapters are not half-composed.
      await ctx.get('loader')?.await()
      await runtime.run()
    })().catch((error: unknown) => {
      // Teardown-phase aborts are the ordinary shutdown path, not failures.
      if (runtime.stopped || (error instanceof IlinkError && error.code === 'ILINK_ABORTED')) return
      internals.stderr.write(`wechat-clawbot: channel failed: ${error instanceof Error ? error.message : String(error)}\n`)
    })
    return async () => {
      await runtime.dispose()
      await running
    }
  }, 'wechat-clawbot.channel')
}
