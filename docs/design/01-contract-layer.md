# 设计文档 01：对外契约冻结 + 参数契约层（contract layer）

> 状态：**已实现**（各阶段全部落地，`pnpm run check` 覆盖）。本文档记录最终设计契约，不再"仅描述设计"。
> 当前状态见第 12–14 节。
>
> 已拍板（不再讨论）：
> - **D1** 做 query 操作符解析（在契约层做，不在 adapter 里做）
> - **D2** schema 冻结为 6 个平铺字段；`freshness` / `topic` / `content` **不上浮**
> - **D3** 不提供 `advanced` 逃生口；`web_search` 只保留 6 个 canonical 字段
> - **D4** `limit` 超各家上限时截断 + 标 `clamped`
> - **D6** `web_search` 默认不返回正文，正文归 `web_fetch`
> - 相对时间简写（`7d`/`2w`/`12h`）在 compile 时 resolve 成绝对时间；域名上限各 10 个；`published_before` 保留

---

## 1. 冻结的对外契约

### 1.1 工具集合（2 个，`exposure: "direct"`）

> **状态**：两个工具均已实现。`web_search` 的 description 里对 `web_fetch` 的引用
> 现在指向真实存在的工具（此前的"已知项"自动消失）。

| 工具 | 职责 | 状态 |
|---|---|---|
| `web_search` | 多引擎并行检索 → 去重 → 融合排序 → 返回 `title / url / snippet / publishedAt / engines`。**不返回正文** | ✅ |
| `web_fetch` | 已知 URL 的正文抓取（按 URL 的**阶梯**：Keenable → Tavily → Exa → DeepSeek）。见文档 02 | ✅ |

### 1.2 `web_search` 参数（对外契约，只加不改）

```ts
import { Type } from "typebox";

export const webSearchParams = Type.Object({
  query: Type.String({
    minLength: 1,
    maxLength: 512,
    description: "Search terms. Use separate parameters for domain and date filters.",
  }),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 50,
      default: 10,
      description: "Maximum results to return (default: 10).",
    }),
  ),
  include_domains: Type.Optional(
    Type.Array(Type.String(), {
      maxItems: 10,
      description: "Restrict results to these sites or domains.",
    }),
  ),
  exclude_domains: Type.Optional(
    Type.Array(Type.String(), {
      maxItems: 10,
      description: "Exclude these sites or domains.",
    }),
  ),
  published_after: Type.Optional(
    Type.String({
      pattern: DATE_BOUND_PATTERN,
      description: "Earliest publication date: YYYY-MM-DD or a relative value such as 7d, 2w, or 12h.",
    }),
  ),
  published_before: Type.Optional(
    Type.String({
      pattern: DATE_BOUND_PATTERN,
      description: "Latest publication date. Same formats as published_after.",
    }),
  ),
});
```

`advanced` 参数不注册进 schema，代码里没有该参数、`advancedApplied` 或相关执行路径。

### 1.3 `web_search` 输出契约（给模型的 `content`）

```markdown
1. <title>
   <url>
   <snippet 截断到 ~300 字符>
   published: <ISO 日期>        ← 有才输出
   engines: keenable, tavily    ← 命中该 URL 的引擎（共识信号）

---

2. ...

Sources: keenable, tavily (failed: exa timed out)
Degraded: keenable: include_domains has 2 sites but only 1 is pushed down; results are filtered locally; tavily: limit clamped to 20 (cap 20)
33 results omitted (output limit). Narrow the query or relax filters instead of raising limit.
```

规则（**模型可见文本一律英文**，见 `tools/web-search.ts` 的 [C6]）：
- 结果之间用 `\n\n---\n\n` 分隔，不用 JSON（省约 40% token）。
- `details` 存放结构化版本（含 `engines`、`publishedAt`、`degraded[]`、`partialFailures[]`、`omitted`）供 TUI 渲染与 `structuredContent`。
- 尾部三行（`Sources` / `Degraded` / `N results omitted`）**只在有内容时输出**；无降级时完全省略（保证 `degraded` 一旦出现就有信息量）。
- `Degraded` 的文案由 `contract/notes.ts::renderNote` **单点生成**，格式统一为 `<engine>: <事实>`（见 §8.2d-2）。
- 空结果不是 `isError`：返回 `No results. Try different wording, or relax …`（模型看到 error 会重试，这是浪费）；只有**全部引擎都失败**才 `isError`。

---

> **命名约定**：适配器统一为 `<引擎>.<家族>.ts`（`tavily.search.ts` / `tavily.fetch.ts`），
> 两个家族共享的东西放在 `types.ts`，两组注册表放在 `index.ts`。这样运行时一看文件名
> 就知道它属于哪个家族；同一家的错误分类只写一次，被两个家族复用。

## 2. 分层与依赖方向

```
extension entry (Pi 适配：registerTool / 渲染 / signal)
        │
        ├── tools/web_search.ts     tool 层：参数 → CanonicalQuery → 格式化输出
        └── tools/web_fetch.ts      tool 层（文档 02）
                │
        ┌───────┴──────────────────────────────────────────────┐
        │ router/  search/fetch(编排) · outcome(聚合) · health · cache · progress  │
        └───────┬──────────────────────────────────────────────┘
                │
   contract/    canonical · domains · compile · capabilities · normalize · fusion · notes · timeWindow · display
                │
   adapters/    deepseek · exa · keenable · tavily（wire format ↔ RawHit/FetchedRaw）
                │
   engines/     4 个既有引擎客户端（wire 层，不改函数签名）
```

依赖方向严格单向（按真实 import 图；`contract` 不 import `adapters`，`engines` 不 import 任何上层）：

```
tools → present → router ─┬→ adapters ─┬→ engines（wire 层）
                         │            └→ contract
                         └→ contract
```

| 层 | 只做 | 不允许 |
|---|---|---|
| `tools/` | 声明契约（schema/desc/promptSnippet）、注册、参数 → `SearchInput` | 加工结果、判定 isError（曾混在 `execute` 里，见 §8.3） |
| `present/` | 判别联合 → `content` + `details` + `isError`（纯函数） | IO、读时钟、依赖 Pi |
| `router/` | 选池、fan-out、抓取阶梯、融合、降级、健康度、缓存、截止时间、进度观察（`search.ts` / `fetch.ts` / `outcome.ts` / `health.ts` / `cache.ts` / `page-cache.ts` / `deadline.ts` / `*-progress.ts`） | 认识 wire format |
| `contract/` | 统一形态与语义规则（`normalizeHits`、capabilities、compile） | `switch (provider)` |
| `adapters/` | `native` ↔ `RawHit`/`FetchedRaw` 的结构映射 + 该家错误分类 | 跨引擎语义规则、决策 |
| `engines/` | 单家的 wire 层：请求构造、参数校验、响应解析、错误对象（`status/param/retryable`） | 跨引擎语义、路由决策 |

`contract` 不 import `router`，`engines/*` 不 import `contract`（wire 层对上层无感知）。

---

## 3. Canonical 查询模型（`contract/canonical.ts`）

