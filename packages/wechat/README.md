# wechat/ — WeChat ClawBot channel

English | [中文](README.zh.md)

WeChat ClawBot channel packages: connect dsh agents to WeChat personal-account bots over Tencent's iLink protocol. The group holds channel Consumers over the core agent registry — no package here defines a service or owns a `ctx` key ([design](../../.agents/notes/implemented/feature/2026-08-15-wechat-clawbot-channel.md)).

| Package | Role |
|---|---|
| [`clawbot/`](clawbot/README.md) | Terminal QR login plus the iLink long-poll bridge: one dsh agent per WeChat contact, final assistant text sent back into the conversation. |

The runnable composition is [`examples/wechat-agent`](../../examples/wechat-agent/README.md) over the [`wechat-demo`](../examples/wechat-demo/README.md) app.
