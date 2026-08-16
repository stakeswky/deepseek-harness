# @deepseek-ai/dsh-wechat-clawbot

[English](README.md) | 中文

微信 ClawBot 通道插件：通过腾讯 iLink bot HTTP API（`ilinkai.weixin.qq.com`）把一个运行中的 dsh 应用接到一个微信个人号上。挂载后它在 stderr 渲染登录二维码，等待扫码确认，然后长轮询微信入站消息，为每个微信联系人驱动一个 dsh agent（智能体），并把每个轮次最终的 assistant 文本发回对话。

这是核心 `agents` 注册表与 `agentDefaultModel` 选择之上的通道 **Consumer**，不是能力 seam：它不定义服务、不为其他插件注册任何东西、不占有任何 `ctx` 键——与 `@deepseek-ai/dsh-acp` 拓扑相同（[设计](../../../.agents/notes/implemented/feature/2026-08-15-wechat-clawbot-channel.md)）。它转发的所有模型可见内容都是核心会话日志本就记录的普通 `user/message`，因此它不贡献自己的会话事件。

## 扫码登录

1. `GET /ilink/bot/get_bot_qrcode?bot_type=3` 返回轮询键与 `qrcode_img_content`；通道用 `uqr` 把该内容渲染为 stderr 上的 Unicode 二维码块，并打印一行携带原始内容的提示，作为块字符渲染不佳的终端的兜底。
2. 每隔 `statusPollIntervalMs` 轮询一次 `GET /ilink/bot/get_qrcode_status`，直到用户在微信里确认。确认后的扫码返回 `bot_token`（此后作为 `authorization: Bearer …` 发送），并可能通过 `baseurl` 迁移 API 基址。
3. `scanTimeoutMs` 内未确认则登录以 `ILINK_TIMEOUT` 失败；等待期间 Ctrl-C 属正常关停路径，不算失败。

确认过的扫码会活过进程。bot token、采纳后的基址与最新轮询 cursor 以 `0600` 权限原子写入 `statePath`，因此下次启动会恢复该会话、从存下的 cursor 继续轮询，无需第二次扫码。读不出、格式不合或所有者以外也可读的文档会被忽略，只打一行 stderr 警告，代价是一次重扫；存档里的基址与配置的 `baseURL` 不一致时以存档为准并在 stderr 报告，因为它才是当前会话被签发时所针对的基址。之后任何时刻遇到 wire `ret === -14`（`ILINK_SESSION_EXPIRED`）都会删除该文档，并结束轮询循环、在 stderr 提示重启并重扫。

同一时刻只有一个进程拥有该文档。挂载时在恢复或扫码之前取得 `<statePath>.instance-lock`，并在拆卸时最后释放；因此针对同一份状态的第二个实例会挂载失败——错误里点明锁文件路径与记录的 pid——而不是与第一个争抢 iLink 唯一的在线连接。

## 消息流

