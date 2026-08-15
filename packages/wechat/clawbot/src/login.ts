/**
 * QR-code login: fetch the code, render it to the terminal, and poll until the
 * user confirms in WeChat or the scan window elapses.
 * @module @deepseek-ai/dsh-wechat-clawbot/login
 */

import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { renderUnicodeCompact } from 'uqr'
import { IlinkError } from './ilink.ts'
import type { IlinkClient } from './ilink.ts'
import type { IlinkQrcode, IlinkQrcodeStatus } from './types.ts'

/** Terminal surface the login flow writes to; tests substitute captures. */
export interface LoginIo {
  stderr: { write(chunk: string): unknown }
}

/** Login pacing, filled from plugin config. */
export interface LoginOptions {
  /** Total window for the user to scan and confirm. */
  scanTimeoutMs: number
  /** Pause between `get_qrcode_status` polls. */
  statusPollIntervalMs: number
}

/**
 * Run the interactive QR login and install the confirmed token on `client`.
 * A failed QR fetch is terminal, but a transient status-poll failure (HTTP,
 * API, protocol, or single-request timeout) only warns and retries on the next
 * round: the scan window, not one flaky request, bounds the login.
 * @param client - the iLink client to authenticate.
 * @param io - terminal surface for the QR code and progress lines.
 * @param options - login pacing.
 * @param signal - optional caller cancellation.
 */
export async function loginViaQrcode(client: IlinkClient, io: LoginIo, options: LoginOptions, signal?: AbortSignal): Promise<void> {
  using guard = deadline(signal, options.scanTimeoutMs, 'ILINK_TIMEOUT')
  let qr: IlinkQrcode
  try {
    qr = await client.fetchQrcode(guard.signal)
  } catch (error: unknown) {
    throw scanWindowElapsed(guard.signal) ?? error
  }
  const { qrcode, content } = qr
  io.stderr.write(renderUnicodeCompact(content) + '\n')
  io.stderr.write(`wechat-clawbot: scan the QR code above in WeChat to connect this agent (${content})\n`)
  for (;;) {
    let status: IlinkQrcodeStatus | undefined
    try {
      status = await client.pollQrcodeStatus(qrcode, guard.signal)
    } catch (error: unknown) {
      throwUnlessTransient(error, guard.signal)
      io.stderr.write(`wechat-clawbot: QR status poll failed (${error instanceof Error ? error.message : String(error)}); retrying in ${options.statusPollIntervalMs} ms\n`)
    }
    if (status?.botToken !== undefined) {
      client.adopt(status.botToken, status.baseurl)
      io.stderr.write('wechat-clawbot: WeChat linked; forwarding messages to the agent\n')
      return
    }
    try {
      await sleep(options.statusPollIntervalMs, guard.signal)
    } catch (error: unknown) {
      throw translateDelayAbort(error, guard.signal)
    }
  }
}

/**
 * The scan window's own elapsed deadline recovered off the guard signal,
 * re-attributed as the login's `ILINK_TIMEOUT`, or `undefined` while the
 * window is open. The nested client claims the shared `'ILINK_TIMEOUT'` code
 * for this abort reason as its own request timeout, so attribution comes from
 * the guard, not from the thrown error's code.
 */
function scanWindowElapsed(signal: AbortSignal): IlinkError | undefined {
  const timeout = timeoutOf(signal, 'ILINK_TIMEOUT')
  if (timeout === undefined) return undefined
  return new IlinkError('QR scan window elapsed before confirmation', 'ILINK_TIMEOUT', { cause: timeout })
}

/**
 * Rethrow a status-poll failure that ends the login: the scan window's own
 * elapsed deadline (as the scan-window `ILINK_TIMEOUT`), an expired session,
 * or an external abort. Returns for every other failure — a transient error
 * the caller reports and retries on the next round.
 */
function throwUnlessTransient(error: unknown, signal: AbortSignal): void {
  const elapsed = scanWindowElapsed(signal)
  if (elapsed !== undefined) throw elapsed
  if (error instanceof IlinkError && (error.code === 'ILINK_SESSION_EXPIRED' || error.code === 'ILINK_ABORTED')) throw error
}

/**
 * Abortable pause on the global timer. `node:timers/promises` schedules on
 * Node's internal timer list, which fake-timer test clocks cannot patch; the
 * global `setTimeout` keeps this pause test-controllable (the dsh-schedule
 * runtime sets the precedent). The resolve path removes its abort listener so
 * sequential pauses on one long-lived signal do not accumulate listeners.
 * @param ms - pause length in milliseconds.
 * @param signal - abort interrupts the pause; the rejection carries its reason.
 * @returns resolves after `ms`; rejects with the signal's Error reason (or an `AbortError`) on abort.
 */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const rejectWithReason = (): void => {
      // AbortSignal.reason is typed any; an Error reason (e.g. TimeoutReason)
      // propagates as-is, any other maps to the standard AbortError.
      const reason: unknown = signal.reason
      reject(reason instanceof Error ? reason : new DOMException('aborted', 'AbortError'))
    }
    if (signal.aborted) {
      rejectWithReason()
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort(): void {
      clearTimeout(timer)
      rejectWithReason()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Translate the AbortError a cancelled pause throws: the scan window's own
 * deadline becomes `ILINK_TIMEOUT`, any other abort `ILINK_ABORTED`.
 */
function translateDelayAbort(error: unknown, signal: AbortSignal): IlinkError {
  return scanWindowElapsed(signal) ?? new IlinkError('QR login aborted', 'ILINK_ABORTED', { cause: error })
}
