# Spec: pi-web-access 下一迭代（可插拔收尾 + 自适应 fan-out + 用量面板）

**Status: ready-for-agent**

## Problem Statement

扩展的核心搜索/抓取已经可用，架构（能力声明 → 编译 → 哑适配器 → 路由编排）也已成型（见 ADR-0001）。但随着引擎增多与功能演进，仍有几处不足，困扰使用者与维护者：

- **可插拔的最后一处摩擦**：`ProviderId` 是硬编码的联合类型，新增引擎仍需改类型定义，和"加引擎零改核心"的目标差一步。
- **路由偏"全量并行"**：所有主引擎一次性并行 fan-out，没有"先少量、结果不足再扩"的逐级策略；"结果差"也没有明确判据，容易既慢又费。
- **额度/用量不可见**：用户在 pi 内看不到每个引擎还剩多少额度、用了多少、当前是否可用，只能去各家控制台翻。

## Solution

在不改动既有架构的前提下补齐三件事：

1. **可插拔收尾**：`ProviderId` 从 `MANIFESTS` 派生，去掉硬编码联合类型。
2. **自适应逐级 fan-out**：先按成本档并行少量引擎，结果不足再扩，按量计费的兜底引擎仅兜底。
3. **`/web-access-usage` 用量/额度面板**：打开时实时查引擎 API、并把额度快照持久化，两行式展示，进度条自适应。

## User Stories

1. As a 扩展维护者, I want 新增引擎时无需改动 `ProviderId` 联合类型, so that 接入成本更低、更贴合"可插拔"目标。
2. As a 扩展维护者, I want 新增引擎仍只需「一份能力声明 + 一份适配器 + 少量机械注册」, so that 路由逻辑永远不因加引擎而改。
3. As a 搜索使用者, I want 常见查询先由 2–3 家低价主引擎并行返回, so that 延迟与成本更低。
4. As a 搜索使用者, I want 当首批结果不足时自动追加其余主引擎, so that 覆盖率能回升。
5. As a 计费敏感用户, I want 按量计费的兜底引擎只在主引擎全不可用时才被调用（不因结果不足而付费）, so that 不浪费钱。
6. As a 搜索使用者, I want 逐级 fan-out 仍受整体截止时间约束, so that 慢引擎不拖住已经够用的结果。
7. As a 搜索使用者, I want "结果不足"的判据是确定的（命中数/来源引擎数阈值）, so that 行为可预测、可解释。
8. As a 用户, I want 打开 `/web-access-usage` 就能看到每个引擎的额度/用量/状态, so that 不用去各家控制台。
9. As a 用户, I want 每个引擎分两行显示：第一行名称·状态·更新时间·来源，第二行用进度条画总额度/已用额度并跟数字, so that 一眼看清用量。
10. As a 用户, I want 进度条只在能算出「已用 / 总额」时才画，否则只报余额并标"总额不可知", so that 不被假进度条误导。
11. As a 用户, I want 没有查询 API 的引擎显示"不可知", so that 绝不显示假 0。
12. As a 用户, I want 看到"自上次消耗", so that 了解最近的用量变化。
13. As a 用户, I want 面板里的可用性（是否配 key、冷却剩余）是实时的, so that 反映当下状态。
14. As a 用户, I want 我能在**不安装** deemo-style 的情况下使用全部功能, so that 两个扩展各自独立可用。
15. As a 用户, I want 用量快照不会被扩展的更新/重部署覆盖, so that 历史不丢。
16. As a 用户, I want 面板能 `r` 重新查询刷新, so that 我能拿到最新额度。

## Implementation Decisions

