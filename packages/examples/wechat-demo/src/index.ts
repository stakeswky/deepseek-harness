/**
 * The WeChat ClawBot demo app: the default agent spine
 * ({@link @deepseek-ai/dsh-agent-spine-demo}), the default-model selection the
 * channel reads, JSONL session persistence, semantic checkpointing, and the
 * {@link @deepseek-ai/dsh-wechat-clawbot} channel. The app owns those plugins
 * through one ordered lifecycle so WeChat conversations quiesce before
 * persistence detaches. It writes nothing to stdout; the QR code and channel
 * diagnostics ride stderr. It pre-creates no agents and leaves adapters to the
 * leaf, which must likewise avoid stdout loggers. Named exports are required so
 * Loader retains this plugin's `Config` schema (see docs/postmortem/0001).
 * @module @deepseek-ai/dsh-wechat-demo
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import AgentDefaultModel from '@deepseek-ai/dsh-agent-default-model'
import * as agentCore from '@deepseek-ai/dsh-agent-spine-demo'
import * as sessionCheckpointPolicy from '@deepseek-ai/dsh-session-checkpoint-policy'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as wechatClawbot from '@deepseek-ai/dsh-wechat-clawbot'

export const name = 'wechat-demo'
const DEFAULT_PERSISTENCE_ROOT = './.sessions'

/**
 * App config: the swappable per-deployment values. `provider` and `model` seed
 * the default-model selection the channel reads for every agent it creates per
 * WeChat user; `persona` is the deployment persona (forwarded to the
 * system-prompt plugin); `persistenceRoot` is the JSONL backend's directory;
 * `wechat` is the channel's own config, forwarded verbatim.
 */
export interface Config {
  /** Provider route for the agents the channel creates per WeChat user. */
  provider: string
  /** Model name for channel-created agents (must have a registered adapter). */
  model: string
  /** Deployment persona (the system-prompt plugin's `persona` config). */
  persona?: string
  /** Directory for JSONL sessions. Defaults to `./.sessions`. */
  persistenceRoot?: string
  /** WeChat channel config forwarded verbatim to `dsh-wechat-clawbot`; its schema fills omissions. */
  wechat: wechatClawbot.Config
}

export const Config: z<Config> = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  persona: z.string(),
  persistenceRoot: z.string().default(DEFAULT_PERSISTENCE_ROOT),
  wechat: wechatClawbot.Config,
})

/**
 * Compose the spine with the WeChat channel. The agent-spine-demo bundle
 * pre-creates NO agents (its `agents` list defaults to `[]`) and carries the
 * deployment `persona`; the default-model entry feeds the channel's per-user
 * agent creation; the JSONL backend persists under `persistenceRoot`; the
 * channel owns stderr for the QR code and creates one agent per WeChat user.
 * The composite effect unloads in reverse order, keeping checkpoint and
 * persistence listeners attached until the channel's agents have flushed their
 * closing events. No logger, no `hmr` — stdout stays empty.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const persistenceRoot = config.persistenceRoot ?? DEFAULT_PERSISTENCE_ROOT
  await ctx.effect(async function* () {
    const spine = ctx.plugin(agentCore, {
      ...agentCore.pickSpineConfig({
        ...config.persona !== undefined ? { persona: config.persona } : {},
        // Pure-conversation demo: no workspace backs a WeChat chat, so prompts
        // stay hermetic, and no shell executor is composed, so the spine's
        // bash tool must stay unmounted rather than pend on `ctx.shell`.
        workspaceContext: false,
        toolBash: false,
      }),
      goals: {},
    })
    await spine
    yield spine.dispose
    // The channel reads `ctx.agentDefaultModel` for every agent it creates.
    const defaultModel = ctx.plugin(AgentDefaultModel, { provider: config.provider, model: config.model })
    await defaultModel
    yield defaultModel.dispose
    const persistence = ctx.plugin(JsonlSessionPersistence, { root: persistenceRoot })
    await persistence
    yield persistence.dispose
    const checkpoint = ctx.plugin(sessionCheckpointPolicy)
    await checkpoint
    yield checkpoint.dispose
    // Deliberately no SqliteSessionQueryEngine layer: this app mounts no
    // session-query consumer (unlike acp-demo, whose leaves opt into one).
    const channel = ctx.plugin(wechatClawbot, config.wechat)
    await channel
    yield channel.dispose
  }, 'wechat-demo.composition')
}
