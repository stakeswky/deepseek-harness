/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-wechat-demo`.
 * @module @deepseek-ai/dsh-wechat-demo/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-wechat-demo'

/** Cordis companion plugin name. */
export const name = 'wechat-demo-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: this composition package owns no independent event
 * stream or mutable data — channel state lives in dsh-wechat-clawbot and
 * session data in the composed persistence; the composition spec and the
 * runnable wechat-agent example cover its wiring.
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
