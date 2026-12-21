# 设计文档 04：搜索工具的对外展示数据契约 v1

> 状态：已实现。`web_search` 提供 v1 展示数据、完整进度快照与默认渲染；第三方通过 Pi 接管工具块显示。
> 范围：仅 `web_search` 的工具调用块，不包含 `web_fetch`、配置/额度面板。
> 架构依据：[ADR-0002](../adr/0002-decoupled-from-ui-style-extension.md)。

## 1. 目标

第三方 UI 扩展不修改搜索实现，就能展示：

- 每个引擎的执行状态、结果条数和耗时；
- 整次搜索的最终结果条数和耗时；
- 最终结果的标题、URL、摘要、日期和来源。

web-access 负责提供事实和默认显示，第三方负责布局与样式。展示数据不控制引擎选择，不改变搜索参数或模型可读结果的语义。

不引入通用追踪协议、逐请求 attempt、百分比、HTTP 查询服务、全局事件总线或文件读取接口。抓取展示契约见 [设计文档 05](./05-fetch-display-contract.md)。

## 2. 传递方式

复用 Pi 的公开机制：

```text
router 产生搜索状态与统计事实
  → 工具层通过 onUpdate({ content, details }) 提供进度快照
  → execute() 最终返回 { content, details, isError }
  → Pi 将数据交给 registerToolRenderer 注册的渲染器
```

第三方从 `renderCall` 取得参数，从 `renderResult` 取得最新 `details`，不需要重新执行搜索或 import 本扩展内部模块。

- `content`：保留给模型阅读的最终搜索文本及现有预算限制。
- `details`：可序列化的结果与展示数据，可能进入会话记录，不是私密存储。
- 中间更新：提供简短英文运行提示及完整 `details`，不重复推送命中列表，不要求模型参与每个内部步骤。
- 每次更新都是完整快照；渲染器直接替换旧快照，不需要拼接事件。Pi 可以合并刷新，不保证每个变化都单独显示。

## 3. 数据结构

在现有 `WebSearchDetails` 上增量增加 `version`、`status`、`engines`、`resultCount` 和可选 `cached`，不另设 `ui` 包装，不删除已有字段。下列类型为公开契约的独立描述，不要求第三方引用内部 TypeScript 类型。

```ts
type SearchStatusV1 = "running" | "completed" | "failed" | "cancelled";

type EngineStatusV1 =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "skipped"
  | "cancelled";

interface SearchEngineV1 {
  id: string;
  label: string;
  status: EngineStatusV1;
  resultCount?: number;
  elapsedMs?: number;
  reason?: string;
}

interface SearchHitV1 {
  title: string;
  url: string;
  snippet?: string;
  publishedAt?: string;
  publishedAtSource?: "structured" | "estimated";
  engines: string[];
}

interface SearchDetailsV1 {
  version: 1;
  query: string;
  limit: number;
  status: SearchStatusV1;
  engines: SearchEngineV1[];
  resultCount: number;
  elapsedMs: number;
  cached?: boolean;
  hits: SearchHitV1[];

  // 现有结果字段继续保留。
  omitted: number;
  degraded: string[];
  partialFailures: Array<{
    engine: string;
    reason: string;
    kind?: "hard" | "rate-limit" | "soft" | "internal";
  }>;
  enginesUsed: string[];
  error?: string;
}
```

`engines` 是引擎执行状态，`enginesUsed` 保持原义：正常应答的引擎，正常零命中也计入。`hits[].engines` 是某条结果的来源，三者不能互相替代。

## 4. 字段语义

### 4.1 引擎状态

| 状态 | 含义 |
|---|---|
| `pending` | 已计划参与，尚未发送请求，包括本地等待 |
| `running` | 实际上游调用已开始 |
| `completed` | 正常应答，包括零命中 |
| `failed` | 请求失败或超时，`reason` 说明原因 |
| `skipped` | 明确因能力限制、健康度闸门等跳过，没有发送请求 |
| `cancelled` | 已计划或正在运行的工作被取消 |

每个引擎最多一行，以 `id` 识别；ID 为开放字符串，不固定为当前四家。引擎首次纳入计划时追加，已有行顺序稳定。未配置或根本没有纳入计划的引擎不要求列出；没有必要扩展到的候选引擎也不伪造为失败或跳过。

第三方使用状态判断行为，不通过解析 `reason` 文案判断。`reason` 仅用于显示，可包含清理后的失败、跳过或取消说明。

### 4.2 引擎条数与耗时

- `engines[].resultCount`：该引擎经归一化、过滤后的命中数，位于跨引擎去重、融合与最终裁剪之前。只在正常完成时提供；零命中明确为 `0`，未知不填。
- `engines[].elapsedMs`：本次搜索中该引擎实际上游调用开始到当前快照或调用结束的耗时，不包含本地等待。未开始调用不填；运行中为截至快照时的值，结束后固定。
- 引擎失败也可提供已耗时，不能把失败表示成零命中。

例如两家各返回 5 条，最终去重后返回 7 条，是合法结果。

### 4.3 总条数与总耗时