```ts
export const CANONICAL_FIELDS = [
  "query",
  "limit",
  "include_domains",
  "exclude_domains",
  "published_after",
  "published_before",
] as const;

export type CanonicalField = (typeof CANONICAL_FIELDS)[number];

export interface CanonicalQuery {
  /** 已 trim、已剥离操作符、已折叠空白 */
  query: string;
  /** ≥1；上限由各引擎 manifest 在 compile 时收敛（含 clamp 报告） */
  limit: number;
  includeDomains: DomainSpec[];   // { host, path } —— 见 §3.2，保留路径
  excludeDomains: DomainSpec[];
  /** 原始字符串；字段与操作符冲突时存更严格的一侧 */
  publishedAfter?: string;
  publishedBefore?: string;
  /** 从 query 剥离的语言限定 */
  lang: string[];
  /** 合并冲突与无法解析的操作符，由路由层转成 notes */
  conflicts: string[];
  /** 给了但解析不出域名的原始值，由 preflight 拒绝 */
  droppedDomains: string[];
}
```

> **与早期设计的偏差（按实现修正）**：早期版本假设 canonical 里已经包含
> `window: ResolvedWindow`（解析后的绝对时间窗）与 `operators: ParsedOperators`。
> 实际实现把这两件事推后了：
> - **时间→绝对值的解析**放在 `contract/timeWindow.ts`，由 `compile` 在**知道目标引擎
>   之后**调用（Tavily 要 `YYYY-MM-DD`、Exa 要 ISO），解析结果同时回写进
>   `CompiledRequest.timeWindow` 供路由层做兜底（见 §7.4）；
> - **操作符解析已落地**（`contract/parseQueryOperators.ts`）：`site:`/`-site:`/`after:`/
>   `before:`/`lang:` 会被剥离并折进 canonical 字段，再由各家 manifest 决定走原生参数
>   还是写回 query。`ParsedOperators` 是这一层的中间结构（不与 canonical 同层）。

### 3.1 归一化入口（纯函数，时钟注入）

```ts
// src/contract/canonical.ts
export interface CanonicalInput {
  query: string; limit: number;
  include_domains?: string[]; exclude_domains?: string[];
  published_after?: string; published_before?: string;
}

export function toCanonical(input: CanonicalInput, now?: Date): CanonicalQuery;
```

顺序：`parseQueryOperators → 合并字段与操作符 → 归一化域名 → 合并时间窗 → limit 取整`。

### 3.2 域名归一化规则

| 步骤 | 规则 | 理由 |
|---|---|---|
| 1 | 去 `http://` / `https://` / 尾部 `/` | 模型常把 URL 填进域名参数 |
| 2 | 小写、去尾部 `.`；**IDN 不转 punycode，直接拒绝**（`parseDomain` 只接受 ASCII 主机名） | 去重口径一致；非 ASCII 域名由 preflight 报错 |
| 3 | 保留 `*.` 前缀语义（子域通配） | Exa 原生支持；其他家按 manifest 声明处理 |
| 4 | **保留路径**（`a.com/docs` 原样保留），能否下推由 `manifest.limits.supportsPathInDomain` 决定 | Exa / Keenable 原生支持路径；Tavily 不支持 → 丢弃路径必须进 `degraded`。**不要静默丢路径**（冒烟测试实测：丢掉 `/microsoft` 后会退化到整个 github.com） |
| 5 | 去重、保序；与 `exclude` 交叉时 `exclude` 优先，并在 `conflicts` 记一条 | `include` 与 `exclude` 同时命中同一域时结果必空，必须显式报告 |

---

## 4. 操作符层（`contract/parseQueryOperators.ts`）

> **状态：已实现**（`src/contract/parseQueryOperators.ts`，由 `toCanonical()` 调用）。
> 剥离出来的操作符折进 canonical 字段，再由各家 manifest 决定走原生参数还是写回 query
> （DeepSeek 是后者）—— **同一个 `site:` 在四家引擎上有四种落地方式，而解析只有一处**。
> 无法解析的操作符值（如 `after:2025-02-31`）会**留在 query 里**并记一条 conflict，
> 行为与解析前一致，不会被静默吞掉。

### 4.1 文法（大小写不敏感、必须词边界、引号内不解析）

| 形式 | 归入 | 说明 |
|---|---|---|
| `site:a.com` | `siteInclude` | 支持 `site:*.a.com` |
| `-site:a.com` | `siteExclude` | |
| `after:2025` / `after:2025-01` / `after:2025-01-01` | `after` | 开放日期：`2025` → `2025-01-01T00:00:00Z`；`2025-01` → 月初 |
| `before:2026-01` | `before` | `2026-01` → `2026-01-31T23:59:59Z`（闭区间语义，取该月最后时刻） |
| `lang:zh` / `lang:zh,en` | `lang` | 仅 DeepSeek 原生支持，其他家 drop（进 `degraded`） |
| `"精确短语"` | 保留在 query + 记入 `kept.phrases` | 不剥离 |
| `-词` | 保留在 query + 记入 `kept.minusTerms` | 不剥离（各家对 `-词` 支持不一致，剥离反而损失信息） |

**宣传 vs 实现（重要）**：解析器接受的文法 **⊋** 面向模型宣传的语法。

| 位置 | 内容 |
|---|---|
| `parseQueryOperators` 实现 | 全部文法（含 `lang:`）—— 模型的自发习惯挡不住，我们负责解释而不是拒绝 |
| `web_search.query` 描述 | **不列操作符目录**，只一句"结构化约束放参数"。两条通道同时宣传会诱发 date-in-query 污染（关键词匹配被日期词破坏） |
| `lang:` | **provider-gated**：仅 DeepSeek 原生支持。池中没有 DeepSeek 时必须进 `degraded`（"lang: 无引擎支持"），不能静默丢弃 |

结论：操作符是**兼容层**，不是推荐通道。文档推参数，实现收操作符。

### 4.2 合并与冲突规则

| 冲突 | 规则 |
|---|---|
| `include_domains` 字段 + `site:` 操作符 | **取并集**（都是"限定"语义，并集 = 更宽的限定，不会误删） |
| `exclude_domains` + `-site:` | 取并集 |
| `published_after` 字段 + `after:` 操作符 | **取更晚者**（交集、更严格）；记 `conflicts` 一条 |
| `published_before` 字段 + `before:` 操作符 | **取更早者**（交集）；记 `conflicts` 一条 |
| 剥离后 `query` 为空 | preflight 拒绝，`fix`：`query 只剩操作符，请补充关键词（例如 "react 19 site:github.com"）` |

### 4.3 不变量

- **I-OP1 幂等**：`parse(parse(q).query).operators` 必须为空（剥离干净，无二次命中）。
- **I-OP2 无损**：`cleaned + 重新序列化(operators)` 的语义 ⊆ 原始 query 的语义（不允许丢词）。
- **I-OP3 引号保护**：`"site:fake.com"` 在引号内 **不** 被识别为操作符。
- **I-OP4 不静默丢弃**：认得出是操作符但值不合法时，token 留在 query 里 + 记 conflict。

三条不变量都有测试覆盖（`test/contract/parse-operators.test.ts`）。

---

### 4.4 日期窗口：canonical 文法与边界语义

