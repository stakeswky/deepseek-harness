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
import { acquireInstanceLock } from './lock.ts'
import { WechatChannelRuntime } from './runtime.ts'
import { SessionStateStore, resolveStateSpec } from './state.ts'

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
  /** Durable state document; defaults to `wechat-clawbot/v1/session.json` under the harness home. */
  statePath?: string
  /** Harness home used when `statePath` is omitted; defaults to `$DSH_HOME` or `~/.dsh`. */
  dshHome?: string
  /** How long a delivered inbound message stays remembered for duplicate suppression. */
  dedupeTtlMs: number
  /** Hard cap on remembered inbound messages. */
  dedupeMaxEntries: number
}

export const Config: z<Config> = z.object({
  baseURL: z.string().default(ILINK_DEFAULT_BASE_URL),
  scanTimeoutMs: z.number().step(1).min(1).default(600_000),
  statusPollIntervalMs: z.number().step(1).min(1).default(2_000),
  pollTimeoutMs: z.number().step(1).min(1).default(50_000),
  requestTimeoutMs: z.number().step(1).min(1).default(15_000),
  retryInitialMs: z.number().step(1).min(1).default(2_000),
  retryMaxMs: z.number().step(1).min(1).default(300_000),
  statePath: z.string(),
  dshHome: z.string(),
  dedupeTtlMs: z.number().step(1).min(1).default(300_000),
  dedupeMaxEntries: z.number().step(1).min(1).default(1_000),
})

/** The process streams the channel writes to; tests substitute captures. */
export const internals: { stderr: { write(chunk: string): unknown } } = {
  stderr: process.stderr,
}

/**
 * Mount the channel over a locked, restorable state document.
 * @param ctx - plugin context carrying the agent registry and default model.
 * @param config - validated channel config (schema defaults already applied).
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const spec = resolveStateSpec(config)
  const store = new SessionStateStore(spec)
  // Every acquired resource is yielded in the same synchronous span that takes
  // it: a dispose during mount stops this generator at its current yield and
  // runs only the disposers registered so far.
  await ctx.effect(async function* () {
    const lock = await acquireInstanceLock(spec.lockFilename)
    yield async () => { await lock.release() }

    const loaded = await store.load()
    if (loaded.kind === 'unusable') {
      internals.stderr.write(`wechat-clawbot: ignoring the stored session (${loaded.reason}); a fresh scan is required\n`)
    }
    const restored = loaded.kind === 'loaded' ? loaded.state : undefined
    if (restored !== undefined && restored.baseURL !== config.baseURL) {
      internals.stderr.write(
        `wechat-clawbot: resuming against ${restored.baseURL} which differs from the configured ${config.baseURL};`
        + ` delete ${spec.filename} to switch endpoints\n`,
      )
    }

    const client = new IlinkClient({
      baseURL: config.baseURL,
      pollTimeoutMs: config.pollTimeoutMs,
      requestTimeoutMs: config.requestTimeoutMs,
    })
    // The constructor sets the fallback base; adopt installs the stored one and
    // is the only path that validates it.
    if (restored !== undefined) client.adopt(restored.botToken, restored.baseURL)
    const io = { stderr: internals.stderr }
    const runtime = new WechatChannelRuntime(
      client,
      new ConversationHub({ agents: ctx.agents, defaultModel: ctx.agentDefaultModel, io, client, cwd: process.cwd() }),
      io,
      {
        scanTimeoutMs: config.scanTimeoutMs,
        statusPollIntervalMs: config.statusPollIntervalMs,
        retryInitialMs: config.retryInitialMs,
        retryMaxMs: config.retryMaxMs,
        dedupe: { ttlMs: config.dedupeTtlMs, maxEntries: config.dedupeMaxEntries },
      },
      store,
      restored?.cursor ?? '',
    )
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
    // Registered last, so it runs first. It must not reject: the disposer chain
    // is fail-fast, and the lock release registered before it sits at the tail.
    yield async () => {
      try {
        await runtime.dispose()
        await running
      } catch (error: unknown) {
        internals.stderr.write(`wechat-clawbot: teardown failed (${error instanceof Error ? error.message : String(error)})\n`)
      }
    }
  }, 'wechat-clawbot.channel')
}
