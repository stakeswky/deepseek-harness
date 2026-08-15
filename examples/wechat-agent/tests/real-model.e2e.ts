/**
 * Real-model e2e for the wechat-agent example: the scripted iLink mock stands
 * in for WeChat while the composed app talks to the real DeepSeek API, proving
 * the full scan → inbound text → model turn → sendmessage loop. Self-skips
 * without `DEEPSEEK_API_KEY` for keyless CI.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { startIlinkMock } from '@deepseek-ai/dsh-ilink-mock'
import type { IlinkMockServer } from '@deepseek-ai/dsh-ilink-mock'
import { launchWechatAgent } from './support/launch.ts'
import type { WechatRunHandle } from './support/launch.ts'

const WECHAT_USER = 'wx-user-real'
const CONTEXT_TOKEN = 'ctx-real-1'
const hasKey = Boolean(process.env.DEEPSEEK_API_KEY)

let mock: IlinkMockServer | undefined
let run: WechatRunHandle | undefined

afterEach(async () => {
  await run?.dispose()
  run = undefined
  await mock?.close()
  mock = undefined
})

describe.skipIf(!hasKey)('wechat-agent with real model', () => {
  it('bridges one WeChat text through the real DeepSeek model and back', async () => {
    mock = await startIlinkMock()
    mock.injectMessage({
      message_type: 1,
      context_token: CONTEXT_TOKEN,
      from_user_id: WECHAT_USER,
      to_user_id: 'bot',
      item_list: [{ type: 1, text_item: { text: 'Reply with exactly: pong' } }],
    })
    run = await launchWechatAgent({ env: { DSH_ILINK_BASE_URL: mock.url } })

    await mock.firstSendmessage
    const result = await run.stop()
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('')

    const record = mock.sent[0]
    expect(mock.sent).toHaveLength(1)
    expect(record?.msg.context_token).toBe(CONTEXT_TOKEN)
    expect(record?.msg.to_user_id).toBe(WECHAT_USER)
    expect(record?.msg.item_list?.[0]?.text_item?.text ?? '').toContain('pong')
  }, 120_000)
})