**核心原则：描述里写的是「我们自己的格式」，不是「各引擎接受格式的并集」。**
后者会让描述与「接了哪几家引擎」耦合——接第五家时描述就得改，漏改则新格式永远
不会被用到。前者接新引擎时描述零改动，只需在 manifest 里加一行映射。

| 类别 | 形式 | 写进描述？ | 解析结果 |
|---|---|---|---|
| **相对**（推荐） | `7d` / `2w` / `12h`（大小写不敏感） | ✅ | `now − N×{天/周/小时}` |
| **绝对**（推荐） | `YYYY-MM-DD` | ✅ | `X 00:00:00Z` |
| 容忍 | `YYYY`、`YYYY-MM` | ❌ | 开放日期补全（年初 / 月初） |
| **拒绝** | ISO 8601 时间戳、`2025/01/01`、`last week` | ❌ | schema `pattern` 层直接拒绝 |

**为什么相对形式是一等公民**：Pi 的 system prompt 实测不注入当天日期
（sections 只有 `preamble / tools / rules / docs / cwd`）。若只允许绝对日期，"最近
一周"这类意图就只能靠模型猜日期，而我们无法察觉猜错。相对形式由**我们的时钟**
（compile 时注入的 `now`）解析，不依赖模型知道今天。

**为什么拒绝 ISO 时间戳**：时区歧义（`2025-01-01T00:00:00+08:00` 属于哪一天？）
而发布时间过滤没有亚日粒度需求；接受它只会制造 off-by-one-day。

**边界语义（必须由我们统一，各引擎含义不一致）**：

```
published_after:  X  →  publishedAt >= X 00:00:00Z
published_before: X  →  当前实现直接下推 X 当天（未做 +1 天调整）
相对形式先按 now 解析成绝对时刻，再按目标引擎的粒度取整
```

> 当前 `compile` 对 `published_before` 直接下推 `X` 当天；上游是否按闭区间处理未在仓库内验证。
>
**不变量**：`DATE_BOUND_PATTERN` 必须 **⊆** `timeWindow.resolveDateBound()` 接受的集合（当前更窄：解析器还接受 ISO 时间戳与斜杠日期，但描述不宣传）。宽于解析器会导致静默失效；窄于解析器只是可修的一轮拒绝。

```ts
// tools/web-search.ts
"^(?:\\d+[dhwDHW]|\\d{4}(?:-\\d{2}(?:-\\d{2})?)?)$"
```

- pattern 比解析器**宽** → 参数通过校验却被解析器忽略（**静默失效**，最坏）
- pattern 比解析器**窄** → 模型在校验层被拒，白跑一轮（可见、可修）

**引擎映射**（canonical → 各家原生字段）：

| 引擎 | `after` | `before` | 粒度 |
|---|---|---|---|
| DeepSeek | query 语法 `after:YYYY-MM-DD` | `before:YYYY-MM-DD` | 年（开放日期可能退化） |
| Tavily | `startDate` + `includePublishedDate:true` | `endDate` + 同上 | **天**，且默认软过滤 |
| Exa | `startPublishedDate`（ISO） | `endPublishedDate`（ISO） | 日时间戳，精确 |
| Keenable | `publishedAfter`（原生支持 `7d`） | `publishedBefore` | 精确，且**严格**（无日期即排除） |

**推论**：Tavily / Keenable 这类"天粒度或严格度不同"的引擎必须由
`needsTimeBackstop` 用我们解析出的精确时刻做兜底过滤（见 §7.4），否则
`published_before` 会在不同引擎上差一天。

## 5. 能力声明（`contract/capabilities/`）

### 5.1 类型

```ts
// ProviderId 从 MANIFESTS 的键派生（见 src/contract/capabilities/index.ts）

/** 一个 canonical 字段在某家上的处理方式。四选一，必须显式声明。 */
export type Support =
  | { kind: "native"; native: string; cap?: number }
  | { kind: "native-or-postfilter"; native: string; cap: number }
  | { kind: "translate"; native: string }
  | { kind: "query-syntax" };

export interface Constraint {
  id: string;
  reason: string;
  fix: string;
  violated: (q: CanonicalQuery) => boolean;
}

export interface CapabilityManifest {
  id: string;
  label?: string;
  docsUrl?: string;
  fields: Record<CanonicalField, Support>;
  limits: {
    supportsPathInDomain: boolean;
    maxQueryChars?: number;
    alwaysLocalDomainFilter?: boolean;
  };
  dateFilter: "strict" | "soft" | "none";
  role?: "primary" | "backup";
  supportsQueryLang?: boolean;
  returnsPublishedAt: boolean;
  constraints: Constraint[];
  dateWindow?: { start: string; end: string; requiresFlag?: string; strictFlag?: string };
  requiresEnv?: string[];
  optionalEnv?: string[];
  fetch?: { maxBatch: number; maxChars?: number };
  cost: { tier: 0 | 1 | 2; creditsPerCall: number | "unknown"; note?: string };
  usageApi?: UsageApiSpec;
}
```

解释性内容放在各 manifest 的文件头注释；类型只保留被消费的字段。`UsageApiSpec` 为 `balance` / `cost-ledger` 两种查询方式，定义见 `src/contract/capabilities/types.ts`。

### 5.2 完整声明（**4 家全部已实现，以代码为准**）

> 早期版本把四家的 manifest 全文抄在文档里，很快就与代码漂移（审计实测有 6 处不一致）。
> 现在这里只保留**差异摘要**，完整声明见 `src/contract/capabilities/*.ts`
> （由 `test/contract/matrix.test.ts` 保证"每个字段 × 每个引擎都有声明"）。

| | DeepSeek | Exa | Keenable | Tavily |
|---|---|---|---|---|
| 域名限定 | `query-syntax`（`site:`） | `native`（支持路径/通配） | `native-or-postfilter`（单站） | `native` |
| 排除域名 | `query-syntax`（`-site:`） | `native` | `translate`（仅域名） | `native` |
| 日期 | `query-syntax`（`after:`） | `native` ISO | `native`（支持相对简写） | `translate` + 伴生布尔 |
| 条数上限 | 50 | 100 | 50 | **20** |
| query 上限 | **128 字符** | — | — | — |
| 时间严格度 | soft | strict | strict | soft |
| 抓取批量 | **1** | 20 | 20（无 key 时 1） | 20 |

### 5.3 矩阵校验（测试断言用）

| 字段 | deepseek | tavily | exa | keenable |
|---|---|---|---|---|
| `query` | native | native | native | native |
| `limit` | native cap 50 | native cap **20** | native cap 100 | native cap 50 |
| `include_domains` | query-syntax | native cap 300 | native cap 1200 | native-or-postfilter cap 1 |
| `exclude_domains` | query-syntax | native cap 150 | native cap 1200 | translate（仅域名） |
| `published_after` | query-syntax | translate `startDate` | native | native |
| `published_before` | query-syntax | translate `endDate` | native | native |

统计（4 家）：**24 格 = 16 native + 4 query-syntax + 3 translate + 1 native-or-postfilter + 0 drop**。
逐家差异见各 manifest。关键分歧点：`include_domains` 是 `native`（Tavily/Exa）、
`native-or-postfilter`（Keenable 单站）还是 `query-syntax`（DeepSeek）；日期是结构化字段
（Tavily 需伴生布尔、Exa 原生 ISO、Keenable 原生支持相对简写）还是 query 操作符（DeepSeek）。