- `resultCount` 恒等于 `hits.length`，是实际交付的最终结果数，不是所有引擎原始条数之和。
- 执行中 `hits: []`、`resultCount: 0`；最终才交付融合、排序和输出预算裁剪后的列表。UI 根据 `status` 区分“还没完成”与“确实零命中”。
- `omitted` 保持现有含义：因输出预算省略的结果数，不包括因请求 `limit` 未交付的全部候选结果。
- 顶层 `elapsedMs` 为整次工具执行开始到当前快照或最终结果构造完成的耗时，包含检查、编排和处理；不包含 Pi 调度前的等待或模型请求耗时。其值非负且随执行不递减。
- 并发执行时总耗时不等于引擎耗时之和。没有进度心跳，运行中的耗时仅表示快照时刻，并非自动跳动的计时器。

### 4.4 整体状态与错误

- `running`：仍在执行；后续可能加入补充搜索的引擎。
- `completed`：至少有引擎正常应答，或正常命中缓存。正常零结果、部分引擎失败均可完成，问题仍通过 `partialFailures` / `degraded` 表达。
- `failed`：参数无效、未预期异常或没有任何引擎可正常应答。返回具体说明，不把错误伪装成正常零结果。
- `cancelled`：用户取消，不提示模型原样重试。

保持现有 `isError` 语义：正常完成不报错，执行失败报错，取消不报错。若 Pi 在进入 `execute` 前拒绝参数，本扩展无法提供自己的 `details`，渲染器需能回退。

正常终态不留下 `pending` / `running` 行。取消时保留已完成行，将未完成工作标为取消；进程退出或 Pi 强制中断时不能保证最终快照送达，渲染器同时遵循 Pi 的生命周期状态。

### 4.5 缓存与并发复用

整次搜索命中缓存时 `cached: true`、`engines: []`，总耗时为本次读取耗时；`hits[].engines` 和 `enginesUsed` 保留结果来源，不能复制历史引擎耗时冒充本次请求。非缓存结果不填或填写 `cached: false`。

相同搜索共享在飞工作时，不增加公开字段：等待者也接收共享搜索的当前引擎快照和最终记录，不额外发请求。引擎耗时指共享工作的实际执行耗时，顶层耗时仍指各自工具调用的等待与处理时间，因此晚加入者的引擎耗时可能大于自身总耗时。实现须隔离各调用快照，避免互相修改。

## 5. 最小端到端样例

以下仅摘录变化字段；实际每次发送第 3 节的完整结构。

| 时刻 | `status` | `engines` | `resultCount` / `hits` |
|---|---|---|---|
| 请求发出 | `running` | 两家 `running` | `0` / `[]` |
| 首家返回 | `running` | 一家 `completed`，条数 5、耗时 240ms；另一家运行 | `0` / `[]` |
| 搜索结束 | `completed` | 两家完成，各 5 条，耗时 240ms / 420ms | `7` / 7 条最终结果 |

第三方可渲染为：

```text
搜索：Pi extension API
✓ Tavily   5 条   240ms
✓ Exa      5 条   420ms
共 7 条结果 · 450ms

1. Extensions documentation
   https://example.com/extensions
```

标题、URL、摘要、日期和来源均来自 `hits`；不为显示层另存一份全文或全部原始命中。

## 6. 消费与兼容

第三方用 `registerToolRenderer` 仅接管 `web_search` 的显示，不重新注册同名工具。工具名标识数据来源，`details.version === 1` 标识契约版本。

- 不支持的版本、缺少 `details` 的结果、旧会话没有版本字段时，回退到已有渲染器或 `content`。
- 消费前检查数据结构，不把 TypeScript 断言当运行期校验；忽略未知可选字段。
- v1 只增加可选字段，不删除、重命名或改变现有字段含义；新增状态值需升级版本。
- 顶层结构在中间更新、成功、失败和取消路径保持一致，不可用值使用空数组或省略可选字段。
- 本扩展默认渲染器使用同一套展示数据，无第三方 UI 扩展也独立可用。

公开数据只包含清理后的显示值，不含 API key、请求头、原始响应、内部堆栈和本地密钥路径。结果继续受原有输出预算约束；`debug` 和引擎原始评分不属于公开契约。

## 7. 实施范围与验收

实现遵循以下分工：

1. 定义独立的公开展示类型，在现有结果上增量补充字段。
2. 路由通过可选观察回调输出引擎事实；不 import Pi，不让观察回调影响搜索决策或使搜索失败。
3. 工具层对接 `onUpdate` 和最终结果，默认渲染器消费相同数据。
4. 只做必要的共享请求进度转发，不重写缓存、健康度或自适应选引擎策略。

自动化测试先证明一次双引擎搜索的“运行 → 单家完成 → 最终结果”可被独立渲染器正确读取，默认渲染器使用同一数据；另覆盖：

- 正常零命中、部分失败、全部失败、超时、跳过、取消和参数错误；
- 引擎条数与最终去重结果数不同、输出预算省略；
- 缓存命中不产生虚构执行记录；并发共享不重复联网且双方得到最终统计；
- 无 `onUpdate` 消费者或观察回调抛错时搜索行为不变；
- 进度快照可独立读取、序列化，后续更新不修改此前快照；
- 旧结果字段、模型输出、错误语义及默认 UI 不回退。

公开类型定义位于 `src/contract/search-display.ts`，默认展示与数据校验位于 `src/present/search-display.ts`。结果仍由 `src/present/search-result.ts` 生成，工具层对接 Pi。第三方不需要 import 这些内部路径，按本文的字段和版本消费数据即可。

相关回归测试：`test/tools/search-display.test.ts`、`test/router/search-progress.test.ts`、`test/present/search-display.test.ts`。收尾运行定向测试、`pnpm run check` 与 `git diff --check`。
