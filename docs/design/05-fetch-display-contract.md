# 设计文档 05：抓取工具的对外展示数据契约 v1

> 状态：已实现。`web_fetch` 提供逐 URL 的展示状态、当前/最终来源、实际交付量与完整快照。
> 范围：仅 `web_fetch` 的工具调用块；不改变抓取阶梯、缓存策略、模型参数或模型正文，不包含 `web_search` 与配置/额度面板。
> 架构依据：[ADR-0002](../adr/0002-decoupled-from-ui-style-extension.md)；搜索侧见 [设计文档 04](./04-search-display-contract.md)。

## 1. 目标

第三方 UI 扩展不修改抓取实现，就能展示：

- 每个请求 URL 当前处于等待、抓取中、成功、失败还是取消状态；
- 正在处理该 URL 的当前引擎，以及成功页的最终供源或缓存标记；
- 最终实际交付的页数与正文长度、失败页、输出预算省略页；
- 整次工具调用的总耗时。

抓取与搜索的编排不同：搜索按引擎并行 fan-out 后融合排名，抓取按 URL 走阶梯，同一个 URL 可能在多家引擎之间依次尝试。因此 `web_fetch` 的展示契约以 **URL 为主**，不照搬搜索的引擎汇总表，也不把 `attempts` 改造成实时追踪协议。

web-access 负责提供事实和默认显示，第三方负责布局与样式。展示数据不控制引擎选择、重试或缓存。

## 2. 传递方式

复用 Pi 的公开机制：

```text
router 产生逐 URL 状态与当前/最终来源
  → 工具层通过 onUpdate({ content, details }) 提供完整进度快照
  → execute() 最终返回 { content, details, isError }
  → Pi 将数据交给 registerToolRenderer 注册的渲染器
```

- `content`：最终仍是原有模型可读文本与现有预算限制；中间更新固定为简短英文提示 `Fetching web pages...`。
- `details`：可序列化的完整展示数据，可能进入会话记录，不是私密存储。
- 中间快照只包含状态、来源和缓存标记，**不携带正文**（即使某些页已经抓取成功）；正文只在最终 `execute()` 结果中交付，并继续遵守每页 `max_chars` 与总预算。
- 每次更新都是完整快照，渲染器直接替换旧快照；Pi 可以合并刷新，不保证每个状态变化都单独显示。
- 每次 `execute()` 的最终结果独立返回，避免共享请求的调用方互相修改 `details` 或 `pages`。

## 3. 数据结构

在现有 `FetchDetails` 上增量增加 `version`、`status`、逐页 `status` 与可选 `activeEngine`，不另设 `ui` 包装，不删除或重命名已有字段。下列类型为公开契约的独立描述，不要求第三方引用内部 TypeScript 类型。

```ts
type FetchStatusV1 = "running" | "completed" | "failed" | "cancelled";

type FetchPageStatusV1 =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

interface FetchAttemptV1 {
  engine: string;
  result: string;
  reason?: string;
}

interface FetchPageV1 {
  url: string;
  status: FetchPageStatusV1;
  activeEngine?: string;

  finalUrl?: string;
  title?: string;
  content?: string;
  truncated?: boolean;
  totalChars?: number;
  cappedByProvider?: boolean;
  engine?: string;
  cached?: boolean;
  omitted?: true;
  cachedChars?: number;
  reason?: string;
  attempts: FetchAttemptV1[];
}

interface FetchDetailsV1 {
  version: 1;
  maxChars: number;
  status: FetchStatusV1;
  pages: FetchPageV1[];
  degraded: string[];
  elapsedMs: number;
  omitted: number;
  invalid?: { reason: string; fix: string };
}
```

`pages` 与归一化、去重后的请求 URL 一一对应并保持请求顺序。已有的 `engine`、`cached`、`attempts`、`omitted`、`invalid` 保持原义，新增字段只表达展示状态。

## 4. 字段语义

### 4.1 整体状态与错误

| 状态 | 含义 |
|---|---|
| `running` | 工具仍在执行，尚未形成最终结果 |
| `completed` | 至少一页成功（含缓存命中）；部分其他页失败仍可完成，问题由对应页的 `status: "failed"`、`reason` 和最终 `degraded` 表达 |
| `failed` | 参数无效、全部请求页失败，或未预期执行错误 |
| `cancelled` | 用户取消 |