---

> **状态：已实现**（`src/contract/preflight.ts`）。工具层给出 `Invalid request:` + 逐条 `Fix`；
> `runSearch` 防御性抛出 `PreflightError`，任何绕过工具层的调用方同样被拦截。

## 6. 预检（`contract/preflight.ts`）

`preflightSearch(canonical, { now? })` 是纯函数，收集以下问题并一次性返回，每条都带 `reason` 与 `fix`：

1. 倒置时间窗（解析后 `published_after > published_before`）。
2. 时间边界无法解析（例如非法日历日期、超大相对量）。
3. 同一域名被 include 且被 exclude 完全覆盖（含子域被父域排除；`include a.com` + `exclude a.com/blog` 不算矛盾）。
4. 域名给了但解析不出来（`droppedDomains` 非空）。

工具层把问题渲染成 `Invalid request:` + 逐条 `Fix`；`runSearch` 防御性抛出 `PreflightError`，任何绕过工具层的调用方同样被拦截。`query` 非空/长度、`limit` 范围、域名数量由 schema 与工具层检查；引擎能力判断在 `compile` / router。

---

## 7. 编译（`contract/compile.ts`）

### 7.1 **两段式映射（对内一处修正）**

早期方案曾提出"把引擎客户端里的 `count → max_results` 这类字段映射上移到契约层"；核对后**不做**：

- `src/engines/*.ts` 已经把自己的入参归一化成稳定词汇（`count` / `includeDomains` / `startDate` / `publishedAfter`…），这层重命名是**模块私有的、无副作用的**，上移没有任何收益。
- 按 AGENTS.md 第 2 条（不得为当前任务修改其他模块内部实现），该留在 wrapper 内。

因此映射是两段：

```
canonical  ──①contract/manifest────────────────→  wrapper 入参（count/includeDomains/startDate…）
wrapper 入参 ──②src/engines/*.ts 私有─────────────→  各家 HTTP 字段（max_results/numResults…）
```

契约层只需要知道 ①。**`src/engines/*.ts` 一行不改。**

### 7.2 产物契约（已实现）

```ts
// src/contract/compile.ts
export interface CompiledRequest {
  providerId: ProviderId;
  native: Record<string, unknown>;             // 直接展开进 adapter，不含 signal
  postFilters: Array<{ field: CanonicalField; predicate: (url: string) => boolean; note: string }>;
  notes: DegradeNote[];                        // 结构化降级事实，文案见 notes.ts
  needsTimeBackstop: boolean;                  // dateFilter=soft 且有时间窗 且引擎返回发布日期
  timeWindow?: { after?: string; before?: string };  // 解析后的 YYYY-MM-DD，供兜底过滤
}

export type CompileResult =
  | { ok: true; request: CompiledRequest }
  | { ok: false; issues: CompileIssue[] };     // 约束违规

export function compile(manifest, q: CanonicalQuery, policy?: CompilePolicy): CompileResult;
```

> **与早期设计的偏差**：早期版本有 `FieldOutcome[]`（逐字段处理记录）与 `fingerprint`。
> 实现时两者都被替换掉了：
> - 逐字段记录没有消费者，改成 `notes: DegradeNote[]`（只保留**可渲染的降级事实**）；
> - `fingerprint` 移到 `router/cache.ts::cacheKey` —— 缓存键需要候选池、被闸引擎、时间窗与 `lang` 参与，那是路由层的知识，不是编译产物。

### 7.3 编译规则（通用算法）

```
1. 约束检查（manifest.constraints）：任一 violated 命中 → ok: false
2. 逐字段按 manifest.fields 的 kind 分支：
   native / native-or-postfilter → 可下推时写 native 字段；否则按能力加本地过滤或降级说明
   translate → native 字段；需要时记录降级 note
   query-syntax → 操作符写回 query；多站等不确定语义同时挂 postFilters
3. 写回 query 的操作符（含 lang: 支持检查）拼入最终 query；
   maxQueryChars 超限 → ok: false
4. 日期窗口：manifest.dateWindow 存在时按字段写入 start/end 与伴生布尔；
   否则按字段 support 走 query-syntax / native / translate
5. needsTimeBackstop = hasWindow && manifest.dateFilter === "soft" && manifest.returnsPublishedAt
```

当 `include_domains` 超过 `native-or-postfilter` 的下推上限时，原请求多取 `min(5, ceil(limit / 2))` 个候选，仍受引擎条数上限约束。不额外发送补候选请求，不放宽本地过滤，不改变融合后的输出 `limit`。仅裁掉候选余量时不报告 `limit-clamped`。

缓存键不在编译产物里，见 `router/cache.ts::cacheKey`。

### 7.4 时间兜底过滤（已实现：`router/search.ts::toAnsweredOutcome`）

| 情况 | 行为 |
|---|---|
| 有 `publishedAt`、来源 `structured`、在窗外 | **丢弃**，并记 `dropped N result(s) dated outside the requested window` |
| 有 `publishedAt`、来源 `structured`、在窗内 | 保留 |
| 有 `publishedAt`、来源 `estimated`（Tavily 的 `published_date` 是估计值） | **不用于过滤**（保留），记 `N result(s) have an estimated date and were not filtered` |
| **没有** `publishedAt` | 保留（缺元数据不代表不该出现） |
| `dateFilter: strict`（Keenable / Exa） | 不兜底（上游已过滤），`needsTimeBackstop=false` |

**日期可信度**（`Hit.publishedAtSource`）来自 free-search-mcp 的 `is_confident`/`trusted_date`：
只有结构化字段给出的日期才可用于硬过滤。用上游的估计值砍结果是"用一个猜测否定一个事实"。

**为什么必须按桶做**：RRF 没有"坏桶"概念，某家不受时间/站点限定的结果会通过"多引擎共识"被顶到高位。

理由：软过滤下丢掉"没有日期的好结果"比漏进几条旧的更伤体验；但必须让模型知道这个不确定性。

### 7.5 缓存 key（已实现：`router/cache.ts`）

键 = `JSON{ q, limit, include[], exclude[], window, lang[], pool[], gated[] }`，其中：

- `window` 是 `resolveDateBound()` 解析后的**天粒度**日期 —— 保证 `published_after: "7d"`
  跨天必然失效，同一天内又不会因"每分钟重新解析"而让缓存完全失效；
- `pool` 是本次候选集（`configuredProviders()` 排序后），`gated` 是当前被健康度闸门挡住的引擎；
- `lang` 是排序后的语言限定；
- TTL 由 `cacheTtlMs(canonical)` 给出：默认 5 分钟，**带时间窗时 60 秒**（新鲜度意图）；
- 只缓存有命中且没有 `partialFailures` 的调用；使用 backup 的结果也不写缓存。

---

## 8. 归一化与呈现（已实现）

### 8.1 三段管道与边界

```
wire format ──[适配器，逐家]──> RawHit ──[normalizeHits，唯一真源]──> Hit ──> 融合 ──> markdown
```

**为什么不能二选一**（"适配器内归一化" vs "中央模块解析原始 payload"）：

