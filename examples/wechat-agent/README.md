# wechat-agent

English | [中文](README.zh.md)

A WeChat personal-account bot: scan a terminal QR code in WeChat and chat with a DeepSeek-powered agent. This directory owns the runnable `cordis.yml` composition and its replay overlay; the app and bin live in [`packages/examples/wechat-demo`](../../packages/examples/wechat-demo/README.md), the channel semantics in [`packages/wechat/clawbot`](../../packages/wechat/clawbot/README.md).

## Run it

```sh
# repo root .env (gitignored) or exported env:
#   DEEPSEEK_API_KEY=sk-…
pnpm run demo:wechat
```

1. The bin prints a QR code on stderr (stdout stays empty). Open WeChat on the phone that owns the personal account you want to turn into the bot, use Scan, and confirm the login.
2. After the `wechat-clawbot: WeChat linked` line, have another WeChat account send that account a text message; the agent's reply arrives in the same chat. Each contact gets an independent agent and session, persisted as JSONL under `./.sessions`.
3. Ctrl-C exits cleanly: the channel stops polling, live turns cancel, sessions flush, and the instance lock is released before the process ends.

The boot reaches the QR prompt without any key, but replies need a real `DEEPSEEK_API_KEY`. The linked session is stored under the harness home, so stopping the demo and starting it again resumes the same WeChat account with no QR code at all; only an occasional server-side expiry (wire `ret === -14`) puts the scan back on stderr. One process owns that stored session: a second `pnpm run demo:wechat` over the same harness home refuses to start and names the lock file and the running pid ([channel limitations](../../packages/wechat/clawbot/README.md#known-limitations-and-deferred-work)).

### On WeChat's own model gateway

WeChat issues bot tokens for an OpenAI-compatible gateway of its own, which answers the same `Deepseek-v4-flash` family. [`weixin-endpoint.cordis.yml`](weixin-endpoint.cordis.yml) routes the model side there, so a phone-scanned run needs that token alone and no DeepSeek key:

```sh
# repo root .env (gitignored) or exported env:
#   DEEPSEEK_API_KEY=<the token WeChat issued>
pnpm run demo:wechat:weixin
```

The overlay disables thinking because this gateway streams the reasoning trace inside `content` and always reports `reasoning_content: null`; left enabled, a WeChat reader receives the raw chain of thought as the reply.

## Tests

The keyless snapshot and smoke lane replays this same tree against a scripted iLink mock and the mock LLM server: `DSH_ILINK_BASE_URL` redirects the channel, and [`cordis.snapshot.yml`](cordis.snapshot.yml) points the DeepSeek adapter at the mock so replay needs no key or network. The real-model e2e self-skips without `DEEPSEEK_API_KEY`. Run the shipped scenario with `pnpm run test:snapshot -t wechat`.
