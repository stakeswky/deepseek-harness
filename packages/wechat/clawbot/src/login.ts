/**
 * QR-code login: fetch the code, render it to the terminal, and poll until the
 * user confirms in WeChat or the scan window elapses.
 * @module @deepseek-ai/dsh-wechat-clawbot/login
 */

import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { renderUnicodeCompact } from 'uqr'
import { IlinkError } from './ilink.ts'
import type { IlinkClient } from './ilink.ts'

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
 * @param client - the iLink client to authenticate.
 * @param io - terminal surface for the QR code and progress lines.
 * @param options - login pacing.
 * @param signal - optional caller cancellation.
 */
export async function loginViaQrcode(client: IlinkClient, io: LoginIo, options: LoginOptions, signal?: AbortSignal): Promise<void> {
  using guard = deadline(signal, options.scanTimeoutMs, 'ILINK_TIMEOUT')
  const { qrcode, content } = await underScanWindow(client.fetchQrcode(guard.signal), guard.signal)
  io.stderr.write(renderUnicodeCompact(content) + '\n')
  io.stderr.write(`wechat-clawbot: scan the QR code above in WeChat to connect this agent (${content})\n`)
  for (;;) {
    const status = await underScanWindow(client.pollQrcodeStatus(qrcode, guard.signal), guard.signal)
    if (status.botToken !== undefined) {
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
 * Await one client request under the scan-window guard. When the guard's own
 * deadline reason is present, an `ILINK_ABORTED` classification from the
 * client (an abort surfaced without the timeout reason attached) is upgraded
 * to `ILINK_TIMEOUT`; every other failure propagates unchanged.
 */
async function underScanWindow<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    return await request
  } catch (error: unknown) {
    if (error instanceof IlinkError && error.code === 'ILINK_ABORTED') {
      const timeout = timeoutOf(signal, 'ILINK_TIMEOUT')
      if (timeout !== undefined) {
        throw new IlinkError('QR scan window elapsed before confirmation', 'ILINK_TIMEOUT', { cause: timeout })
      }
    }
    throw error
  }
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
  const timeout = timeoutOf(signal, 'ILINK_TIMEOUT')
  if (timeout !== undefined) return new IlinkError('QR scan window elapsed before confirmation', 'ILINK_TIMEOUT', { cause: timeout })
  return new IlinkError('QR login aborted', 'ILINK_ABORTED', { cause: error })
}