| 信息 | 只有谁能知道 | 归属 |
|---|---|---|
| 字段叫什么、嵌在哪层、缺失时谁兜底 | 适配器（wire format 是它独有的） | 适配器，一家一份 |
| URL 怎么归一化、日期怎么转 ISO、snippet 多长、非 http 丢不丢 | 与引擎无关 | `normalizeHits`，只有一份 |

纯前者 = 规则复制 N 份，且**漏一处的后果延迟到融合期才爆**（URL 归一化不一致 →
同一页面被当两条 → RRF 里占两个位置，共识信号失真），单引擎阶段永远发现不了。
纯后者 = 中央模块必须懂 N 种 wire format（`switch (provider)` 上帝模块），
且中间态只能退化成 `unknown`。

### 8.2 `normalizeHits` 的规则

```ts
export interface RawHit {          // 适配器输出：只做结构映射
  url: string;                     // 可能带 fragment / 跟踪参数 / 非 http 协议
  title?: string;
  snippet?: string;                // 可能含换行、markdown、超长
  publishedAt?: string;            // 各家格式不同
  publishedAtSource?: DateSource;  // 日期可信度由适配器判断
  nativeScore?: unknown;           // 只进 debug
}

export interface Hit {             // 统一形态
  url: string; title: string; snippet?: string; publishedAt?: string;
  publishedAtSource?: "structured" | "estimated";             // 时间兜底只信任 structured
  engines: string[];                                         // 共识归因
  debug?: { nativeScore?: unknown; publishedRaw?: string };   // 不进融合
}

export function normalizeHits(engine: string, raws: readonly RawHit[],
                              opts?: { maxSnippet?: number }): Hit[];
```

规则：

| 规则 | 实现要点 |
|---|---|
| 丢弃非 http(s) / 非法 URL | 解析失败即跳过，由"条数变少"体现，不抛错 |
| URL 归一化 | 去 fragment、去跟踪参数白名单（**保守**：`ref`/`source`/`id` 这类有真实语义的不删） |
| 标题回退 | 空标题回退为 URL；两者都空才丢 |
| 日期 → ISO | 统一成 `toISOString()` 形态；**无时区 datetime 显式按 UTC**（否则按本机时区解析，同一输入在不同机器上结果不同）；解析失败 → 不输出 + `debug.publishedRaw` |
| snippet | 折叠空白 + 截断到 `SNIPPET_MAX=300`（语义上限放这一层，因为它是"什么叫合格结果"的一部分） |
| `engines` | 由本层写入，适配器不写 |

**类型级不变量**：`Hit` 上没有 `score` 字段。想用原始分排序融合的代码在编译期就写不出来。
**幂等**：对已是 `Hit` 的输入再跑一遍，`url/title/snippet/publishedAt` 不变
（`engines`/`debug` 每次重建，不参与幂等）。

### 8.2b 编译与适配器（已实现，四家引擎）

"谁决定引擎特有参数"的落点：**不是模型，也不是适配器**。

```
模型 ──canonical 6 参数──> compile(manifest, canonical) ──native 参数──> adapter ──> RawHit[]
                              ↑ 确定性推导                    ↑ 只做字段翻译+调用+错误分类
```

| 角色 | 拥有 | 明确不做 |
|---|---|---|
| 模型 | canonical 6 参数 | 不知道引擎上限/配额/健康，也无从推导 `search_depth` 这类执行策略 |
| `capabilities/*.ts`（数据） | 支持什么、上限多少、严格度、成本 | 不决定"这次请求怎么办" |
| `compile()` | canonical + manifest → native 参数、postFilters、notes | 不做 IO、不认识 provider 名；时钟由 `policy.now` 注入 |
| `adapters/*.ts` | 字段收窄、调用上游、错误分类 | 不做决策、不做语义归一、不做降级策略 |

**失败模式的对照**：

| 错误做法 | 后果 |
|---|---|
| 适配器自己决定参数 | 它看不到预算/其它引擎/健康/query 语义 → 同一 canonical 请求在不同引擎上行为不可解释、无法复现 |
| 全在 router 里按 provider 写分支 | 能力知识被写死在流程里 → 选池无法提前知道"这家不支持多站"，只能靠 try/catch 事后发现 |
| 把独有参数塞进工具 schema | 模型无从填（`exa.category` / `tavily.topic` 无来源）；当前不暴露这些参数 |

**等价性证据**（离线，`globalThis.fetch` 打桩喂固定响应；HEAD 版本 vs 新版本对比）：

| 用例 | 断言 |
|---|---|
| limit 3 / limit 80（clamp） | 上游请求体逐字节一致、degraded 一致 |
| include 1 站带路径 / 2 站（postfilter） | 同上 |
| exclude 带路径（路径被忽略 + 报告） | 同上 |
| published_after 原样下推 | 同上 |
| 429 错误 | `partialFailures` 文案一致 |
| 中止 | 双方都抛 `AbortError`（stub 必须尊重 signal，否则该用例是空转） |

### 8.2c 接入第二家（Tavily）后新增的抽象

manifest 抽象在只有一家时无法证伪，接 Tavily 后新增以下声明。

| 新增 | 为什么必须进 manifest 而不是写进 compile |
|---|---|
| `dateWindow: { start, end, requiresFlag?, strictFlag? }` | Tavily 的日期过滤**不是单个字段**：`start_date` 还要配 `include_published_date`（否则结果里没有日期），严格过滤再要 `filter_by_published_date`。写成数据后 compile 无需 provider 分支 |
| `requiresEnv: string[]` | Tavily 必须有 `TAVILY_API_KEY`。缺 key 时该家**不进候选池**——这是安装配置事实，不是运行时降级，因此不写进 `degraded`（否则每次调用都在提醒模型"你没配 key"） |
| `optionalEnv: string[]` | Keenable 的 `KEENABLE_API_KEY` 是**可选**的：无 key 走公共档（按 IP 限流、fetch 只能 1 个 URL），有 key 走更高配额。它不能写进 `requiresEnv`（会把引擎踢出候选池），但必须可枚举，否则 `/web-access` 无法配置它 |

同时确认了不需要改的部分：`limit.cap`（Tavily 20 / Keenable 50）、`native` vs
`native-or-postfilter`（Tavily 可原生下推多站，Keenable 只能单站）都已在既有 `Support` 里。

**接入第 3/4 家（DeepSeek / Exa）又逼出两处**：

| 新增 | 为什么必须是 manifest 数据 |
|---|---|
| `limits.maxQueryChars` | DeepSeek 的 query 上限是 **128 字符**，而 schema 允许 512。直接透传会让上游抛 `invalid_parameter`（分类成 hard → 10 分钟熔断）。`compile` 现在提前判定：超长就**跳过这一家**并产出 `skipped` note，其它引擎照常服务 |
| `query-syntax` 分支的落地 | DeepSeek 没有结构化域名/日期参数，只能写回 `site:` / `-site:` / `after:` / `before:`。多站 `site:` 的 OR 语义未经证实 → **同时挂本地过滤兜底**，不靠操作符保证正确性 |

