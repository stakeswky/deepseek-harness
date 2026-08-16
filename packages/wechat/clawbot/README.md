# @deepseek-ai/dsh-wechat-clawbot

English | [中文](README.zh.md)

The WeChat ClawBot channel plugin: it connects a running dsh application to one WeChat personal account over Tencent's iLink bot HTTP API (`ilinkai.weixin.qq.com`). On mount it renders a login QR code on stderr, waits for the scan to confirm, then long-polls inbound WeChat messages, drives one dsh agent per WeChat contact, and sends each turn's final assistant text back into the conversation.

This is a channel **Consumer** over the core `agents` registry and `agentDefaultModel` selection, not a capability seam: it defines no service, registers nothing for other plugins, and owns no `ctx` key — the same topology as `@deepseek-ai/dsh-acp` ([design](../../../.agents/notes/implemented/feature/2026-08-15-wechat-clawbot-channel.md)). Everything model-visible it forwards is an ordinary `user/message` the core session log already records, so it contributes no session events of its own.

## QR login

1. `GET /ilink/bot/get_bot_qrcode?bot_type=3` returns a poll key plus `qrcode_img_content`; the channel renders that content as a Unicode QR block on stderr (via `uqr`) and prints a prompt line carrying the raw content as a fallback for terminals that render the block badly.
2. `GET /ilink/bot/get_qrcode_status` is polled every `statusPollIntervalMs` until the user confirms in WeChat. A confirmed scan returns `bot_token` (sent as `authorization: Bearer …` from then on) and may relocate the API base via `baseurl`.
3. No confirmation within `scanTimeoutMs` fails the login with `ILINK_TIMEOUT`; Ctrl-C during the wait is the ordinary shutdown path, not a failure.

A confirmed scan survives the process. The bot token, the adopted base URL, and the latest poll cursor are written atomically to `statePath` at mode `0600`, so the next start resumes that session and continues the poll from the stored cursor with no second scan. A document that is unreadable, malformed, or readable beyond its owner is ignored with one stderr warning and costs a rescan; a stored base URL that differs from the configured `baseURL` wins and is reported on stderr, because it is the base the live session was issued against. A wire `ret === -14` (`ILINK_SESSION_EXPIRED`) at any later point deletes the document and ends the poll loop with a stderr prompt to restart and rescan.

One process at a time owns that document. Mounting takes `<statePath>.instance-lock` before the resume or scan and releases it last during teardown, so a second instance over the same state fails to mount — naming the lock path and the recorded pid — rather than fighting the first for iLink's single live connection.

## Message flow

`POST /ilink/bot/getupdates` long-polls with a server-issued cursor; an empty batch after the server's ~35 s hold is a normal return. The channel skips the bot's own echoes (`message_type === 2`) and any redelivery the dedupe window already recorded, and silently drops any message without a wire-valid user id (`from_user_id`, falling back to `ilink_user_id`), a `context_token`, or at least one non-empty `type === 1` text item. Each accepted message enqueues onto its sender's FIFO reply chain: the first message creates that contact's agent (session id `session-wechat-<uuid>`), later ones reuse it, and different contacts proceed concurrently. The reply is the turn's last non-empty assistant text, sent through `POST /ilink/bot/sendmessage` with the inbound `context_token` echoed as the protocol requires; a turn with no assistant text sends nothing, and a failed send drops only that reply (stderr warning), never the conversation. Poll failures back off exponentially from `retryInitialMs` to `retryMaxMs` and reset on success. Unmounting the plugin cancels live turns, drains the reply chains, then disposes the agents.

## Config

| Key | Default | Meaning |
|---|---|---|
| `baseURL` | `https://ilinkai.weixin.qq.com` | iLink endpoint base; a confirmed scan may relocate it via the wire `baseurl`. |
| `scanTimeoutMs` | `600000` | Total window for the user to scan and confirm the QR code. |
| `statusPollIntervalMs` | `2000` | Pause between `get_qrcode_status` polls. |
| `pollTimeoutMs` | `50000` | Client-side cap for one `getupdates` long poll; must exceed the server's ~35 s hold. |
| `requestTimeoutMs` | `15000` | Cap for every non-poll request. |
| `retryInitialMs` | `2000` | First retry delay after a failed poll; doubles per consecutive failure. |
| `retryMaxMs` | `300000` | Retry delay cap. |
| `statePath` | `<dshHome>/wechat-clawbot/v1/session.json` | Durable state document holding the bot token, adopted base URL, and poll cursor. |
| `dshHome` | `$DSH_HOME`, else `~/.dsh` | Harness home resolved when `statePath` is omitted. |
| `dedupeTtlMs` | `300000` | How long a delivered inbound message stays remembered for duplicate suppression. |
| `dedupeMaxEntries` | `1000` | Hard cap on remembered inbound messages; the oldest go first. |

```yaml
- id: wechat-clawbot
  name: '@deepseek-ai/dsh-wechat-clawbot'
```

## Protocol endpoints

| Endpoint | Method | Purpose |
|---|---|---|
| `/ilink/bot/get_bot_qrcode?bot_type=3` | GET | Fetch a login QR code (poll key + content to render). |
| `/ilink/bot/get_qrcode_status?qrcode=…` | GET | Poll for scan confirmation; returns `bot_token` (+ optional `baseurl`) once confirmed. |
| `/ilink/bot/getupdates` | POST | Long-poll inbound messages with the `get_updates_buf` cursor. |
| `/ilink/bot/sendmessage` | POST | Send one text reply echoing the inbound `context_token`. |