`POST /ilink/bot/getupdates` 用服务器下发的 cursor 长轮询；服务器约 35 秒挂起后返回空批次属正常返回。通道跳过 bot 自身回显（`message_type === 2`）与去重窗口已记录过的重投消息，并静默丢弃缺少 wire 合法用户 id（`from_user_id`，回退 `ilink_user_id`）、缺少 `context_token`、或没有任何非空 `type === 1` 文本项的消息。每条被接受的消息进入其发送者的 FIFO 回复链：首条消息创建该联系人的 agent（会话 id `session-wechat-<uuid>`），后续消息复用，不同联系人并发进行。回复取该轮次最后一条非空 assistant 文本，经 `POST /ilink/bot/sendmessage` 发送并按协议要求回带入站 `context_token`；无 assistant 文本的轮次不发送任何内容，发送失败只丢弃该条回复（stderr 警告），不丢弃对话。轮询失败按 `retryInitialMs` 到 `retryMaxMs` 指数退避，成功后复位。卸载插件时取消进行中的轮次、排空回复链、再 dispose（资源释放）各 agent。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `baseURL` | `https://ilinkai.weixin.qq.com` | iLink 端点基址；确认扫码后可能被 wire `baseurl` 迁移。 |
| `scanTimeoutMs` | `600000` | 用户扫码并确认的总时间窗。 |
| `statusPollIntervalMs` | `2000` | 两次 `get_qrcode_status` 轮询之间的停顿。 |
| `pollTimeoutMs` | `50000` | 单次 `getupdates` 长轮询的客户端上限；必须超过服务器约 35 秒的挂起。 |
| `requestTimeoutMs` | `15000` | 其余所有请求的上限。 |
| `retryInitialMs` | `2000` | 轮询失败后的首个重试间隔；每连续失败一次翻倍。 |
| `retryMaxMs` | `300000` | 重试间隔封顶。 |
| `statePath` | `<dshHome>/wechat-clawbot/v1/session.json` | 持有 bot token、采纳后基址与轮询 cursor 的持久状态文档。 |
| `dshHome` | `$DSH_HOME`，否则 `~/.dsh` | 省略 `statePath` 时解析出的 harness home。 |
| `dedupeTtlMs` | `300000` | 已投递的入站消息为去重保留多久。 |
| `dedupeMaxEntries` | `1000` | 记住的入站消息条数硬上限；最旧的先淘汰。 |

```yaml
- id: wechat-clawbot
  name: '@deepseek-ai/dsh-wechat-clawbot'
```

## 协议端点

| 端点 | 方法 | 用途 |
|---|---|---|
| `/ilink/bot/get_bot_qrcode?bot_type=3` | GET | 获取登录二维码（轮询键 + 待渲染内容）。 |
| `/ilink/bot/get_qrcode_status?qrcode=…` | GET | 轮询扫码确认；确认后返回 `bot_token`（可选 `baseurl`）。 |
| `/ilink/bot/getupdates` | POST | 携带 `get_updates_buf` cursor 长轮询入站消息。 |
| `/ilink/bot/sendmessage` | POST | 发送一条文本回复并回带入站 `context_token`。 |

每个请求都携带 `AuthorizationType: ilink_bot_token` 与每次重新生成的随机 base64 `X-WECHAT-UIN`；POST 请求体携带 `base_info.channel_version: '1.0.2'`；token 采纳后经 `authorization: Bearer …` 发送。

## 错误

客户端的每个失败都是带一个 `IlinkErrorCode` 标签的 `IlinkError`：

| 代码 | 含义 |
|---|---|
| `ILINK_HTTP` | 传输失败或非 2xx 状态。 |
| `ILINK_PROTOCOL` | 响应体不是该端点承诺的 JSON。 |
| `ILINK_API` | wire `ret` 为非零应用错误。 |
| `ILINK_SESSION_EXPIRED` | wire `ret === -14`：bot token 已失效，需重扫。 |
| `ILINK_ABORTED` | 调用方的 signal 中止了请求。 |
| `ILINK_TIMEOUT` | 客户端自身的截止时间（或扫码时间窗）已到。 |

## 模型体验

### 入站微信文本

#### 模型看到的内容

每条被接受的微信消息成为一条 `source: { kind: 'user' }` 的 `user/message`，其唯一文本块是按换行拼接的非空 `type === 1` 文本项——没有通道包装，也没有微信 id 或 `context_token`。回复方向不添加任何内容：该轮次最终的 assistant 文本在会话之外发往微信，投递确认与发送失败都不进入上下文。

#### Token 影响

取决于数据：每条被接受的微信文本对应一条用户消息，在该联系人的会话历史中保留至通道生命周期结束；通道自身不施加上限也不做压缩（compaction）。被去重窗口识别出的重投在进入会话之前就被丢弃，因此服务端发两次的同一条消息仍只花费一条用户消息。

