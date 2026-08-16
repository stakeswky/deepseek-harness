# wechat-agent

[English](README.md) | 中文

微信个人号 Bot：在微信里扫描终端二维码，即可与由 DeepSeek 驱动的 agent（智能体）对话。本目录拥有可运行的 `cordis.yml` 组合及其回放覆盖层；应用与 bin 位于 [`packages/examples/wechat-demo`](../../packages/examples/wechat-demo/README.md)，通道语义见 [`packages/wechat/clawbot`](../../packages/wechat/clawbot/README.md)。

## 运行

```sh
# repo root .env (gitignored) or exported env:
#   DEEPSEEK_API_KEY=sk-…
pnpm run demo:wechat
```

1. bin 在 stderr 打印二维码（stdout 保持为空）。在持有你想变成 bot 的微信个人号的手机上打开微信，用「扫一扫」扫码并确认登录。
2. 出现 `wechat-clawbot: WeChat linked` 行后，用另一个微信号给该账号发一条文本消息；agent 的回复会出现在同一个聊天里。每个联系人拥有独立的 agent 与会话，以 JSONL 形式持久化在 `./.sessions` 下。
3. Ctrl-C 干净退出：通道停止轮询、进行中的轮次取消、会话冲刷完毕、实例锁释放之后，进程才结束。

启动到二维码提示不需要任何 key，但回复需要真实的 `DEEPSEEK_API_KEY`。已连接的会话保存在 harness home 下，因此停掉演示再启动会恢复同一个微信账号、完全不出二维码；只有偶发的服务端过期（wire `ret === -14`）才会让扫码重新出现在 stderr 上。存下来的会话由一个进程独占：针对同一个 harness home 的第二次 `pnpm run demo:wechat` 会拒绝启动，并点明锁文件与正在运行的 pid（[通道限制](../../packages/wechat/clawbot/README.md#known-limitations-and-deferred-work)）。

### 使用微信自有的模型网关

微信为自有的 OpenAI 兼容网关签发 bot token，该网关同样提供 `Deepseek-v4-flash` 系列模型。[`weixin-endpoint.cordis.yml`](weixin-endpoint.cordis.yml) 把模型侧指向那里，因此扫码实机运行只需这一个 token，不需要 DeepSeek key：

```sh
# repo root .env (gitignored) or exported env:
#   DEEPSEEK_API_KEY=<the token WeChat issued>
pnpm run demo:wechat:weixin
```

该覆盖层禁用了 thinking：这个网关把推理轨迹混在 `content` 里流式返回，且 `reasoning_content` 恒为 null；若保持启用，微信读者收到的回复就是裸的思维链。

## 测试

keyless 快照与冒烟测试通道用同一棵树对脚本化 iLink mock 与 mock LLM 服务器回放：`DSH_ILINK_BASE_URL` 重定向通道，[`cordis.snapshot.yml`](cordis.snapshot.yml) 把 DeepSeek 适配器指向 mock，回放因此不需要 key 也不需要网络。真实模型 e2e 在缺少 `DEEPSEEK_API_KEY` 时自跳过。用 `pnpm run test:snapshot -t wechat` 运行已交付场景。
