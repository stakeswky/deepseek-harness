# @deepseek-ai/dsh-wechat-demo

[English](README.md) | 中文

微信 ClawBot 演示应用：默认 agent（智能体）主干、默认模型选择、JSONL 会话持久化、语义检查点机制，以及 `@deepseek-ai/dsh-wechat-clawbot` 通道，统一封装在一个终端扫码登录 bin 之后。通过已交付示例 `pnpm run demo:wechat` 运行（[examples/wechat-agent](../../../examples/wechat-agent/README.md)）。

## 组合

一个有序 effect 挂载五层并按逆序卸载，使检查点与持久化监听器保持挂接，直到通道的各 agent 冲刷完收尾事件：

1. [`dsh-agent-spine-demo`](../agent-spine-demo/README.md) 组合包，带 `workspaceContext: false` 与 `toolBash: false`——纯对话组合：微信聊天背后没有工作区，提示词保持封闭；也没有组合 shell 执行器，因此主干的 bash 工具保持不挂载，而不是永远挂起在 `ctx.shell` 上。
2. 由 `provider`/`model` 播种的 `dsh-agent-default-model` 条目；通道为它创建的每个联系人 agent 读取该选择。
3. `persistenceRoot` 下的 JSONL 会话持久化。
4. 语义检查点策略。
5. [`dsh-wechat-clawbot`](../../wechat/clawbot/README.md) 通道，`wechat` 原样透传。

刻意缺席的部分：会话查询引擎（本应用不挂载它的任何消费方，与 `acp-demo` 不同），以及任何 stdout 日志器或 `hmr`——stdout 保持为空，二维码与通道诊断走 stderr。

## bin

`dsh-wechat-demo [--config path]` 经 `dsh-app-boot` 启动已停稳的 Loader 树（默认 `./cordis.yml`）。`DSH_SNAPSHOT=replay` 跳过 `.env` 并选择同目录的 `cordis.snapshot.yml`，杂散的真实 key 因此无法触发模型调用；快照模式下 stdin EOF 触发整树 dispose（资源释放）。SIGINT/SIGTERM 会 dispose 整树——通道停止轮询、进行中的轮次取消、会话冲刷——然后以 0 退出；重复信号强杀卡住的收尾。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `provider` | （必填） | 通道为每个微信联系人创建 agent 所用的提供方路由。 |
| `model` | （必填） | 通道创建 agent 所用的模型名；必须有已注册的适配器。 |
| `persona` | （未设置） | 转发给系统提示词插件的部署 persona。 |
| `persistenceRoot` | `./.sessions` | JSONL 会话目录。 |
| `wechat` | （schema 默认值） | 原样透传给 [`dsh-wechat-clawbot`](../../wechat/clawbot/README.md) 的通道配置。 |

## 模型体验

通过被组合的 `dsh-agent-spine-demo` 主干与 `dsh-wechat-clawbot` 通道间接影响；本应用挂载的每一项模型可见注册都归它们所有。

#### KV Cache 影响

本包自身无；请求前缀行为全部由被组合的插件负责。

## 已知限制与暂缓事项

- **仅纯对话** —— 未组合 bash、文件系统或 web 工具，回复只来自模型本身；要做会用工具的微信 agent 需要新的组合，而不是一个配置开关。
- **无会话查询能力** —— 持久化的 JSONL 日志只能以文件形式查看；接入查询引擎意味着补上 `acp-demo` 携带的那一层。
