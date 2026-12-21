# Spec: 合并配置与用量为 `/web-access` 单弹窗（异步加载 + 内联编辑）

**Status: ready-for-agent**

## Problem Statement

扩展现在有两条命令：`/web-access-keys`（配 API key）和 `/web-access-usage`（查额度）。它们是同一批引擎的两种信息，分两条命令多此一举；而且用量面板**先等三家额度请求（各最多 3s）才弹出**，用户看到的是“点开后卡几秒”。用户希望一个入口、一个弹窗，上半配置 key、下半看用量，且弹窗**立即出现、加载异步**。

## Solution

合并为单一命令 `/web-access`，打开一个浮层：
- **上半（配置）**：每引擎一行——名称、key 配置状态、本会话 `search N · fetch M`、数据更新时间、获取 key 的 `docsUrl` 链接；支持键盘 **配置 / 更新** key。
- **下半（用量）**：每引擎两行——第一行名称·状态·自上次消耗·更新；第二行额度进度条（`▰▱`）+ 已用/总额（无总额的显示余额）。
- **键位**：`↑↓` 选择引擎；`Enter` 编辑；`PgUp`/`PgDn`（及 `g`/`G` 首尾）滚动；`r` 重查；`Esc`/`q` 关闭。
- **打开即渲染**：先显示加载态（`⋯ 加载中`），额度请求在后台并行，逐引擎完成即刷新；不阻塞。

## User Stories

1. As a 用户, I want 只记一个命令 `/web-access`, so that 不用记两条命令。
2. As a 用户, I want 打开弹窗立即出现, so that 不觉得卡。
3. As a 用户, I want 加载中的引擎行显示「加载中」, so that 知道在等而非卡死。
4. As a 用户, I want 上半看到每个引擎的名称与 key 配置状态, so that 一眼知道谁没配。
5. As a 用户, I want 看到本会话 search/fetch 次数, so that 知道本次会话用了多少。
6. As a 用户, I want 看到数据更新时间与获取 key 的链接, so that 知道数据新旧、能去申请。
7. As a 用户, I want 用键盘设置/更新 key, so that 不用离开弹窗。
8. As a 用户, I want 下半看到每个引擎的额度进度条与已用/总额, so that 一眼看额度。
9. As a 用户, I want 「自上次消耗」, so that 知道这段时间用了多少。
10. As a 用户, I want 无总额的引擎显示余额、不画空条, so that 不被误导。

## Implementation Decisions

- **命令**：只注册 `/web-access`；删除 `/web-access-keys`、`/web-access-usage` 两个注册（逻辑迁入合并面板）。对外契约变更，已记 ADR-0004、修正 design/03 D1。
- **异步加载**：`handler` 先用当前快照构造面板并 `ctx.ui.custom` 打开；面板 `render` 显示加载态；后台 `queryUsage` 并行取数，完成后 `tui.requestRender()` 刷新并写快照。失败行标 `!`。
- **布局**：单浮层两段——配置段（每引擎一行）+ 用量段（每引擎两行）。列对齐、段间空行。
- **进度条**：`▰` 填充 / `▱` 空位，宽度固定；按 已用/总额 上色（<70% 天青 / <90% 橘黄 / ≥90% 胭脂红）；仅当有 `total+used` 时画；否则显示余额。
- **自上次消耗**：由 `usage.computeConsumed` 统一（本次读数 vs 上次快照）；跨 UTC 月重置基线；放用量段第一行。
- **会话计数**：新增内存 `session-stats`：每引擎 `search`/`fetch` 次数，路由在真正调用引擎时累加（被闸/跳过不算）；`fetch` 按本批实际 URL 数递增（一次多 URL 的 `web_fetch` 计 M 页）；进程结束清零。
- **额度总量（画条用）**：Exa `$10` 免费额度、Keenable `100000` 次/月免费；Tavily/DeepSeek 用 API 回报的 plan/余额，无总量则不画条只显示余额。
- **编辑**：`Enter` 让当前 `/web-access` overlay 进入内嵌编辑态，直接替换所选引擎行的 API key 单元格；由 `pi-tui` `Input` 负责输入、光标、粘贴和 IME，不关闭面板。`Enter` 保存并回到面板，`Esc` 取消；保存走 `keys/store` 写入 + `keys/load` 使之立即生效 + `engineHealth.resetProvider`。
- **链接**：`docsUrl` 以 OSC8 超链接显示（终端支持时可点）；不自动 `exec` 打开浏览器。
- **数据来源原则**：沿用 ADR-0003（有权威 API 用 API；否则本地逐调用估算）。

## Testing Decisions

- 纯逻辑单测：`session-stats`（计数/清零）、`buildUsageView`（两行/进度条 `▰▱`/余额/自上次）、快照与成本账本（已有）。
- 合并面板的 view 层尽量做成纯函数（行拼装、状态文案）以便单测；`ctx.ui.custom` 交互、IME 等 **只能在真实 TUI 手验**。
- 现有 `runSearch`/`fetch` 测试回归确保会话计数接线不改变结果。
- 不触网（`installFetchStub`）。

## Out of Scope

- 自动打开浏览器（`exec`）——只给 OSC8 链接。
- 跨会话持久化会话计数（只本会话内存）。

## Further Notes

- 风险最高的是 `ctx.ui.custom` 的交互（IME/焦点），本环境无法目视验证；实现后需在真实 pi 里验收。
- 相关 ADR：`0003-usage-source-authoritative-vs-local.md`、`0004-merged-web-access-command.md`。