#### KV Cache 影响

在单个联系人的会话内仅追加：每条新微信消息位于可复用请求前缀之后。不同微信联系人驱动各自独立的 agent（`session-wechat-<uuid>`），其请求相互独立、不共享前缀。

## 已知限制与暂缓事项

- **仅支持文本** —— 非文本 `item_list` 项（图片、语音、视频、文件）被忽略；没有文本项的消息被丢弃且不回复。
- **无输入中提示** —— 联系人在发出消息与收到回复之间看不到任何状态。
- **存下来的会话是磁盘上的明文 bot token** —— `statePath` 以 `0600` 权限把 token、采纳后的基址与轮询 cursor 保存在 harness home 下，重启即恢复并从该 cursor 继续；该文档不加密，因此能读到它就等于能以该微信账号行事，直到会话结束。
- **重启恢复的是连接，不是对话** —— 每个联系人都会拿到新的 agent 与 `session-wechat-<uuid>`；上一次的会话 JSONL 留在磁盘上，永不重新进入。
- **只有不给出 exit 事件的终止才会留下实例锁** —— `<statePath>.instance-lock` 由正常拆卸删除，另有一层 `process.on('exit')` 兜底：只要文件里记的仍是本进程 pid 就把它删掉，因此拆卸没走到的退出同样会释放它。`SIGKILL`、abort 与断电不给出 exit 事件，会让文件留在原地，使下次启动在手动删除之前拒绝挂载。文件年龄无法证明持有者已停止，因此该锁从不自动接管；受监管的部署会一直重启进同一个拒绝，直到运维删除该文件。
- **状态目录无法创建或写入时拒绝挂载** —— 实例锁在恢复或扫码之前取得，因此只读挂载、磁盘写满或属主不对会带着锁路径与 errno 让整棵插件树启动失败，而不是照常启动。只有文档本身降级为一次重扫；独占没有等价的重建手段，而同一账号上的第二个通道会与第一个争抢 iLink 唯一的在线连接。
- **不在偶发的 `-14` 会话到期前主动重连** —— 通道只对 wire `ret === -14` 作出反应：删除存下的会话、结束轮询循环并提示重扫。停下来的只有轮询循环，而进程接下来如何不由通道决定：有活跃对话撑住 event loop 时它继续运行，因此监管方看到的是一个健康进程，而微信消息在无人应答中堆积；没有任何东西撑住时它以 0 退出，监管方看到的则是一次干净的停止。无论哪种，重启与重扫都必须由人来做。
- **只能在入站上下文窗口内回复** —— 每次发送都回带入站 `context_token`；agent 无法主动发起微信消息。
- **at-least-once 投递被吸收，但未被消除** —— `getupdates` 在服务端已投递该批次之后于客户端失败（例如自身超时）时，会用旧 cursor 重试；进程内去重窗口会丢掉这次重投，跨重启则由存下的 cursor 覆盖，但既无 `msg_id` 又无 `create_time_ms` 的消息无法成键，会再跑一轮 agent turn——因为重复回复可以补救，而丢掉一条真实的重复发送不能。
- **出站回复长度无上限** —— turn 的最终 assistant 文本原样发送；超限回复依赖服务端以 `ILINK_API` 响亮失败，该条回复随后被丢弃并带 stderr 警告。
- **每个微信联系人一个 agent、无数量上限** —— 每个新发送者都会创建一个存活至进程退出的 agent 与会话；联系人（及 agent）的累积数量没有任何限制。
- **wire 协议来自公开逆向拆解，而非与真实服务器的约定** —— 字段有出入时以 `ILINK_PROTOCOL` 显式失败而非静默降级；对腾讯真实服务器的首次登录是长期有效的验证点，尤其是 `qrcode_img_content` 是否如假设那样是可编码为二维码的文本（[依据](../../../.agents/notes/implemented/feature/2026-08-15-wechat-clawbot-channel.md)）。
