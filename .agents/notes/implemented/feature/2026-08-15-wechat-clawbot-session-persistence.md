# Agent Note: WeChat ClawBot session persistence, single-instance lock, and inbound dedupe

Status: implemented

English | [中文](2026-08-15-wechat-clawbot-session-persistence.zh.md)

## Problem

The WeChat channel held its scanned bot token and its `get_updates_buf` cursor in memory alone, so every process start rendered a new QR code and every operator restart needed a phone in hand. The [channel note](2026-08-15-wechat-clawbot-channel.md) justified that with a protocol fact that does not hold: it read wire `ret === -14` as a roughly 24-hour bot-session expiry, which made persistence look like a way to defer the same rescan by a few hours. Hermes fronts the same iLink bot API and documents the opposite — "Tokens don't require periodic manual re-scanning under normal conditions", and saved tokens are restored on startup ([Hermes WeChat messaging guide](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/weixin)). The server-side session outlives our process; the rescan was self-inflicted, because the process discarded the key on exit. Two consequences rode along. A second process started against the same account fought the first for iLink's single live connection, and a `getupdates` that failed client-side after the server had already delivered a batch re-polled the old cursor and answered the same WeChat message a second time.

## Decision

The channel owns one durable JSON document, `{ version, botToken, baseURL, cursor }`, at `statePath` — by default `wechat-clawbot/v1/session.json` under the harness home resolved by [`dsh-home-paths`](../../../../packages/util/home-paths/README.md). Its directory is created at `0700` and the document is committed through [`writeFileAtomic`](../../../../packages/util/atomic-write/README.md) at `0600`, because it carries a live credential. A confirmed scan writes it; each cursor advance rewrites it *after* the batch has been dispatched, so a crash inside that window replays the batch instead of skipping it — a duplicate reply is recoverable where a dropped message is not. `version` is compared and never migrated, the stance [`dsh-storage-json`](../../../../packages/storage/storage-json/README.md) takes for its own documents.

A restore installs the stored token through `IlinkClient.adopt()`, the one path that validates a base URL, so the run resumes against the base the live session was issued at. **The stored `baseURL` outranks the configured one** and the difference is reported on stderr together with the document path. A bot token is only honored at the base that issued it, so obeying config here would send authenticated requests to the wrong host; naming the file makes switching endpoints a deliberate delete rather than a silent surprise.

Wire `ret === -14` deletes the whole document. The token and the cursor both belong to the login session the server just rejected, so keeping either would make the next start resume it, skip the scan, and expire again — the rescan loop persistence exists to remove.

## Durable state that is deliberately absent

**The per-peer `context_token`.** Every reply echoes the token carried by the message it answers, and no stored copy is kept. A `context_token` that has lapsed fails with `ret === -2`, and `sendmessage` answers HTTP 200 while delivering nothing: storing the token would convert a visible "the contact wrote again" into an invisible dropped reply.

**`userId` → `sessionId` continuation.** A restart resumes the connection, not the conversations: each contact gets a fresh agent and `session-wechat-<uuid>`, and the previous session JSONL stays on disk unread. Resuming it needs a stable contact-to-session mapping and a policy for a history the contact cannot see, which is separate work.

**The dedupe table.** It lives in the process; the persisted cursor is what covers a restart.

## Inbound dedupe keys

The key is `msg_id` when the wire carries one, otherwise `<peer>:<create_time_ms>:<djb2(text)>`. The window is a TTL map with an insertion-order cap, both `Config` fields (`dedupeTtlMs`, `dedupeMaxEntries`).

`context_token` never enters the key. A redelivery of one message can carry a different `context_token`, so mixing it in makes every redelivery look new and the table stops suppressing anything — the failure QwenPaw #4546 recorded.

`msg_id` and `create_time_ms` are optional in the wire type: the field list comes from public reverse-engineering and no inbound message has been observed against Tencent's live server. **A message carrying neither is left unkeyed and is always delivered.** Without a server-assigned id or timestamp, an identical repeat typed by the same contact is indistinguishable from a redelivery; suppressing it would silently swallow a real message, while delivering it twice costs a duplicate reply a human can ignore. The tradeoff runs the same direction as the persist-after-dispatch ordering above.

## The single-instance lock

