# `@deepseek-ai/dsh-ilink-mock`

[English](README.md) | 中文

用于微信通道测试的腾讯 iLink ClawBot bot HTTP API 可脚本化 mock。`startIlinkMock(script)` 绑定动态回环端口并提供通道驱动的四个端点：`get_bot_qrcode` 返回脚本指定的二维码内容，`get_qrcode_status` 在首次轮询即以脚本指定的 bot token 确认（scan-only 模式下则永远保持 pending），`getupdates` 是由 `injectMessage` 喂消息的可唤醒长轮询，每个 `sendmessage` 连同其 bearer 头一起被记录。

句柄暴露记录的请求路径与 `sendmessage` 记录、`firstSendmessage` promise、用于测试确定性时序的挂起轮询计数，以及幂等的 `close()`（强制终止挂起连接）。

`injectMessage` 原样投递每条消息，因此脚本里写上 `msg_id` 与 `create_time_ms` 就能按通道去重所依据的身份重投同一条消息。`expireUpdatesAfter: N` 让第 N 次及其之后的每次 `getupdates` 都以 `{ ret: -14 }`（会话过期码）应答，优先于队列中的任何消息，且不挂起。

这是 support 层测试基础设施，不是产品 API。

## 模型体验

无影响，因为该 mock 只为通道测试替代 iLink bot 的 wire 行为，从不触及模型请求。

#### KV Cache 影响

无；流量终止于回环 mock。

## 已知限制与暂缓事项

- **只支持首次轮询即确认** —— `get_qrcode_status` 要么立即确认，要么（scan-only）永远挂起；不建模「先 pending 后确认」的脚本序列。
- **只脚本化会话过期这一种失败** —— 除 `expireUpdatesAfter` 判失败的那些轮询外，每个端点都以 HTTP 200 与 `ret: 0` 应答；通道其余的错误分类路径（其他 `ret !== 0` 码、5xx、畸形响应体、超时）由 `packages/wechat/clawbot/tests` 里的 fetch stub 单测覆盖，不经过本服务器。
- **单一共享对话流** —— 只有一个消息队列和全局 cursor；不建模按联系人路由或多 bot 行为。