Every request carries `AuthorizationType: ilink_bot_token` and a per-request random base64 `X-WECHAT-UIN`; POST bodies carry `base_info.channel_version: '1.0.2'`; once adopted, the bot token rides `authorization: Bearer …`.

## Errors

Every client failure is an `IlinkError` tagged with one `IlinkErrorCode`:

| Code | Meaning |
|---|---|
| `ILINK_HTTP` | Transport failure or non-2xx status. |
| `ILINK_PROTOCOL` | The body is not the JSON the endpoint promises. |
| `ILINK_API` | Wire `ret` is a non-zero application error. |
| `ILINK_SESSION_EXPIRED` | Wire `ret === -14`: the bot token lapsed; rescan required. |
| `ILINK_ABORTED` | The caller's signal aborted the request. |
| `ILINK_TIMEOUT` | The client's own deadline (or the scan window) elapsed. |

## Model Experience

### Inbound WeChat text

#### What the model sees

Each accepted WeChat message becomes one `user/message` with `source: { kind: 'user' }` whose single text block is the newline-joined non-empty `type === 1` text items — no channel framing, and no WeChat ids or `context_token`. The reply direction adds nothing: the turn's final assistant text leaves for WeChat outside the session, and no delivery acknowledgment or send failure enters context.

#### Token effect

Data-dependent: one user message per accepted WeChat text, retained in that contact's session history for the channel's lifetime; the channel imposes no cap or compaction of its own. A redelivery the dedupe window recognizes is dropped before it reaches a session, so a message the server sends twice still costs one user message.

#### KV Cache effect

Append-only within one contact's session: each new WeChat message follows the reusable request prefix. Different WeChat contacts drive separate agents (`session-wechat-<uuid>`) whose requests are independent and share no prefix.

## Known Limitations and Deferred Work

- **Text only** — non-text `item_list` items (images, voice, video, files) are ignored, and a message with no text item is dropped without a reply.
- **No typing indicator** — the contact sees nothing between their message and the reply.
- **The stored session is a plaintext bot token on disk** — `statePath` keeps the token, adopted base URL, and poll cursor at mode `0600` under the harness home so a restart resumes and continues from that cursor; the document is not encrypted, so read access to it is access to the WeChat account until the session ends.
- **A restart resumes the connection, not the conversations** — every contact gets a new agent and `session-wechat-<uuid>`; the previous session JSONL stays on disk and is never re-entered.
- **Only a termination with no exit event leaves the instance lock behind** — `<statePath>.instance-lock` is removed by the ordinary teardown, and by a `process.on('exit')` fallback that deletes the file whenever it still records this pid, so an exit the teardown never reaches releases it too. `SIGKILL`, an abort, and a power loss give no exit event, leave the file in place, and make the next start refuse to mount until it is deleted by hand. File age cannot prove the holder stopped, so the lock is never reclaimed automatically, and a supervised deployment restarts into the same refusal until an operator deletes the file.
- **A state directory that cannot be created or written refuses the mount** — the instance lock is taken before the restore or the scan, so a read-only mount, a full disk, or the wrong ownership fails the plugin tree with the lock path and the errno instead of starting. Only the document degrades to a rescan; exclusivity has no equivalent rebuild, and a second channel on one account fights the first for iLink's single live connection.
- **No proactive re-login ahead of an occasional `-14` session expiry** — the channel only reacts to wire `ret === -14`, by deleting the stored session and ending the poll loop with a rescan prompt. Only the poll loop stops, and what the process does next is not the channel's decision: it keeps running while live conversations hold the event loop open, so a supervisor sees a healthy process with WeChat messages accumulating unanswered, and it exits 0 once nothing does, which a supervisor reads as a clean stop. Either way the restart plus rescan has to come from a person.
- **Replies only inside an inbound context window** — every send echoes an inbound `context_token`; the agent cannot initiate a WeChat message on its own.
- **At-least-once delivery is absorbed, not eliminated** — a `getupdates` that fails client-side (for example on its own timeout) after the server already delivered the batch is retried with the old cursor; the in-process dedupe window drops that redelivery and the stored cursor covers a restart, but a message carrying neither `msg_id` nor `create_time_ms` cannot be keyed and runs a second agent turn, because a duplicate reply is recoverable where a dropped genuine repeat is not.
- **No outbound reply length cap** — the turn's final assistant text is sent as-is; an over-limit reply relies on the server failing it loudly as `ILINK_API`, and that reply is then dropped with a stderr warning.
- **One agent per WeChat contact with no cap** — every new sender creates an agent and session that live until the process exits; nothing bounds how many contacts (and agents) accumulate.
- **The wire protocol comes from public reverse-engineering, not a live-server contract** — a divergent field fails loud as `ILINK_PROTOCOL` rather than degrading silently; the first login against Tencent's real server is the standing verification point, in particular whether `qrcode_img_content` is QR-encodable text as assumed ([evidence](../../../.agents/notes/implemented/feature/2026-08-15-wechat-clawbot-channel.md)).