Mounting takes `<statePath>.instance-lock`, created `wx` at `0600` holding the pid, before the restore or the scan, and releases it as the last teardown step so the drain still runs inside exclusivity. The suffix is not `.lock`: `withFileLock` owns that name for atomic-write's own writer lock beside the same file.

A stale lock is never reclaimed by age. That inherits the stance atomic-write states for its writer lock — file age cannot prove that its owner stopped, so orphan recovery is an operator action. The refusal names the lock path and the recorded pid, which makes that action one `rm`.

`release()` re-reads the file and removes it only while it still records this process's pid. An operator who cleared a stale lock may have let another instance take it, and an unconditional delete would unlock a live holder.

Teardown is not the only way off. A `process.on('exit')` listener repeats that same ownership check with synchronous `node:fs` calls, because an exit listener can await nothing, and it covers every exit no teardown reaches — including the process ending by itself once the poll loop returns. `release()` removes the listener before its own removal, so a remount over one context does not stack one listener per mount.

The store takes no writer lock of its own. The instance lock already excludes a second writer and the rename commit is atomic, so `withFileLock` would only leave an orphan `.lock` that no restart can reclaim.

## A damaged document costs a rescan, not a refusal

Unparseable JSON, a foreign `version`, a missing or ill-typed field, a mode readable beyond the owner, and a read that fails for any reason other than absence all produce one stderr warning and an ordinary QR login. This is the opposite verdict from [`dsh-credentials-local`](../../../../packages/credentials/credentials-local/README.md), which fails loud on the same conditions, and the difference is what the document is: hand-authored user configuration, where silence would hide the user's own mistake, versus a cache the channel rebuilds with one scan. The owner-only check itself is borrowed from that package because a bot token is a credential; only the verdict differs, and the next save restores `0600` on a new inode.

A store that cannot be written *once the lock is held* never stops the channel either: the run continues on the live session and warns once per operation, because the two failures carry opposite guidance. A failed save costs the next start a fresh scan; a failed clear leaves the rejected session on disk, so the warning names the document and says the next start resumes it until that file is deleted. Taking the lock is the exception to all of this: a state directory that cannot be created or written fails the mount, because exclusivity has no rebuild the way the document does, and a second channel on one account fights the first for iLink's single live connection.

## Testing

[`packages/test-support/ilink-mock`](../../../../packages/test-support/ilink-mock/README.md) carries `msg_id` / `create_time_ms` through on injected messages and takes an `expireUpdatesAfter` script field that answers `{ ret: -14 }` from the Nth poll onward. The loader-composition test seeds a state document and asserts zero `get_bot_qrcode` requests for the whole boot. The keyless snapshot lane holds four scenarios; the QR block is normalized out of every stderr golden, so the transcripts differ only in the channel's own lines. `scan-and-reply` carries the scan prompt, `resume-without-scan` carries the resume line instead, `redelivered-once` repeats one `msg_id` in a second poll and pins one outbound reply and one `user/message`, and `expired-clears-state` answers the second poll with `ret === -14` over a seeded document and pins that the document is gone afterwards. Package tests pin the file round trip, the `0600` and `0700` modes, the parse rejections, lock contention and ownership-checked release, and the dedupe key and eviction rules. The exit fallback is pinned by a child process that takes the lock and returns, so what has to remove the file is Node's own exit rather than a listener the test calls, and by a mount loop past ten iterations, which is where a listener that outlived its lock would start warning.

## Alternatives considered

**Keeping the token in memory and rescanning per start.** The position the channel note reached from the mistaken 24-hour expiry. Against an expiry that is occasional rather than daily the argument inverts: persistence removes nearly every rescan instead of deferring one.

**Storing the per-peer `context_token`, as Hermes does.** Rejected: a lapsed token makes `sendmessage` return HTTP 200 and drop the reply, so the stored copy buys a silent failure mode in exchange for nothing the inbound message does not already provide.

**A `persistState: false` switch.** Rejected: pointing `statePath` at a temporary directory already isolates a test or a throwaway run, so the switch would add a config field with no case of its own.

**Reclaiming a stale instance lock by file age, or by probing whether the recorded pid is alive.** Rejected: age proves nothing about the holder, and a pid can be reused by an unrelated process, so both heuristics can unlock a live channel. The repository already refuses this in `withFileLock`, and a channel that silently steals a live iLink connection is worse than one that refuses to start.

