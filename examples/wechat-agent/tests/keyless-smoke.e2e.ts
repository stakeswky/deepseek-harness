/**
 * Keyless smoke for the wechat-agent example: the real Loader tree boots from
 * `cordis.yml` without any provider key, renders the QR scan prompt against a
 * scan-only iLink mock, and shuts down cleanly on SIGINT before any model or
 * send traffic exists.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { startIlinkMock } from '@deepseek-ai/dsh-ilink-mock'
import type { IlinkMockServer } from '@deepseek-ai/dsh-ilink-mock'
import { launchWechatAgent } from './support/launch.ts'
import type { WechatRunHandle } from './support/launch.ts'

const SCAN_PROMPT = 'wechat-clawbot: scan the QR code above in WeChat to connect this agent'

let mock: IlinkMockServer | undefined
let run: WechatRunHandle | undefined

afterEach(async () => {
  await run?.dispose()
  run = undefined
  await mock?.close()
  mock = undefined
})

describe('wechat-agent keyless smoke', () => {
  it('boots the real Loader tree to the QR scan prompt without a key', async () => {
    mock = await startIlinkMock({ scanOnly: true, qrcodeContent: 'https://weixin.qq.com/x/keyless-smoke' })
    run = await launchWechatAgent({
      env: {
        DSH_ILINK_BASE_URL: mock.url,
        // Keyless by construction: drop any ambient key so the boot proves the
        // tree needs none to reach the scan prompt.
        DEEPSEEK_API_KEY: undefined,
      },
    })
    await run.waitForStderr(SCAN_PROMPT)

    const result = await run.stop('SIGINT')
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('(https://weixin.qq.com/x/keyless-smoke)')
    expect(result.stderr).not.toContain('channel failed')
    // The scan never confirms, so no updates poll or send traffic may exist.
    expect(mock.sent).toEqual([])
    expect(mock.paths.some(path => path.startsWith('/ilink/bot/getupdates'))).toBe(false)
  })
})