保持现有 `isError` 语义：正常完成（含部分失败）不报错，参数无效/全部失败/未预期错误报错，取消不报错。若 Pi 在进入 `execute` 前拒绝参数，本扩展无法提供自己的 `details`，渲染器需能回退。

正常终态不留下 `pending` / `running` 页。取消时保留已经完成的页和已经失败的页，把尚未完成的工作标为 `cancelled`，且不额外交付部分正文。进程退出或 Pi 强制中断时不能保证最终快照送达，渲染器同时遵循 Pi 的生命周期状态。

### 4.2 逐 URL 状态

| 状态 | 含义 |
|---|---|
| `pending` | 已计划处理，尚未开始该页所在批次的上游调用，包括本地等待 |
| `running` | 该页所在批次的上游调用已经开始；`activeEngine` 标出当前引擎 |
| `completed` | 成功得到正文、命中缓存，或因总预算被省略（仍保留 `omitted: true`） |
| `failed` | 该页最终失败或超时；`reason` 说明原因 |
| `cancelled` | 尚未完成的工作被用户取消 |

- 一个 URL 可能在多家引擎之间重试。可继续升级的软失败后，该页回到 `pending`，不标成最终 `failed`；下一次真正开始调用时才更新 `activeEngine`。
- `activeEngine` 仅在 `running` 时提供，离开 `running` 后省略。它不是最终来源，不能替代 `engine`。
- `engine` 是最终成功页的供源；缓存命中页使用 `cached: true`，不填 `engine`，不伪造引擎执行记录。完成页在进度快照中即可提供最终 `engine` 或 `cached`。
- 健康度闸门跳过、能力跳过或硬失败导致的最终失败只体现在页的 `failed`/`reason` 与最终 `attempts`/`degraded`；进度阶段不新增 `skipped` 页状态。
- 最终 `attempts` 保留现有完整阶梯轨迹；进度快照中的 `attempts` 固定为空数组，避免把进度协议变成逐请求追踪系统。

### 4.3 正文、交付量与省略

- 中间快照不提供 `content`、`title`、`finalUrl` 等正文相关字段，避免未完成时泄露部分正文；状态、来源和缓存标记足够让 UI 展示进度。
- 最终 `pages[].content` 继续使用现有展示长度与总预算规则。`omitted` 顶层字段仍表示因总预算未交付正文的页数；这些页的 `status` 是 `completed`，保留 `omitted: true` 和原因，不是失败页。
- 渲染器从 `status` 统计成功/失败页，从 `content !== undefined` 统计实际交付正文的页数；不为显示层增加第二套计数。
- `maxChars` 继续表示请求的每页字符上限；顶层 `omitted` 保持现有含义。`invalid` 仅用于参数校验失败，保持 `reason` + `fix`。

### 4.4 总耗时

顶层 `elapsedMs` 表示整次 `web_fetch` 工具调用开始到当前快照或最终结果构造完成的耗时，包含参数检查、缓存读取、编排和呈现，不包含 Pi 调度前等待或模型请求耗时；值为非负且随执行不递减。

首版不提供逐页或逐引擎耗时：抓取的阶梯会经历本地排队、批次切换和多引擎重试，单页耗时容易与批次/排队时间混淆。没有进度心跳，运行中的耗时只表示快照时刻。

### 4.5 缓存与并发复用

- 缓存命中页在进度中立即为 `completed`、`cached: true`，不产生引擎调用；最终 `attempts` 继续保留已有的 `cache: ok` 记录。
- 相同请求共享在飞工作时，不增加公开字段：等待者立即收到当前逐 URL 快照，并收到同一份最终结果；不额外发请求。各调用方获得独立的最终 `details`/`pages` 副本。
- 进度观察回调不得影响抓取结果、健康度或缓存。实现必须先登记在飞 Promise，再通知观察者，避免回调同步发起相同请求时重复联网；观察者的同步异常和异步拒绝都要被隔离。
- 现有“共享工作运行在首个调用者 signal/deadline 下”的取消策略保持不变；首调用者取消时等待者同样收到取消，不因此新增 per-caller 取消协议。

## 5. 最小端到端样例

