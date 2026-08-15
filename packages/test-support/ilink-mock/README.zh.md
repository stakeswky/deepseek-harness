# `@deepseek-ai/dsh-ilink-mock`

[English](README.md) | 中文

用于微信通道测试的腾讯 iLink ClawBot bot HTTP API 可脚本化 mock。`startIlinkMock(script)` 绑定动态回环端口并提供通道驱动的四个端点：`get_bot_qrcode` 返回脚本指定的二维码内容，`get_qrcode_status` 在首次轮询即以脚本指定的 bot token 确认（scan-only 模式下则永远保持 pending），`getupdates` 是由 `injectMessage` 喂消息的可唤醒长轮询，每个 `sendmessage` 连同其 bearer 头一起被记录。

句柄暴露记录的请求路径与 `sendmessage` 记录、`firstSendmessage` promise、用于测试确定性时序的挂起轮询计数，以及幂等的 `close()`（强制终止挂起连接）。

这是 support 层测试基础设施，不是产品 API。