顺带修掉一个审计项：`compile` 返回 `ok:false`（约束违规 / query 超长）时，原先在
`buildPlans` 里被静默 `continue` —— 引擎凭空消失。现在产出 `skipped` note 并可见。

**一个真 bug（由断言抓出）**：`include_domains` 的 `native` 分支最初漏实现，
Tavily 收到空参数 → **站点约束静默丢失**（最坏的一类：结果看起来正常但不符合请求）。
修复同时加了不变量 I2 的运行时兜底：字段有值但没有任何处理方式时，
必须产出 `degraded: "${field} is not supported by ${id} and was dropped"`，
把"漏实现"从静默变成可见。

### 8.2d 融合（`contract/fusion.ts`，已实现）

- **加权 RRF**（k=60）：`score = Σ weight / (k + rank)`，只用排名，不做原始分加权。
- **去重身份键**：忽略 scheme / www / 端口 / fragment / 尾斜杠；**不**剥 query string、
  **不**折叠 ccTLD；URL 去重不做模糊匹配标题（另见下方同 host 标题近似去重）。
- **共识归因**：同一 URL 被多家命中时合并 `engines: [...]`，并保留信息量更大的
  snippet / 更早的 publishedAt；分数相同时按首次出现顺序，保证可复现。
- **标题去重**（借 free-search-mcp `dedup_by_title`，阈值 92 / rapidfuzz `token_set_ratio`）：
  三条判据缺一不可 —— 同 host；**两边都有数字且不相同时不合并**（`Python 3.13` vs `3.12`）；
  词集相似度 ≥ 92。去重必须在**切 `limit` 之前**，否则 top-N 内的重复会把条数挤少。
  实测判据不会误伤：`Getting Started | Tokio` vs `| Axum` = 87、`Releases` vs `Issues` = 83、
  `std::vec::Vec` vs `std::string::String` = 61（均保留）；同页不同标题 = 100（合并）。

### 8.2d-2 降级信息的类型化（`contract/notes.ts`，借 free-search-mcp `notes.rs`）

此前 `degraded` 由四个生产点各自拼字符串，同一份输出里出现三种句式：

```
include_domains has 2 sites; keenable accepts a single site, so results are filtered locally
keenable: local domain filter 3 results -> 2
limit clamped to 20 (tavily cap 20)
```

生产者只产出**结构化事实**，文案由 `renderNote()` 单点生成。`DegradeNote` 定义在
`src/contract/notes.ts`，当前包含 `limit-clamped`、`include-truncated`、`include-multi-site`、
`exclude-path-dropped`、`include-path-dropped`、`date-unparsed`、`field-dropped`、
`engine-warning`、`domain-filtered`、`time-dropped`、`time-estimated`、`benched`、
`skipped`、`fetch-dropped-urls`、`query-conflict`。统一渲染格式 `<engine>: <事实>`。

### 8.2e 路由层（`router/`，已实现，四家引擎）

```
router/types.ts    契约 + 域模型：Plan / Lane / LaneOutcome / SearchOutcome
router/search.ts   runSearch()：canonical → 缓存查询 → buildPlans → runAll → assembleOutcome → 写缓存
router/outcome.ts  assembleOutcome()：融合 + 聚合（hits/failures/degraded/enginesUsed 同处产出）
router/health.ts   引擎健康：限流 + 熔断合一（跳过而非排队）
router/cache.ts    进程内缓存（键含天粒度时间窗、候选池、被闸引擎与 lang）
```

**域模型（借 free-search-mcp 的 `Seat/Lane/Outcome`）**：`LaneOutcome` 区分
`answered / empty / failed / timed-out / benched`。少了这层，"引擎正常但没命中"
和"引擎坏了"会被压成同一个 `failed`，于是模型把"确实没有"当成"执行失败"而重试。

**结果聚合独立成模块（借 SearXNG 的 `ResultContainer`）**：失败、降级、参与方与结果
是同一种一等数据，同处产出。上一版把它们分散在编排里各自 push，已经造成过一次
`enginesUsed` 漏记 0 结果引擎的静默缺陷。

**健康度（借 SearXNG `SuspendedStatus` + free-search-mcp `EngineHealth`）**：
- 硬错误（key 失效/额度用尽）→ 一次上闸，10 分钟
- 限流 → 按 `Retry-After` 冷却（无则 60s）
- 软错误（超时/5xx/网络）→ 连续 2 次上闸，60s 起翻倍，上限 15 分钟，一次成功清零
- **被闸的引擎仍出现在输出里**（`degraded: "keenable: skipped (... retry in 60s)"`）
- **全部引擎都在冷却时按失败上报**，而不是"无结果，换个说法"——后者会误导模型重试

**缓存**：只缓存有结果且没有 `partialFailures` 的调用；使用 backup 的结果不写缓存；
TTL 默认 5 分钟，带时间窗时降到 60 秒；键含 `resolveDateBound()` 解析后的**天粒度**时间窗、
候选池、被闸引擎与 `lang`（避免 `7d` 跨天返回陈旧结果，也避免每分钟换键导致缓存全失效）。

**注册面预算**（借 pi-web-access 的 `tool-definition-size` 思路）：注册时计算
`{name, description, parameters}` 的字符数，按**工具名**记账，超 `SURFACE_BUDGET_CHARS = 3600`
直接抛错——扩展加载即失败。当前两个工具合计 1 965 字符（`web_search` 1 289 + `web_fetch` 676）。
按名覆盖，因此 `/reload` 重复注册是幂等的。

**不做**：对冲、令牌桶式全局节流、落盘缓存、熔断状态持久化、多 query 单次调用、引擎专属参数暴露。

### 8.2f 抓取（`web_fetch`，见文档 02）

搜索与抓取的**分层骨架相同、编排不同**：搜索是 fan-out + RRF（融合的是排名），
抓取是按 URL 的**阶梯 + first-success**（不存在"融合两段正文"）。因此复用
canonical / compile / adapters / notes / health / cache / tools 的骨架，
`router` 重写为 `router/fetch.ts`，呈现换成 4 种结果类型。

### 8.3 呈现层分离（`present/search-result.ts`）

`execute` 曾经同时做四件事：参数整理、调用、构造并二次改写 `details`、判定 `isError`。
后果不是"文件太长"，而是三条可验证的损失：

1. **返回路径靠 if/else 顺序表达**，还要在注释里画表格说明；新增路径没有编译期提醒。
2. **不可测**：判定埋在 99 行命令式代码里，只能靠 `pi -p` 端到端验证。
3. **顺序耦合**：`formatOutcome` 先算 `omitted`，再回头裁 `details.hits`（代码里写着"顺序不能换"）。

现在：

```ts
export type SearchToolResult =
  | { kind: "ok"; outcome } | { kind: "empty"; outcome } | { kind: "all-failed"; outcome }
  | { kind: "cancelled" } | { kind: "invalid"; message } | { kind: "error"; message };

export function classifyOutcome(o: SearchOutcome): SearchToolResult;          // isError 的唯一来源
export function renderSearchResult(r: SearchToolResult, opts):               // 纯函数
  { content: string; details: WebSearchDetails; isError: boolean };
```

**回归证据**（无测试框架时用等价的离线手段）：

