# Agent Note：基于腾讯 iLink bot API 的微信 ClawBot 通道

状态：implemented

[English](2026-08-15-wechat-clawbot-channel.md) | 中文

## 问题

dsh 的每个入口（CLI、ACP、SDK、Web GUI）都假定操作者坐在终端前或是自动化客户端；没有任何东西让普通人从消费级通讯软件里与 agent（智能体）对话。腾讯的 iLink ClawBot API 以纯 HTTP 暴露微信个人号 Bot——扫码登录加长轮询——因此不需要原生协议工作就能做一个最小通道。本仓库拿不到官方规范或测试服务器：wire 行为只能通过公开的逆向客户端（x1ah/wechat-ilink-demo、hao-ji-xing/openclaw-weixin、SailRuo/SiverKing）获知；构建环境中也没有 `DEEPSEEK_API_KEY`，因此同样无法对真实模型录制任何东西。

## 决策

[`packages/wechat/clawbot`](../../../../packages/wechat/clawbot/README.md) 是一个通道插件——`agents` 与 `agentDefaultModel` 的 Consumer——而不是能力 seam。先例是 `dsh-acp`：通道把外部客户端群体适配到既有 agent 注册表上，不定义服务、不占有 `ctx` 键；seam 的三种角色只有在需要独立演化时才有正当性，而微信机制只有一个。包内 client/login/hub/runtime 的模块拆分让将来若出现第二个消息通道时抽取 Service Definition 的成本很低。通道不追加任何自己的会话事件：它转发的所有模型可见内容都是核心日志本就记录的普通 `user/message`，因此「模型可见 ⟺ 已记录」无需格式变更即成立。

## 实现所依赖的 iLink 协议要点

跨三个公开客户端交叉印证，未与腾讯真实服务器验证（字段有出入时以 `ILINK_PROTOCOL` 显式失败）：四个端点（`get_bot_qrcode?bot_type=3`、`get_qrcode_status`、`getupdates`、`sendmessage`）；每次调用携带 `AuthorizationType: ilink_bot_token` 与每请求重新生成的随机 base64 `X-WECHAT-UIN`，POST 携带 `base_info.channel_version: '1.0.2'`；确认扫码返回 `bot_token`（此后为 `authorization: Bearer …`），并可能经 `baseurl` 迁移基址；`getupdates` 挂起约 35 秒并推进 `get_updates_buf` cursor，`message_type === 2` 标记 bot 自身回显；每次回复必须回带入站 `context_token` 才能留在对话窗口内；wire `ret === -14` 表示偶发的 bot 会话到期，通道将其映射为 `ILINK_SESSION_EXPIRED`，以终端重扫提示应答而非自动重登。

`qrcode_img_content` 被当作可编码为二维码的文本（由 `uqr` 在终端渲染的 URL）处理，尽管仅凭字段名它也可能是图片字节：x1ah 的协议笔记称其为供终端显示的可识别二维码 URL，SiverKing 也在终端渲染它。对真实服务器的首次登录是长期有效的验证点；假设错误会在终端渲染处可见地失败，且提示行始终携带原始内容兜底。

## 微信 id 不做 brand

`from_user_id` / `ilink_user_id` / `context_token` 保持裸 string，不做 `Branded`：它们在 wire 边界做了运行时窄化、只在本包内流转、不出现在任何其他包的接口里，因此在抽出通道 seam 之前 branding 毫无收益——到那时它们成为跨边界 id，仓库规则自然适用。

## keyless 双 mock 快照

在没有 key 的情况下，交付的 `scan-and-reply` 场景对两个本地 mock 回放真实 Loader 树——示例 `cordis.yml`、应用 bin、两条信号路径、二维码渲染与 `sendmessage` 回带：通道侧用 [`packages/test-support/ilink-mock`](../../../../packages/test-support/ilink-mock/README.md)，适配器侧用 `llm-mock-server`。record 模式对该场景没有意义（两端都是 mock；预期输出回写仅走 `DSH_SNAPSHOT=refresh`），因此不存在真实协议 fixture（测试前置数据）：双 mock 证明的是组合与通道机制，不是线上 wire 兼容性。真实 API 录制与首次真机扫码仍是未完成的验证；另有一个计时器细节——vitest 的 fake timers 驱动不了 `node:timers/promises`，登录与退避停顿改用全局 `setTimeout` 的 sleep helper，测试因此能确定性地使用 fake timers。

## 考虑过的替代方案

**wechat 能力 seam（Service Definition + 提供方 + Consumer 三包）。** 否决：只有一个机制、角色无独立演化；acp 先例表明通道作为单插件运转良好，包内模块拆分保留了抽取路径。

**现在就给微信 id 做 brand。** 否决：brand 规则针对跨包边界的不透明 id；这些 id 从不离开本包，brand 只会装饰 wire 窄化代码。

**跨重启持久化 bot token 与轮询 cursor。** 本里程碑基于当时认定的过期时间否决：当时读到的是 token 约一天即服务端过期、且刷新语义未验证，因此持久化看起来只是推迟同一次重扫；与主动重登一起暂缓。那个过期判断是错的——已被[会话持久化](2026-08-15-wechat-clawbot-session-persistence.md)取代。

**为快照通道录制真实 API fixture。** 构建环境不可能（无 key、无腾讯测试服务器），也刻意不去模拟：keyless 通道保持确定性，缺口点名而不粉饰。

## 结果

一个微信个人号可以充当 dsh agent 的门面：扫码、聊天、每个联系人一个 agent、回复落在同一对话窗口。代价清单在 README 的限制表——仅文本、不能主动发送、重启不续接对话、偶发到期会结束轮询直到重扫——外加逆向字段与真实服务器出入的长期风险，它以响亮的 `ILINK_PROTOCOL`/`ILINK_API` 失败而非静默错行为浮现。组合层演示（[`wechat-demo`](../../../../packages/examples/wechat-demo/README.md)）钉住纯对话立场（`workspaceContext: false`、`toolBash: false`、无会话查询引擎），因此把通道养成会用工具的 bot 是组合变更，不是通道变更。