- **架构沿用 ADR-0001**：能力声明是数据、编译做全部参数翻译、适配器只搬运。本迭代不改变这个分层。
- **ProviderId 派生**：`ProviderId` 改为从 `MANIFESTS` 的键派生（`keyof typeof MANIFESTS`），删除硬编码联合类型。
- **manifest 增加可选 `usageApi?`**：声明某引擎是否可查询额度/余额及查询方式（如 `kind: "balance" | "none"`）。具体各家用端点不在本 spec 硬编码，实现阶段逐家核实并填在声明里。
- **自适应 fan-out 策略**：
  - 首批：按 `cost.tier` 升序取 2–3 家 primary 并行 fan-out。
  - 扩展判据：去重后命中数 < 阈值（默认 5）**或** 来源引擎数 < 2 时，再 fan-out 其余 primary。
  - 兜底：backup 引擎**仍只在 primary 全不可应答时**启用——结果不足只驱动**主引擎之间的扩展**，不拿按量付费的贵引擎去补便宜引擎的条数（保持「primary 可用时不打 backup」的既有不变量与成本纪律）。
  - 全程受现有整体 deadline（8s）约束；阈值做成可配置常量；不上语义相关性打分。
- **用量/额度模块**：
  - 打开面板时**实时**查询各引擎额度（仅对 `usageApi` 声明可查的），短超时、并行；有旧快照则回落到上次快照并标“缓存/陈旧”（首行来源显示“缓存”），无旧快照才回落“不可知”。
  - **额度快照持久化**到扩展根目录的 `.web-access-data/usage.json`（schema 版本化；`0600`；原子写）。代码更新时显式保留该数据目录，避免覆盖本地账本。
  - 快照字段（按可用性取子集）：`total?` / `used?` / `remaining?` / `unit` / `at` / `source`。
  - "自上次消耗" = 打开时读到的旧快照值 − 本次查询值（仅当旧值存在）。
- **面板形态**：命令 `/web-access-usage`；tui 下用 `ctx.ui.custom` 可滚动表格，非 tui 回落 `ctx.ui.notify` 纯文本。每引擎两行（见 User Stories 9–13）。进度条仅在 `total && used`（或 `total && remaining` 可推出 used）时绘制；颜色按"已用/总额"距离上限（<70% 天青 / <90% 橘黄 / ≥90% 胭脂红）。无 reset，`r` 重查。
- **与界面扩展解耦（ADR-0002）**：全部 UI 由 pi-web-access 用 Pi 公开 API 自实现，零硬依赖；deemo-style 若在场只通过 `registerToolRenderer` 美化 `web_search`/`web_fetch` 工具块。

## Testing Decisions

- 好测试只测**外部行为**：`runSearch` 的编排结果、面板视图函数产出的文本行、快照序列化/解析、配额查询失败时的回落。不测实现细节。
- **复用现有 seam**：`runSearch(input, ctx, runtime)` 已可注入 providers/health/caches/limiter/clock，用假适配器测 fan-out 分级触发，不触网（沿用 `installFetchStub`）。
- **新增纯函数 seam**：
  - `buildUsageView(snapshots, health, configured)` → 面板行（纯函数，可单测进度条/不可知/自上次消耗各分支）。
  - 快照 serialize/parse（仿 `keys/store.ts` 的纯函数风格）。
  - `queryUsage(providerId, …)` 注入 fetch，测成功/超时/无 API。
- **prior art**：`test/router/*`（编排）、`test/present/*`（渲染纯逻辑）、keys store 的纯函数测试。

## Out of Scope

- 本地正文抽取 / SSRF 防护、分页/再读、rerank、接入新引擎本体（只保留接入点）。
- 修改 deemo-style（另一个仓库）。
- 语义相关性打分。
- 用量按天直方图 / 历史图表（先不做）。
- 各 provider 配额查询的确切端点（实现阶段核实）。

## Further Notes

- **排序**：prefactor（ProviderId 派生）应作为第一个工单，其余工单以它为前提更易落地（"先让改动变容易，再做容易的改动"）。
- 三个工作流同属一个 spec；后续 `/to-tickets` 按 `prefactor → fan-out → usage` 拆 tracer-bullet，并标 blocking 边。
- 相关 ADR：`docs/adr/0001-capability-as-data.md`、`docs/adr/0002-decoupled-from-ui-style-extension.md`。词汇见 `GLOSSARY.md`。
