/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-wechat-clawbot`.
 * @module @deepseek-ai/dsh-wechat-clawbot/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-wechat-clawbot'

/** Cordis companion plugin name. */
export const name = 'wechat-clawbot-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: the channel contributes no session events of its own —
 * every model-visible input it forwards is the followup user/message the core
 * session log already records — and its durable state document and in-process
 * dedupe table are reachable only from the mounted runtime, not from any
 * registered service or event stream; file round-trip, permission, and
 * eviction contracts are pinned by package tests.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */
