# Agent Note: WeChat ClawBot session persistence, single-instance lock, and inbound dedupe

Status: implemented

[English](2026-08-15-wechat-clawbot-session-persistence.md) | 中文

## 问题

微信通道把扫码得到的 bot token 与 `get_updates_buf` cursor 只放在内存里，因此每次进程启动都渲染一张新二维码，运维每重启一次就得手边有台手机。[通道 Agent Note](2026-08-15-wechat-clawbot-channel.md) 给这条决定的依据是一个并不成立的协议事实：它把 wire `ret === -14` 读成约 24 小时的 bot 会话到期，于是持久化看上去只是把同一次重扫推迟几个小时。Hermes 面向的是同一套 iLink bot API，其文档给出的是相反的结论——"Tokens don't require periodic manual re-scanning under normal conditions"，且已保存的 token 会在启动时恢复（[Hermes 微信消息指南](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/weixin)）。服务端会话活得比我们的进程久；重扫是自找的，因为进程退出时把钥匙丢了。还有两件事随之而来：针对同一账号启动的第二个进程会与第一个争抢 iLink 唯一的在线连接；而 `getupdates` 在服务端已投递该批次之后于客户端失败时，会用旧 cursor 重新轮询，同一条微信消息被回复第二次。

## 决策

通道拥有一份持久 JSON 文档 `{ version, botToken, baseURL, cursor }`，位于 `statePath`——默认是由 [`dsh-home-paths`](../../../../packages/util/home-paths/README.md) 解析出的 harness home 下的 `wechat-clawbot/v1/session.json`。它的目录以 `0700` 创建，文档经 [`writeFileAtomic`](../../../../packages/util/atomic-write/README.md) 以 `0600` 提交，因为它携带一份在用凭据。确认扫码时写入一次；此后每次 cursor 前进都在批次**分发之后**重写，于是落在这个窗口里的崩溃会重放该批次而不是跳过它——重复回复可以补救，丢掉消息不能。`version` 只做比对、从不迁移，这正是 [`dsh-storage-json`](../../../../packages/storage/storage-json/README.md) 对自己文档采取的立场。

恢复时经 `IlinkClient.adopt()` 装入存下的 token，那是唯一会校验基址的路径，于是本次运行针对的是该会话被签发时的基址。**存档里的 `baseURL` 压过配置里的那个**，差异连同文档路径一并在 stderr 报告。bot token 只在签发它的基址上被认可，因此这里听配置的会把带认证的请求发往错误主机；点明文件名则让切换端点成为一次有意的删除，而不是一次静默的意外。

wire `ret === -14` 会删除整份文档。token 与 cursor 都属于服务端刚刚拒绝的那次登录会话，留下任何一个都会让下次启动恢复它、跳过扫码、再次过期——那正是持久化要消除的重扫循环。

## 刻意不落盘的状态

**每个联系人的 `context_token`。** 每次回复都回带它所应答的那条消息携带的 token，不保留任何副本。已失效的 `context_token` 以 `ret === -2` 失败，而 `sendmessage` 会返回 HTTP 200 却什么也不投递：存下它等于把「联系人又写了一条」这种可见状态换成一次不可见的回复丢失。

**`userId` → `sessionId` 续接。** 重启恢复的是连接，不是对话：每个联系人拿到全新的 agent（智能体）与 `session-wechat-<uuid>`，上一次的会话 JSONL 留在磁盘上不再读取。要续接它需要一份稳定的联系人到会话映射，以及对联系人看不见的那段历史的处置策略，属于另一件事。

**去重表。** 它活在进程里；跨重启由持久化的 cursor 覆盖。

## 入站去重键

wire 带 `msg_id` 时键就是它，否则是 `<peer>:<create_time_ms>:<djb2(text)>`。窗口是一张带 TTL 与插入序容量上限的表，二者都是 `Config` 字段（`dedupeTtlMs`、`dedupeMaxEntries`）。

`context_token` 绝不进入键。同一条消息的重投可能带着不同的 `context_token`，把它混进去会让每次重投都像新消息，整张表不再抑制任何东西——这正是 QwenPaw #4546 记录下的故障。

`msg_id` 与 `create_time_ms` 在 wire 类型里是可选的：字段清单来自公开逆向拆解，我们从未在腾讯真实服务器上观测过入站消息。**两者都没有的消息不成键，一律投递。** 没有服务端 id 也没有时间戳时，同一联系人手打出来的重复内容与一次重投无法区分；抑制它会静默吞掉一条真实消息，而投递两次的代价只是一条人可以无视的重复回复。这个取舍与上面「先分发后落盘」的次序同向。

## 单实例锁

挂载在恢复或扫码之前取得 `<statePath>.instance-lock`——以 `wx` 方式、`0600` 权限创建，内容是 pid——并在拆卸的最后一步释放，于是排空过程仍在独占期内。后缀不用 `.lock`：`withFileLock` 在同一个文件旁边用那个名字放 atomic-write 自己的写锁。

陈旧的锁从不按年龄接管。这继承的是 atomic-write 为其写锁写明的立场：文件年龄无法证明持有者已停止，因此孤儿恢复是运维动作。拒绝时点明锁文件路径与记录下的 pid，让那个动作只是一条 `rm`。

`release()` 会重新读取该文件，只在它仍记录着本进程 pid 时删除。清掉过陈旧锁的运维人员可能已经让另一个实例接手，无条件删除会解开一个活着的持有者。

拆卸不是唯一的释放路径。一个 `process.on('exit')` 监听器用同步 `node:fs` 调用重复同一套归属校验——exit 监听器无法 await 任何东西——它覆盖了拆卸走不到的每一次退出，包括轮询循环返回之后进程自行结束的那种。`release()` 在自己删除之前先摘掉这个监听器，于是在同一个 context 上重新挂载不会每挂一次就多堆一个监听器。

存储自身不再取写锁。实例锁已经排除了第二个写者，且重命名提交是原子的，`withFileLock` 只会多留一个没有任何重启能回收的孤儿 `.lock`。

## 损坏的文档代价是一次重扫，而不是拒绝启动

解析不了的 JSON、陌生的 `version`、缺失或类型不符的字段、所有者以外也可读的权限位，以及除「不存在」之外任何原因导致的读取失败，全都只产生一行 stderr 警告并走普通扫码登录。这与 [`dsh-credentials-local`](../../../../packages/credentials/credentials-local/README.md) 在同样条件下显式失败的裁决相反，差别在于文档是什么：那是用户手写的配置，沉默会掩盖用户自己的错误；这是通道一次扫码就能重建的缓存。所有者独占的权限检查本身借自那个包，因为 bot token 属于凭据；只有裁决不同，而下一次保存会在新 inode 上恢复 `0600`。

*锁到手之后*写不进去的存储同样不会停掉通道：本次运行继续使用在线会话，并按操作各警告一次——因为这两种失败给出的指引正好相反。保存失败的代价是下次启动要重新扫码；清除失败会把被服务端拒绝的会话留在盘上，因此那行警告点名该文档，并说明在删除该文件之前下次启动都会继续恢复它。取锁是这一切的例外：无法创建或写入的状态目录会让挂载失败，因为独占没有文档那样的重建手段，而同一账号上的第二个通道会与第一个争抢 iLink 唯一的在线连接。

## 测试

[`packages/test-support/ilink-mock`](../../../../packages/test-support/ilink-mock/README.md) 会把注入消息上的 `msg_id` / `create_time_ms` 原样透传，并接受一个 `expireUpdatesAfter` 脚本字段，让第 N 次及其之后的轮询一律答 `{ ret: -14 }`。loader 组合测试预置一份状态文档，断言整个 boot 期间 `get_bot_qrcode` 请求为零。keyless 快照通道有四个场景；二维码块在每一份 stderr 预期输出里都被规范化掉，因此各份记录只在通道自己的输出行上有区别。`scan-and-reply` 带扫码提示行，`resume-without-scan` 换成恢复行，`redelivered-once` 在第二轮轮询里重复同一个 `msg_id`，钉住只有一条出站回复与一条 `user/message`，`expired-clears-state` 在预置文档之上让第二次轮询答 `ret === -14`，钉住运行结束后该文档已不存在。包内单测钉住文件往返、`0600` 与 `0700` 权限位、各条解析拒绝、锁争用与按归属校验的释放，以及去重键与淘汰规则。exit 兜底由两条用例钉住：一个子进程取锁后直接返回，因此必须删掉文件的是 Node 自己的退出而不是测试直接调用的监听器；以及一个超过十轮的挂载循环，那正是一个活过自己那把锁的监听器开始告警的位置。

## 考虑过的替代方案

**把 token 留在内存里、每次启动重扫。** 这是通道 Agent Note 从「24 小时到期」这个误判出发得到的立场。面对偶发而非每日的到期，论证正好反过来：持久化消除的是几乎每一次重扫，而不是推迟一次。

**像 Hermes 那样存下每个联系人的 `context_token`。** 否决：失效的 token 会让 `sendmessage` 返回 HTTP 200 并丢掉回复，因此存下这份副本买到的是一种静默失败模式，换来的东西入站消息本就已经提供。

**加一个 `persistState: false` 开关。** 否决：把 `statePath` 指向临时目录已经能隔离测试或一次性运行，这个开关会多出一个没有自身用例的配置字段。

**按文件年龄接管陈旧实例锁，或探测记录的 pid 是否存活。** 否决：年龄证明不了持有者的状态，pid 又可能被无关进程复用，两种启发式都可能解开一个活着的通道。仓库在 `withFileLock` 里已经拒绝过这条路，而一个静默抢走在线 iLink 连接的通道，比一个拒绝启动的通道更糟。

**对损坏或组内可读的文档显式失败，与 credentials 一致。** 否决：那会把一份可重建的缓存变成启动阻塞，而这个条件一次扫码即可修复，还会把 umask 放松了文件权限的运维人员困在门外。

**用 `context_token` 做去重键，或者用不带时间戳的完整消息体做键。** 否决：前者会让整张表失效，因为重投恰恰会改变该字段；后者分不清重投与联系人自己重复发送，会丢掉真实消息。

**把去重表与会话一起落盘。** 否决：跨重启的防线是 cursor，而落盘的去重表会为每条入站消息多加一次写，去覆盖 cursor 已经覆盖的情形。

## 结果

运维扫一次码，之后重启、重新部署或崩溃都不必再碰手机；[`examples/wechat-agent`](../../../../examples/wechat-agent/README.md) 里的演示恢复时完全不出二维码。代价是[通道 README](../../../../packages/wechat/clawbot/README.md#known-limitations-and-deferred-work)里的那份清单：一份明文 bot token 躺在 `0600` 文件里，因此能读到 harness home 就等于能以该微信账号行事，直到会话结束；对话仍然不续接；完全不给出 exit 事件的终止——`SIGKILL`、abort、断电——会留下 `<statePath>.instance-lock` 等运维删除；既无 `msg_id` 又无 `create_time_ms` 的入站消息在重投时仍会被回复两次。`-14` 只停掉轮询循环，别的什么都不变：有活跃对话撑住 event loop 时进程继续运行，没有任何东西撑住时它以 0 退出，因此受监管的部署看到的要么是一个健康进程而微信消息无人应答，要么是一次干净的停止；两种情况都得由人重启并重扫。

跑真实二进制找出了读代码没找出的问题。第一次轮询就答 `-14`、全程不创建任何对话、也从不发任何信号时，进程在约一秒后自行结束——并留下了那个锁文件，里面记的 pid 已经不存在，于是它自己的过期提示要求的那次重启，被它刚刚丢下的锁拒绝了。静态复核走到过这条路径并放行了它，理由是进程还活着、因而持锁是正确行为。这个前提只在有活跃会话撑住 event loop 时成立，而那恰恰是包内单测与 keyless 快照唯一走到的形态，因此无论怎么读它们都不会推翻这个前提。

有两个事实尚未对腾讯真实服务器验证，是长期有效的验证点：`ret === -14` 实际多久触发一次，以及真实入站消息到底带不带 `msg_id` 或 `create_time_ms`。前者决定主动重登是否值得做，后者决定回退键是常见路径还是罕见路径。

## 暂缓事项

维持现状的行为。`-14` 本可以主动结束这次运行，而不是把进程留给自然排空——让 entry 失活，或者像 [`dsh-bundle-headless`](../../../../packages/bundle/headless/README.md) 结束一个已完成任务那样请求 `ctx.appExit`——那会把一次非零重启交到监管方手里。这次改用 exit 兜底，是因为它消除了运维真正会撞上的那个故障（一次被死进程拒绝的重启），而不必把结束整棵树的权力交给一个通道插件；目前 `-14` 仍然只停掉轮询循环，代价记在 [README](../../../../packages/wechat/clawbot/README.md#known-limitations-and-deferred-work) 里。非数组的 `item_list` 会在取文本时抛错，被轮询自身的 catch 吞掉，该批次剩下的消息随着已经前进的 cursor 一起丢失。类型不符的 `cursor` 会静默降级为 `''`，而另外两个字段在同样情况下会给出理由；后果是长轮询从服务端缓冲区的开头重来。`expire()` 在第一条仍处于窗口内的条目上停下，这只在 `Map` 插入序与墙钟序一致时成立；时钟跳变之后，它后面的条目要等容量上限才被清掉。空的 `statePath` 或 `dshHome` 会解析成工作目录，而不是在 schema 处失败。

诊断。轮询失败的警告不点名状态文档，因此运维看到一个卡在存下的 cursor 上的通道时，不会被告知该检查哪个文件。连续 N 次失败后自动清除该 cursor 仍被否决：没有在真实服务器上观测到陈旧 cursor 被拒绝，而清掉它会把一个很宽的窗口重投进一张空的去重表。

不带行为改变的部分：`authenticated`/`session` 双 getter 以及它逼出的那条不可达 `persist()` 返回、写在两处的 cursor 默认值、与带 tag 的 `StateLoad` 并列却无 tag 的 `StateParse` 联合、`expireUpdatesAfter` 与其文档语义不符的命名、`dispose()` 的 JSDoc 声称了一份由调用方负责的收尾，以及一个能把原子写与轮询频率解耦的最小轮询间隔。
