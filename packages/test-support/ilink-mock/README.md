# `@deepseek-ai/dsh-ilink-mock`

English | [中文](README.zh.md)

Scriptable mock of Tencent's iLink ClawBot bot HTTP API for WeChat channel tests. `startIlinkMock(script)` binds a dynamic loopback port and serves the four endpoints the channel drives: `get_bot_qrcode` returns the scripted QR content, `get_qrcode_status` confirms on the first poll with the scripted bot token (or holds pending forever in scan-only mode), `getupdates` is a wakeable long poll fed by `injectMessage`, and every `sendmessage` is recorded with its bearer header.

The handle exposes the recorded request paths and `sendmessage` records, a `firstSendmessage` promise, a parked-poll count for deterministic test sequencing, and an idempotent `close()` that force-terminates parked connections.

This is support-tier test infrastructure, not product API.

## Model Experience

None, as the mock substitutes iLink bot wire behavior for channel tests and never touches a model request.

#### KV Cache effect

None; traffic terminates at the loopback mock.

## Known Limitations and Deferred Work

- **First-poll confirmation only** — `get_qrcode_status` either confirms immediately or (scan-only) holds pending forever; a scripted pending-then-confirm sequence is not modeled.
- **No failure injection** — every endpoint answers HTTP 200 with `ret: 0`; the channel's error-taxonomy paths (`ret !== 0`, 5xx, malformed bodies, timeouts) are exercised by fetch-stub unit tests in `packages/wechat/clawbot/tests`, not through this server.
- **One shared conversation stream** — a single message queue and global cursor; per-contact routing or multi-bot behavior is not modeled.
