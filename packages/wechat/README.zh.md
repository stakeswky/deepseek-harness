# wechat/ — 微信 ClawBot 通道

[English](README.md) | 中文

微信 ClawBot 通道包：通过腾讯 iLink 协议把 dsh agent（智能体）接入微信个人号 Bot。本组只包含核心 agent 注册表之上的通道 Consumer——组内没有任何包定义服务或占有 `ctx` 键（[设计](../../.agents/notes/implemented/feature/2026-08-15-wechat-clawbot-channel.md)）。

| 包 | 职责 |
|---|---|
| [`clawbot/`](clawbot/README.md) | 终端扫码登录加 iLink 长轮询桥：每个微信联系人一个 dsh agent，把最终 assistant 文本发回对话。 |

可运行组合是 [`examples/wechat-agent`](../../examples/wechat-agent/README.md)，基于 [`wechat-demo`](../examples/wechat-demo/README.md) 应用。
