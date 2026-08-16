# Agent Note: WeChat ClawBot channel over Tencent's iLink bot API

Status: implemented

English | [中文](2026-08-15-wechat-clawbot-channel.zh.md)

## Problem

Every dsh entry point (CLI, ACP, SDK, web GUI) assumes an operator at a terminal or an automation client; nothing lets an ordinary person chat with an agent from a consumer messenger. Tencent's iLink ClawBot API exposes WeChat personal-account bots over plain HTTP — QR login plus long poll — so a minimal channel is feasible without native protocol work. There is no official specification or test server available to this repository: the wire behavior is known only through public reverse-engineered clients (x1ah/wechat-ilink-demo, hao-ji-xing/openclaw-weixin, SailRuo/SiverKing), and no `DEEPSEEK_API_KEY` was present in the build environment, so nothing could be recorded against a real model either.

## Decision

[`packages/wechat/clawbot`](../../../../packages/wechat/clawbot/README.md) is one channel plugin — a Consumer of `agents` and `agentDefaultModel` — not a capability seam. The precedent is `dsh-acp`: a channel adapts an external client population to the existing agent registry, defines no service, and owns no `ctx` key; a seam's three roles are justified only when they evolve independently, and there is exactly one WeChat mechanism. The internal client/login/hub/runtime split keeps a later Service Definition extraction cheap if a second messaging channel ever arrives. The channel appends no session events of its own: everything model-visible it forwards is an ordinary `user/message` the core log already records, so model-visible ⟺ logged holds without a format change.

## iLink protocol facts the implementation relies on

Cross-checked across the three public clients, unverified against Tencent's live server (a divergent field fails loud as `ILINK_PROTOCOL`): four endpoints (`get_bot_qrcode?bot_type=3`, `get_qrcode_status`, `getupdates`, `sendmessage`); `AuthorizationType: ilink_bot_token` plus a per-request random base64 `X-WECHAT-UIN` on every call and `base_info.channel_version: '1.0.2'` on POSTs; a confirmed scan returns `bot_token` (thereafter `authorization: Bearer …`) and may relocate the base URL via `baseurl`; `getupdates` holds ~35 s and advances a `get_updates_buf` cursor, with `message_type === 2` marking the bot's own echo; every reply must echo the inbound `context_token` to stay inside the conversation window; wire `ret === -14` signals an occasional bot-session expiry, which the channel maps to `ILINK_SESSION_EXPIRED` and answers with a terminal rescan prompt rather than an automatic re-login.

`qrcode_img_content` is treated as QR-encodable text (a URL rendered in the terminal by `uqr`), although the field name alone would admit image bytes: x1ah's protocol notes describe it as a recognizable QR URL for terminal display, and SiverKing renders it in a terminal. The first login against the real server is the standing verification point; a wrong assumption fails visibly at the terminal render, and the prompt line always carries the raw content as fallback.

## WeChat ids stay unbranded

`from_user_id` / `ilink_user_id` / `context_token` remain bare strings, not `Branded`: they are runtime-narrowed at the wire boundary, flow only inside this package, and appear in no other package's interface, so branding would buy nothing until a channel seam is extracted — at which point they become cross-boundary ids and the repository rule applies.

## Keyless double-mock snapshot

With no key available, the shipped `scan-and-reply` scenario replays the real Loader tree — example `cordis.yml`, app bin, both signal paths, QR render, and the `sendmessage` echo — against two local mocks: [`packages/test-support/ilink-mock`](../../../../packages/test-support/ilink-mock/README.md) for the channel side and `llm-mock-server` for the adapter side. Record mode is meaningless for this scenario (both ends are mocks; golden write-back is `DSH_SNAPSHOT=refresh` only), so no real-protocol fixture exists: the double mock proves composition and channel mechanics, not live wire compatibility. A real-API recording and the first real-device scan remain the outstanding verification, together with the timer detail that vitest fake timers cannot drive `node:timers/promises` — the login/backoff pauses use a global-`setTimeout` sleep helper so tests can use fake timers deterministically.

## Alternatives considered

**A wechat capability seam (Service Definition + provider + Consumer packages).** Rejected: one mechanism with no independent role evolution; the acp precedent shows a channel lives comfortably as one plugin, and the in-package module split preserves the extraction path.

**Branding the WeChat ids now.** Rejected: the brand rule targets opaque ids crossing package boundaries; these never leave the package, and a brand would only decorate the wire-narrowing code.

**Persisting the bot token and poll cursor across restarts.** Rejected for this milestone on the then-believed expiry: the token was read as expiring server-side in about a day with unverified refresh semantics, so persistence looked like a way to defer the same rescan; deferred together with proactive re-login. That expiry reading was wrong — superseded by [session persistence](2026-08-15-wechat-clawbot-session-persistence.md).

**Recording a real-API fixture for the snapshot lane.** Impossible in the build environment (no key, no Tencent test server) and deliberately not simulated: the keyless lane stays deterministic, and the gap is named instead of papered over.

## Consequences

A WeChat personal account can front a dsh agent: scan, chat, one agent per contact, replies in the same conversation window. The cost ledger is the README's limitations table — text only, no proactive sends, no conversation resume across a restart, an occasional expiry that ends the poll loop until a rescan — plus the standing risk that reverse-engineered fields diverge from the live server, which surfaces as loud `ILINK_PROTOCOL`/`ILINK_API` failures rather than silent misbehavior. The composed demo ([`wechat-demo`](../../../../packages/examples/wechat-demo/README.md)) pins the pure-conversation stance (`workspaceContext: false`, `toolBash: false`, no session-query engine), so growing the channel into a tool-using bot is a composition change, not a channel change.
