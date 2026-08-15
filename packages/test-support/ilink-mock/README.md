# `@deepseek-ai/dsh-ilink-mock`

English | [中文](README.zh.md)

Scriptable mock of Tencent's iLink ClawBot bot HTTP API for WeChat channel tests. `startIlinkMock(script)` binds a dynamic loopback port and serves the four endpoints the channel drives: `get_bot_qrcode` returns the scripted QR content, `get_qrcode_status` confirms on the first poll with the scripted bot token (or holds pending forever in scan-only mode), `getupdates` is a wakeable long poll fed by `injectMessage`, and every `sendmessage` is recorded with its bearer header.

The handle exposes the recorded request paths and `sendmessage` records, a `firstSendmessage` promise, a parked-poll count for deterministic test sequencing, and an idempotent `close()` that force-terminates parked connections.

This is support-tier test infrastructure, not product API.