| 检查 | 方法 | 结果 |
|---|---|---|
| 模型可见 schema/描述未变 | 用 `git worktree` 拉 HEAD 版本，两个版本各跑一次 `pi --mode json`，diff `toolsAdded` | 逐字节一致（复核方式：HEAD worktree vs 当前，diff `toolsAdded`） |
| 渲染层等价 | 从 HEAD 抽取旧的 `oneLine`/`formatOutcome`（TypeScript 原样，靠 node 类型擦除运行），与新渲染器在 5 个夹具上对比 | 逐字节一致（含预算截断 50→18 条） |
| 归一化规则 | 直接 import 纯函数，喂 5 条边界输入 | 3 条保留、非 http/非法 URL 丢弃、幂等成立 |

---

## 8.2g 路由策略：primary / backup 两段式

manifest 的 `role` 声明引擎的分层（默认 `primary`）：

| 角色 | 引擎 | 何时被调用 |
|---|---|---|
| `primary` | Keenable / Tavily / Exa | 正常参与 |
| `backup` | **DeepSeek**（按量计费） | **仅当 primary 全都不可用**（失败 / 被健康度闸门挡住 / 没配 key） |

**搜索**：primary 并行 fan-out（RRF 融合）；只有 `lanes` 里**没有任何一家能应答**
（`answered` 或 `empty` 都算能应答）时，才启用 backup 段。primary 正常但 0 命中时
**不**升级 —— 那是"确实没有"，花 backup 的钱也大概率一样。

**抓取**：阶梯 `keenable → tavily → exa → deepseek` 按级推进，backup 天然在最后一级；
每个 URL 只有前面全部失败才会轮到 DeepSeek。

**运行时上下文**：`runSearch(input, ctx, runtime)` 通过 `Runtime` 对象注入
`providers / health / searchCache / pageCache / clock / limiter`；`runFetch(input, ctx, runtime)`
通过 `FetchRuntime` 对象注入 `health / pageCache / deadlineMs / limiter / providers`。
默认实现指向现有单例；需要并行测试、多会话隔离或固定时钟时传第三个参数。

每 provider 的并发限制（`router/limiter.ts`）作用于搜索 fan-out 与抓取阶梯：同一家
最多 4 个并发请求，排队者被 deadline 砍掉时抛 `ProviderQueueAbortError`，**不记引擎
健康度**（本地背压不是引擎故障）。

两条配套规则（都有测试 `test/router/routing.test.ts`）：

- 用 backup 的结果**不写缓存**：那是降级产物，不该在 primary 恢复后顶替 5 分钟。
- backup 未被启用时，它的"被闸信息"不进输出（属噪音）。

## 9. 路由层如何消费契约层（概要，详见文档 02）

```ts
// 实际实现：router/search.ts::runSearch
const q = toCanonical(input);
const key = cacheKey(q, pool, runtime.clock(), gatedIds);
const cached = runtime.searchCache.get(key);
const { plans, benched } = buildPlans(q, pool, runtime.health);
const lanes = await runAll(plans, deadline, runtime.limiter, progress);
// 每桶在 toAnsweredOutcome 里做：normalizeHits → postFilters → 时间兜底（必须在融合前）
const outcome = assembleOutcome(q, [...benched, ...lanes], elapsed());
if (!usedBackup && outcome.hits.length > 0 && outcome.partialFailures.length === 0) {
  runtime.searchCache.set(key, outcome, cacheTtlMs(q));
}
```

健康度使用整家上闸（`health.gateFor`），`postFilters` 由 `compile` 产生并由路由在融合前执行。

**类型级约束**：`fusion(buckets: RawHit[][])` 的签名里没有 `filter` 概念，post-filter 只能在融合前做。这保证「RRF 不理解坏桶」那条结论不会被重构破坏。

---

## 10. 文件清单（**实际状态**）

```
src/
  engines/               ← wire 层：4 个引擎客户端（请求/校验/解析/错误对象）
    primitives.ts        共用原语：asString(trim) / asNumber / isRecord / redactSecret / retryAfterHeader
    deepseek.ts  exa.ts  keenable.ts  tavily.ts
                         provider 特有变体仍留在各家（Keenable 不 trim 的 asString、
                         宽容 Retry-After；Tavily 的 asNumberLike 与递归脱敏）

  adapters/              ← 映射层：native → RawHit / FetchedRaw + 该家错误分类
    types.ts             （共享）AdapterResult / AdapterFailure / FetchAdapterOutcome /
                         failAll / attributeToRequested / classifyPageFailure
    <engine>.search.ts   deepseek / exa / keenable / tavily
    <engine>.fetch.ts    同四家（复用同一家的 classifier）
    index.ts             ADAPTERS + ADAPTERS_FETCH + SEARCH_NATIVE_KEYS + FETCH_NATIVE_KEYS

  contract/              ← 语义层：与引擎无关的规则
    types.ts             Hit / RawHit / DateSource / FailureKind / PartialFailure
    canonical.ts         CanonicalQuery + toCanonical()（含操作符剥离与字段合并）
    parseQueryOperators.ts  操作符文法 + 剥离 + 冲突记录（纯函数）
    domains.ts           域名解析 / 序列化 / 匹配（保留 path、支持 *.）
    timeWindow.ts        resolveDateBound()：相对简写 + 开放日期 → 绝对日期
    preflight.ts         跨字段预检（倒置时间窗 / 域交叉 / 域名解析失败）
    compile.ts           canonical + manifest → CompiledRequest（native / postFilters / notes / timeWindow）
    normalize.ts         RawHit → Hit（URL / 日期 / snippet / 引擎归因）
    fusion.ts            加权 RRF（k=60）+ 标题去重（数字串守卫，阈值 92）
    notes.ts             DegradeNote 判别联合 + renderNote()（单点渲染）
    fetch.ts             web_fetch 的入参归一化（URL 校验/去重/max_chars 收敛/dropped 记录）
    search-display.ts    搜索公开展示数据类型 v1
    fetch-display.ts     抓取公开展示数据类型 v1
    capabilities/
      types.ts           Support（4 种）/ Constraint / CapabilityManifest
      deepseek.ts  exa.ts  keenable.ts  tavily.ts   四家的能力声明（含 role / fetch 段）
      index.ts           MANIFESTS + PROVIDER_IDS + configuredProviders()

  router/                ← 编排层
    search.ts            runSearch + buildPlans + runAll + toAnsweredOutcome
    search-progress.ts   搜索进度收集与只读观察
    fetch.ts             runFetch（按 URL 的阶梯）
    fetch-progress.ts    抓取进度收集与只读观察
    page-cache.ts        PageCache（抓取全文缓存；单独成文件以避免 runtime 循环依赖）
    runtime.ts           Runtime 上下文（providers/health/cache/clock/limiter）+ 默认单例
    limiter.ts           每 provider 并发限制（ProviderLimiter / ProviderQueueAbortError）
    outcome.ts           assembleOutcome（融合 + 聚合）
    health.ts            限流 + 熔断合一（内存态）
    cache.ts             进程内缓存（TTL 5min，带时间窗 60s）+ in-flight 合并
    deadline.ts          统一的截止时间（search 与 fetch 共用）
    types.ts             SearchInput / Plan / Lane / LaneOutcome / SearchOutcome / 观察上下文

  providers.ts           ← provider registry（manifest + adapters + native keys + 抓取阶梯来源）
  paths.ts               ← 扩展数据目录与旧文件迁移
  keys/                  ← key 文件解析/保存/加载与来源追踪
  usage/                 ← 额度/用量查询、快照、本地成本账本、会话统计、面板视图

  present/               ← 呈现层（纯函数，不依赖 Pi）
    search-result.ts     SearchToolResult（6 种）→ content + details + isError
    search-display.ts    搜索展示数据校验与默认文本
    fetch-result.ts      FetchOutcome（4 种）→ content + details + isError
    fetch-display.ts     抓取展示数据校验与默认文本

  tools/                 ← Pi 契约层
    web-search.ts        web_search：schema + 注册 + 薄适配 + 渲染
    web-fetch.ts         web_fetch：schema + 注册 + 薄适配 + 渲染
    surface-budget.ts    两个工具的注册面预算（合计 3600，按名记账幂等）
    argument-coercion.ts 字符串化数组还原

  commands/web-access.ts ← /web-access 面板（配置 + 用量）
  extensions/web-access.ts ← Pi 扩展入口
```


