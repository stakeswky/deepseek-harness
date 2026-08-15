# @deepseek-ai/dsh-wechat-demo

English | [中文](README.zh.md)

WeChat ClawBot demo app: the default agent spine, the default-model selection, JSONL session persistence, semantic checkpointing, and the `@deepseek-ai/dsh-wechat-clawbot` channel behind one terminal QR-login bin. Run it through the shipped example with `pnpm run demo:wechat` ([examples/wechat-agent](../../../examples/wechat-agent/README.md)).

## Composition

One ordered effect mounts five layers and unloads them in reverse, so checkpoint and persistence listeners stay attached until the channel's agents have flushed their closing events:

1. The [`dsh-agent-spine-demo`](../agent-spine-demo/README.md) bundle with `workspaceContext: false` and `toolBash: false` — a pure-conversation composition: no workspace backs a WeChat chat, so prompts stay hermetic, and no shell executor is composed, so the spine's bash tool stays unmounted rather than pending forever on `ctx.shell`.
2. The `dsh-agent-default-model` entry seeded from `provider`/`model`; the channel reads it for every per-contact agent it creates.
3. JSONL session persistence under `persistenceRoot`.
4. The semantic checkpoint policy.
5. The [`dsh-wechat-clawbot`](../../wechat/clawbot/README.md) channel, with `wechat` forwarded verbatim.

Deliberately absent: a session-query engine (this app mounts no consumer of one, unlike `acp-demo`), and any stdout logger or `hmr` — stdout stays empty while the QR code and channel diagnostics ride stderr.

## The bin

`dsh-wechat-demo [--config path]` boots the settled Loader tree through `dsh-app-boot` (default `./cordis.yml`). `DSH_SNAPSHOT=replay` skips `.env` and selects the sibling `cordis.snapshot.yml`, so a stray real key cannot trigger a model call; in snapshot modes, stdin EOF disposes the tree. SIGINT/SIGTERM dispose the tree — the channel stops polling, live turns cancel, sessions flush — then exit 0; a repeat signal force-kills a stuck teardown.

## Config

| Key | Default | Meaning |
|---|---|---|
| `provider` | (required) | Provider route for the agents the channel creates per WeChat contact. |
| `model` | (required) | Model name for channel-created agents; must have a registered adapter. |
| `persona` | (unset) | Deployment persona forwarded to the system-prompt plugin. |
| `persistenceRoot` | `./.sessions` | JSONL session directory. |
| `wechat` | (schema defaults) | Channel config forwarded verbatim to [`dsh-wechat-clawbot`](../../wechat/clawbot/README.md). |

## Model Experience

Indirectly, through the composed `dsh-agent-spine-demo` spine and `dsh-wechat-clawbot` channel, which own every model-facing registration this app mounts.

#### KV Cache effect

None of its own; the composed plugins own all request-prefix behavior.

## Known Limitations and Deferred Work

- **Pure conversation only** — no bash, filesystem, or web tools are composed, so replies come from the model alone; a tool-using WeChat agent needs a new composition, not a config flag.
- **No session-query surface** — persisted JSONL logs are inspectable only as files; wiring a query engine means adding the layer `acp-demo` carries.