假设请求 URL 为 A、B、C，A 命中缓存，B 在 Keenable 成功，C 在 Keenable 软失败后转到 Tavily 成功。实际每次发送第 3 节的完整结构，下面只摘录变化字段：

| 时刻 | 整体 `status` | 逐 URL 状态（顺序 A/B/C） |
|---|---|---|
| 请求发出 | `running` | A `pending`；B `pending`；C `pending` |
| 检查缓存 | `running` | A `completed`、`cached: true`；B/C `pending` |
| 开始 Keenable | `running` | A `completed`；B/C `running`、`activeEngine: "keenable"` |
| B 成功、C 软失败等待 | `running` | A `completed`；B `completed`、`engine: "keenable"`；C `pending` |
| 开始 Tavily | `running` | C `running`、`activeEngine: "tavily"` |
| 最终交付 | `completed` | A `completed` 缓存；B `completed` Keenable；C `completed` Tavily，正文按预算交付 |

中间快照中所有 `content` 省略；最终才出现标题、最终 URL、正文、截断标记和完整 `attempts`。若最终 C 超过总预算，C 仍为 `completed`，但 `omitted: true` 且不携带正文。

## 6. 消费与兼容

第三方用 `registerToolRenderer` 仅接管 `web_fetch` 的显示，不重新注册同名工具。工具名标识数据来源，`details.version === 1` 标识契约版本。

- 不支持的版本、缺少 `details` 的结果、旧会话没有版本字段时，回退到已有渲染器或 `content`；旧记录必须先做结构校验，不完整或损坏的数据不得让默认渲染器抛错。
- 消费前检查数据结构，不把 TypeScript 断言当运行期校验；忽略未知可选字段。
- v1 只增加可选字段，不删除、重命名或改变现有字段含义；新增状态值需升级版本。
- 顶层结构在中间更新、成功、失败和取消路径保持一致，不可用值使用空数组或省略可选字段。
- 本扩展默认渲染器使用同一套展示数据，无第三方 UI 扩展也独立可用。
- 公开数据中的标题、URL、原因和 attempts 说明等显示字段先剥除控制字符，不含 API key、请求头、原始响应、内部堆栈和本地密钥路径；正文仍按现有抓取文本与输出预算规则交付。`attempts` 是已有的阶梯轨迹，不属于新增实时追踪协议。

不引入通用追踪协议、百分比、HTTP 查询服务、全局事件总线或文件读取接口。

## 7. 实施范围与验收

实现遵循以下分工：

1. 在 `src/contract/fetch-display.ts` 定义独立公开类型，并在现有 `FetchDetails` 上增量补充字段。
2. 路由通过可选的逐 URL 观察回调输出状态事实，不 import Pi，不让观察回调影响抓取决策或使抓取失败；不重写抓取阶梯、健康度、缓存或自适应策略。
3. 工具层对接 Pi 的 `onUpdate` 和最终结果；默认渲染器消费同一份数据，保留旧版合法记录的显示路径。
4. 只做必要的共享请求进度转发与在飞登记时序修复，保持模型正文和错误语义。

自动化测试先证明一次“缓存命中 + 首引擎成功 + 换引擎成功”的三 URL 抓取可被独立渲染器读取完整快照，默认渲染器使用同一数据；另覆盖：

- 正常成功、部分失败、全部失败、参数错误、超时、健康度跳过与取消；
- 最终预算省略页保持 `completed` 且不算失败，正文只在最终结果出现；
- 缓存命中不伪造引擎执行记录；并发共享不重复联网且双方得到独立最终统计；
- 无 `onUpdate` 消费者或观察回调抛错时抓取行为不变；同步重入相同请求只执行一次；
- 进度快照可独立读取、序列化，后续更新不修改此前快照；
- 旧结果字段、模型输出、错误语义及默认 UI 不回退；旧版无版本数据经过校验后才走旧布局。

公开类型定义位于 `src/contract/fetch-display.ts`，默认展示与数据校验位于 `src/present/fetch-display.ts`。结果仍由 `src/present/fetch-result.ts` 生成，工具层对接 Pi。第三方不需要 import 这些内部路径，按本文的字段和版本消费数据即可。

相关回归测试：`test/tools/fetch-display.test.ts`、`test/router/fetch-progress.test.ts`、`test/present/fetch-display.test.ts`。收尾运行定向测试、`pnpm run check` 与 `git diff --check`。