**Failing loud on a damaged or group-readable document, matching credentials.** Rejected: it turns a rebuildable cache into a startup blocker for a condition one scan fixes, and it would strand an operator whose umask loosened the file.

**Keying dedupe on `context_token`, or on the full message body without a timestamp.** Rejected: the first defeats the table because redeliveries vary that field, and the second cannot distinguish a redelivery from a contact repeating themselves, so it drops real messages.

**Persisting the dedupe table alongside the session.** Rejected: the cursor is the durable defense across a restart, and a persisted table would add a second write on every inbound message to cover a case the cursor already covers.

## Consequences

An operator scans once and can restart, redeploy, or crash without touching a phone; the demo in [`examples/wechat-agent`](../../../../examples/wechat-agent/README.md) resumes with no QR code at all. What it costs is the ledger in the [channel README](../../../../packages/wechat/clawbot/README.md#known-limitations-and-deferred-work): a plaintext bot token sits in a `0600` file, so read access to the harness home is access to the WeChat account until the session ends; conversations still do not resume; a termination that gives no exit event at all — `SIGKILL`, an abort, a power loss — leaves `<statePath>.instance-lock` for an operator to delete; and an inbound message carrying neither `msg_id` nor `create_time_ms` is still answered twice on a redelivery. A `-14` stops the poll loop and nothing else: the process keeps running while live conversations hold the event loop open, and exits 0 once nothing does, so a supervised deployment sees either a healthy process with WeChat messages going unanswered or a clean stop, and a person has to restart and rescan in both cases.

Running the real bin found what reading the code did not. A `-14` on the first poll, with no conversation ever created and no signal ever sent, ended the process by itself after about a second — and left the lock file behind holding a pid that no longer existed, so the restart its own expiry message asks for was refused by the lock it had just abandoned. Static review had reached this path and cleared it, on the premise that the process is still alive and therefore holding its lock correctly. That premise holds only while a live session keeps the event loop open, which is the one shape the package tests and the keyless snapshots both exercise, so no amount of reading either would have contradicted it.

Two facts remain unverified against Tencent's live server and are the standing verification point: how often `ret === -14` actually fires, and whether real inbound messages carry `msg_id` or `create_time_ms` at all. The first decides whether proactive re-login is ever worth building; the second decides whether the fallback key is the common path or the rare one.

## Deferred

Behavior left as it is. A `-14` could end the run deliberately instead of leaving the process to drain — deactivating the entry, or requesting `ctx.appExit` the way [`dsh-bundle-headless`](../../../../packages/bundle/headless/README.md) ends a finished task — which would put a non-zero restart in a supervisor's hands. The exit fallback was taken instead because it removes the failure an operator actually hits, a restart the dead process refuses, without giving one channel plugin the authority to end the whole tree; today the `-14` still only stops the poll loop, and the [README](../../../../packages/wechat/clawbot/README.md#known-limitations-and-deferred-work) carries that cost. A non-array `item_list` throws inside the text extraction, the poll's own catch swallows it, and the rest of that batch is lost behind a cursor that has already advanced. An ill-typed `cursor` degrades to `''` in silence where the other two fields report a reason, which restarts the long poll from the beginning of the server's buffer. `expire()` stops at the first entry still inside the window, which holds only while `Map` insertion order tracks wall-clock order; after a clock step the entries behind it wait for the capacity cap. An empty `statePath` or `dshHome` resolves to the working directory instead of failing at the schema.

Diagnostics. The poll-failure warning does not name the state document, so an operator watching a channel wedged on a stored cursor is not told which file to inspect. Clearing that cursor automatically after N consecutive failures stays rejected: no live server has been observed rejecting a stale cursor, and clearing one replays a wide window into an empty dedupe table.

With no behavior attached: the `authenticated`/`session` double getter and the unreachable `persist()` return it forces, the cursor default written in two places, the untagged `StateParse` union beside the tagged `StateLoad`, `expireUpdatesAfter`'s name against its documented semantics, `dispose()`'s JSDoc claiming a settlement its caller owns, and a minimum poll interval that would decouple the atomic write from the poll rate.