**状态：已建立**（`pnpm test`，零运行时依赖，用 Node 内置 `node --test` 直接跑 `.ts`）。

当前测试位于 `test/`：`contract/` 覆盖 canonical/compile/capabilities/fusion/normalize/preflight/timeWindow/fetch；
`adapters/` 覆盖错误分类与字段映射；`router/` 覆盖 search/fetch 编排、缓存、健康度、限流与进度观察；
`present/` 覆盖搜索/抓取结果与展示契约；`tools/` 覆盖工具注册面、参数与展示；`keys/`、`usage/`、`commands/` 覆盖配置与用量。

`pnpm run typecheck`（`tsc --noEmit`，strict + `noUncheckedIndexedAccess` + `noUnusedLocals/Parameters`）覆盖
`src/`、`test/`、`extensions/`、`.pi/`；`pnpm run check` 依次运行 typecheck、static check、test、docs check。

> 落地这套测试时立刻抓到一处潜伏缺陷：`resolveDateBound("2026-11-26 01:02:03")` 被
> `Date.parse` 按**本地时区**解释（同一输入在不同机器上得到不同时刻）。schema 的 pattern
> 挡住了这种写法，但 `compile()` 直接调用时可触发 —— 正是"没有测试就发现不了"的那类。

## 11. 测试方案（已落地）

`pnpm run check` 是四道闸门：

| 命令 | 作用 |
|---|---|
| `pnpm run typecheck` | `tsc --noEmit`（strict + `noUncheckedIndexedAccess` + `noUnusedLocals/Parameters`） |
| `pnpm run check:static` | `scripts/static-check.mjs`：相对导入路径、未声明依赖、未使用 import、分层规则 |
| `pnpm test` | `node --test`；`--import ./test/isolate-env.ts` 先清掉宿主环境里的 provider 凭据 |
| `pnpm run check:docs` | `scripts/check-docs.mjs`：扫"过期表述黑名单" + 文档/注释里引用的 `src/**` 路径是否真的存在 |

`check:docs` 存在的原因：重构目录或功能上线后，**代码能编译、测试能过，但文档和注释里的
话已经过期**——这类问题不会让任何东西变红，却会让下一个读者基于错误前提做决策
（审计中确实出现过"注释声称某功能未实现、实际早已实现"这类情况）。
某行若是故意引用旧名字讲历史，加注释 `docs-check-ignore` 即可豁免。


测试覆盖：

- **能力矩阵**：`CANONICAL_FIELDS × PROVIDERS` 每格都有 `Support`；manifest 与 adapter native keys 双向一致。
- **契约**：操作符文法/引号保护/幂等/冲突、时间窗口与时区、域名归一化、preflight、compile 映射与降级。
- **路由**：缓存/TTL/in-flight/并发限制/健康度、搜索与抓取编排、进度共享与取消。
- **呈现与展示**：搜索结果/抓取结果/输出预算/展示数据校验与旧版回退。
- **配置与用量**：key 文件解析/保存/加载/权限/迁移、用量查询/快照/成本账本/会话统计/面板。

当前 `compile` 约束：无 IO（时钟由 `policy.now` 注入）、不写 `undefined` native、不可下推字段写入 notes（如 `field-dropped`）、
`postFilters` 在融合前执行；`native` 键名由 `test/contract/native-keys.test.ts` 双向断言。

---

## 12. 实施状态

搜索、抓取、key 配置、用量面板与展示契约均已实现；四家引擎的搜索与抓取均已真实联网验证
（Keenable / Tavily / Exa / DeepSeek）。当前仓库已有 `package.json`、`tsconfig.json` 与
Node 内置 `node:test` 测试，检查命令为 `pnpm run check`。

---

## 13. 当前状态

| 项 | 状态 |
|---|---|
| 第 1.2 节的 schema 文案 | 已冻结并实现；注册面预算为合计 3600 字符 |
| 字段映射两段式（不在引擎客户端内移动映射） | 已执行，`src/engines/*.ts` 未改动逻辑（只换了目录） |
| `package.json` / `tsconfig.json` / 测试 | 已建立（node:test，无运行时依赖；`pnpm run check`） |
| `advanced` 逃生口 | 已决定不做；能力面只保留 6 个 canonical 字段 |
| 成本 tier | Keenable=0，Tavily/Exa/DeepSeek=1；creditsPerCall 以各 manifest 声明为准 |

---

## 14. 当前限制与风险

| 风险/限制 | 说明 | 当前处理 |
|---|---|---|
| `site:a OR site:b` 的 OR 语义未验证 | DeepSeek 对多站 `OR` 的支持未证实 | compile 在多站时同时挂本地 postfilter 兜底 |
| 4 家的 `publishedAt` 覆盖率未知 | 覆盖低时 `published_after` 的实际效果打折 | 时间兜底 + `time-estimated` / 无日期保留并上报 |
| Keenable 单站 vs 多站 | 多站只能本地过滤，保留率低 | 当前不按保留率剔除引擎 |
| 非 ASCII（IDN）域名 | `parseDomain` 只接受 ASCII，中文域名会被拒绝 | preflight 报错（`droppedDomains`）；不转 punycode |
| 相对时间 + 缓存 | `"7d"` 缓存跨天会返回陈旧结果 | `cacheKey` 含天粒度日期 + 带时间窗时 TTL 降到 60s |
| manifest 的 `native` 字段名 vs adapter 期望键 | 曾发生漂移 | `SEARCH_NATIVE_KEYS` / `FETCH_NATIVE_KEYS` 声明适配器实际读取的键，`test/contract/native-keys.test.ts` 双向断言 |
| 本地抽取（不依赖 provider 抓页） | 需要引入 readability/turndown 之类的运行时依赖 | 不做本地抽取（见文档 02 §11） |
| `native` 类型收敛（`Record<string, unknown>` / `as unknown as`） | `Plan` 非泛型，`as unknown as` 是索引联合类型的固有结果 | 当前保持现状；`test/contract/native-keys.test.ts` 守住键名集合 |
