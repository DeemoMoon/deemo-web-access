# 设计文档 02：web_fetch（provider 阶梯版）

> 状态：**已实现**（`pnpm test` 覆盖）。对外展示数据契约见 [设计文档 05](./05-fetch-display-contract.md)。
>
> 实施结果：`web_fetch` 工具面 **676 字符**（`web_search` 1 289，合计 1 965 / 预算 3 600；实测值由
> `test/tools/surface-budget.test.ts` 断言）；
> 真实联网验证：`web_fetch https://example.com` → `# Example Domain`，Keenable 供源，156 字符。
>
> 与设计的偏差（都更保守，不是放宽）：
> - 阶梯按"级"推进的实现里，每级一次取 `min(pending, manifest.fetch.maxBatch)` 个 URL；
>   Keenable 无 key 时 **在适配器内部**再按 1 个分块（wrapper 的限制），阶梯无感。
> - Exa 不回报原文长度，`truncated` 用它"是否顶到 textMaxCharacters"近似。
> - Tavily 的正文 wire 字段是 `raw_content`（wrapper 映射成 content），适配器按 wrapper 契约取值。
> 已定决策（不再讨论）：
> - **D1** 纯 provider（零运行时依赖、**不引入本地抽取**，因此**不做 SSRF**：抓取发生在 provider 网络）。
>   2026-11 复核后确认：不做本地抽取是**最终决定**，不是暂缓。
> - **D2** 支持 `urls[]` 批量，上限 10
> - **D3** 截断用 `max_chars` + 明确提示 + **缓存回取**（同 URL 带更大 `max_chars`，缓存满足本次请求时不重复抓取）；不做 offset 分页
> - 不接入 Firecrawl 等第三方抽取服务；不抄 `find_tools`/异步 job/分页指针那一套

---

## 1. 与 web_search 的关系：**骨架照抄，编排换掉**

| 层 | web_search | web_fetch | 复用程度 |
|---|---|---|---|
| `contract/canonical` | 6 字段 → `CanonicalQuery` | `FetchInput` → `FetchRequest` | 形状相同，字段全新 |
| `contract/compile` | manifest → 原生参数 | 只有 `maxChars` 一项，**在 `router/fetch.ts` 就地拼** | 结构相同；抓取的字段映射太薄，复用 compile 不产生价值 |
| `adapters/*` | 结构映射 + 调用 + 错误分类 | 同 | **直接复用骨架** |
| `router` | fan-out + **RRF 融合** | **按 URL 的阶梯 + first-success** | **必须重写** |
| `router/health` | 按引擎闸门 | 同 | **原样复用** |
| `router/cache` / `page-cache` | 搜索缓存 `SearchCache` | 独立 `PageCache`，按 URL 缓存全文，TTL 6h | 独立实现 |
| `contract/notes` | 结构化降级事实 | fetch 使用 `benched` / `fetch-dropped-urls`，批次 note 直接进 `degraded` | **复用渲染** |
| `present` | 6 种结果类型 | 4 种（见 §5） | 复用结构 |
| `tools` | schema + 预算守卫 + 薄 execute | 同 | **直接复用** |

**抓取侧的三处上限声明**（刻意记下来，避免后人以为是遗漏）：`manifest.fetch.maxBatch`、
各 adapter 的 `*_FETCH_MAX_BATCH`、引擎的 `MAX_EXTRACT_URLS` / `MAX_CONTENTS_URLS`。
它们之间的一致性由 `test/contract/limits.test.ts` 钉住（改一处漏改另一处会红），
不靠"读到文档就知道"。

**为什么编排不能照抄**：搜索是"同一问题问多家 → 融合排序"，融合的对象是**排名**；抓取是"同一份正文按代价依次试 → 谁先成功用谁的"，**不存在把两段正文融合**这回事。

---

## 2. 对外契约（3 个参数）

```ts
const PARAMS = Type.Object({
  url: Type.Optional(Type.String({
    description: "A single HTTP or HTTPS URL.",
  })),
  urls: Type.Optional(Type.Array(Type.String(), {
    maxItems: 10,
    description: "HTTP or HTTPS URLs to read (up to 10).",
  })),
  max_chars: Type.Optional(Type.Integer({
    minimum: 1000, maximum: 200_000, default: 20_000,
    description: "Maximum characters per page (default: 20000).",
  })),
});
```

设计取舍：

| 决定 | 理由 |
|---|---|
| `url` 与 `urls` 并存 | 单 URL 是最常见形态，模型会自然写 `url`。两者在 `toFetchRequest` 里**折叠成同一个列表**，只有一个归一化路径（不是两条语义通道）。 |
| **不暴露** `format` | 正文格式由引擎决定，可能是 Markdown 或纯文本，不承诺统一格式。 |
| **不暴露** `only_main_content` / `include_links` / `wait_for` | 分别是 provider 默认值、我们的需求面外、需要浏览器 |
| `max_chars` 有上限 200k | 防止模型一次要 2MB；同时是缓存全文的上限 |

工具描述（模型可见，英文）：

```text
Read web pages by URL. Returns extracted text (Markdown or plain text), with titles and final URLs when available. Use web_search to find URLs. Failures are reported per URL. For truncated text, follow the tool's continuation hint. Request omitted pages separately.
```

---

## 3. Canonical 与编译

```ts
export interface FetchInput { url?: string; urls?: string[]; max_chars?: number }

export interface FetchRequest {
  urls: string[];      // 已归一化：绝对 URL、去 fragment、去重、保序
  maxChars: number;    // 已 clamp 到 [1000, 200000]，默认 20000
  dropped: string[];   // 被丢弃的非法/不可用 URL，由路由上报到 degraded
}

export function toFetchRequest(input: FetchInput): { ok: true; request: FetchRequest } | { ok: false; reason: string; fix: string };
```

归一化规则：
- 只接受 `http(s)`；`mailto:` / `javascript:` / 相对路径 → 拒绝并给出 fix
- 去 fragment（`#...` 不参与请求）；保留 query（它是页面的一部分）
- 去重（同一 URL 只抓一次）
- 数量 1..10；为空 → `fix: "pass url or urls"`

manifest 新增能力段：

```ts
fetch?: {
  /** 单次调用能接受多少个 URL（DeepSeek 是 1） */
  maxBatch: number;
  /** provider 自己的字符上限（我们传更大的 max_chars 时按它收敛） */
  maxChars?: number;
};
```

| 引擎 | maxBatch | maxChars | 其他 |
|---|---|---|---|
| Keenable | 20（无 key 时 **1**） | 50 000 | 逐页 error 对象、`truncated`/`totalChars`/`stale` |
| Tavily | 20 | — | `extractDepth` 影响成本与速度 |
| Exa | 20 | — | 只请求 `text`（`highlights: false`）；不再同时买两种视图 |
| DeepSeek | **1** | — | 只返回 markdown |

---

## 4. 阶梯策略（`router/fetch.ts`）

### 4.1 数据模型：**按 URL 聚合**，不是按引擎

搜索的失败是"这家引擎挂了"，抓取的失败是"**这个 URL 抓不到**"——同一个 URL 可能被
A 家拒绝、被 B 家取到。所以 `SearchOutcome` 装不下，必须是 per-URL 结构（实现见
`src/router/fetch.ts`）：

```ts
export type AttemptEngine = ProviderId | "cache";   // 缓存不是引擎，单独列出
export interface FetchAttempt { engine: AttemptEngine; result: "ok" | "failed" | "skipped"; reason?: string }

export interface FetchedPageResult {
  url: string;                 // **请求时**的 URL（provider 可能重定向，最终地址进 finalUrl）
  content?: string;
  finalUrl?: string;
  title?: string;
  publishedAt?: string;
  truncated?: boolean;
  totalChars?: number;
  engine?: ProviderId;
  cached?: boolean;
  /** true = 已是该 provider 能给的上限（再调更大 max_chars 也不会有更多） */
  cappedByProvider?: boolean;
  reason?: string;             // 失败原因（成功时缺省）
  attempts: FetchAttempt[];    // 完整阶梯轨迹，供排障与"哪家更靠谱"分析
}

export interface FetchOutcome {
  pages: FetchedPageResult[];  // 与去重后的请求顺序一致
  degraded: string[];
  elapsedMs: number;
  invalid?: { reason: string; fix: string };   // 参数问题：整次调用没有执行
}
```

> 早期设计里的 `FetchStatus` 判别联合没有落地：实际用**扁平结构 + 可选字段**，
> 因为 `present` 只需要"有没有 content / 有没有 reason"两件事。

### 4.2 阶梯：**按级推进（level-major）**，不是逐个 URL 爬阶梯

```
第 1 级  Keenable（免费档，role=primary）
第 2 级  Tavily（primary）
第 3 级  Exa（primary）
第 4 级  DeepSeek（role=backup：按量计费，只有前三级的 URL 全失败才轮到）
```

阶梯顺序是**策略**：每家在 `src/providers.ts` 的 registry 里声明 `fetchPriority`，
`FETCH_LADDER` 由 registry 派生（primary 按 priority 升序 → backup 按 priority 升序）。
`test/router/routing.test.ts` 断言派生结果与各 manifest 的 `role` 一致 —— 加了引擎却忘了排序会立刻红灯。

为什么按级而不是按 URL：批量端点一次能处理 20 个 URL，逐个 URL 走完 4 级会产生 4N 次调用；按级推进是**最多 4 次**（每级按 `maxBatch` 切块）。

规则：

1. **健康度闸门**（复用 `router/health.ts`）：闸门打开的引擎跳过，写入 degraded（"keenable: skipped (rate limit, retry in 60s)"），但**不阻断**该 URL 继续走下一级。
2. **每个 URL 在每个 primary 级最多试一次**（3 个 primary = 最多 3 次）：避免"4 家全试一遍"最坏情况；
   backup（DeepSeek）**不计入这个上限**，它只在前三级全失败后出场一次。
3. **失败分类驱动重试**：`hard`（403/404/付费墙/凭据）**不再往下一级**（换家也大概率失败，且会多花钱）；`soft`（超时/5xx）继续下一级。
4. **级内串行分块**：每级反复取 `min(pending, manifest.fetch.maxBatch)`，直到该级没有待处理 URL
   （`maxBatch=1` 的 DeepSeek 因此不会漏掉第二个 URL）。级间也串行。**没有并行**。
   级内维护 `attemptedHere`：软失败的 URL 留在 pending 等下一级，但**不会**被本级重新组批
   （否则混合成功/失败批次里每个软失败 URL 会被同一家多打一次，多付一次钱 —— 审计 C1）。
5. **总 deadline 15s**（抓取比搜索慢）：超时的 URL 最终记为失败页，原因包含 `timed out after ...ms`。

### 4.3 与搜索共享的部分

- `engineHealth`：成功清零、失败按 kind 记账（与搜索同一套闸门）
- `PageCache`：抓取专用的全文缓存（见 §6）
- `notes.ts`：只加新 code，`renderNote` 不重写

---

## 5. 呈现层（`present/fetch-result.ts`）

4 种结果类型：

| kind | 触发 | content | isError |
|---|---|---|---|
| `ok` | 至少一页有正文 | 每页一段：标题 / 最终 URL / 正文 / 截断说明 | false |
| `partial` | 有的成功有的失败 | 成功页正文 + 末尾 `Failed: <url> (reason)` | false |
| `all-failed` | 全部失败 | 逐 URL 原因 + 下一步建议 | **true** |
| `invalid` | 参数问题（非 http / 超过 10 个 / 空） | 可执行提示 | **true** |

输出形态（单页）：

```markdown
# <title>
<finalUrl>
<markdown 正文, 截断到 max_chars>

Fetched by: keenable
Truncated: 20000 of 24000 chars — call web_fetch again with max_chars=24000 to read the full fetched text if the cached copy is still available.
```

> 只在输出时截断的全文，按实际正文长度建议续读，不把上次向 provider 请求的字符数（`cachedChars`）当作全文长度。
> 上游残页如果还有未展示的正文，先给可复用的续读长度；正文已全部展示但仍可重抓时，建议超过原请求量的 `max_chars` 并明确说明会再次抓取。达到 provider 上限则不再建议重抓。
> 无法确认正文完整、且没有有效的整数 `totalChars` 时，显示已获取长度的下界（如 `51234+`）；重抓建议的 `max_chars` 向上取整并受工具上限约束。

多页之间用 `\n\n---\n\n` 分隔，与 `web_search` 一致。

**输出预算**：单页 `max_chars` 是**每页**上限，另有**总预算 30 000 字符**。总预算只约束**后续页**：第一页始终按 `max_chars` 给足（否则 `max_chars > 30 000` 时唯一一页会被整页省略，抓取成功却零正文）。后续页装不下时省略并报 `pages omitted`；`details.pages[]` 对这些页不再携带正文，保持与实际输出一致。

---

## 6. 缓存（`PageCache`）

| 项 | 取值 | 理由 |
|---|---|---|
| 键 | `url`（去 fragment、小写 host） | 缓存仍有效，且已取得全文、已到 provider 上限或 `fetchedMaxChars ≥ 本次 max_chars` 时命中；否则重抓 |
| 每次请求的字符数 | `min(max(max_chars, 50 000), manifest.fetch.maxChars)` | 按 URL 计价 → 一次多拿点；但不能超过该家自己的上限 |
| 到顶标记 | `cappedByProvider` | provider 给不出更多时只提示续读尚未展示的已有正文，不建议为此重抓 |
| 存什么 | 全文与展示元数据（title/finalUrl/publishedAt/truncated/totalChars）、`fetchedMaxChars`、`exhausted` | 供缓存回取与截断提示 |
| TTL | 6 小时 | 页面比搜索结果稳定；新闻类靠 `publishedAt` 提示新鲜度 |
| 不缓存 | 失败、空内容 | 瞬时失败不该被放大 |

---

## 7. 降级文案（实际实现）

抓取的降级走 `contract/notes.ts` 的渲染：

| code/来源 | 渲染 |
|---|---|
| `benched` | `<engine>: skipped (<reason>, retry in <t>)` |
| `fetch-dropped-urls` | `<n> URL(s) were not usable and were skipped: <sample>` |
| Exa 批次无法归因的 note | 适配器产出的 `exa: ...` 字符串直接进入 `degraded` |

截断提示在 `present/fetch-result.ts` 里按页面生成（它需要 `totalChars` 与建议值），逐页失败走 `Failed:` 列表而不是 note。

## 8. 工具面预算

当前 `web_search` 1 289 字符，`web_fetch` 实测 676（合计 1 965 / 预算 3 600）。

`SURFACE_BUDGET_CHARS = 3 600` 是整个扩展的合计预算；两个工具各自注册时按工具名累加校验，超了在加载时抛错，`/reload` 重复注册同名工具不会累加。

---

## 9. 测试清单（当前测试位于 `test/contract/fetch.test.ts`、`test/router/fetch.test.ts`、`test/router/fetch-progress.test.ts`、`test/present/fetch-render.test.ts`、`test/present/fetch-display.test.ts`、`test/tools/fetch-display.test.ts` 及审计测试）

| 类别 | 用例 |
|---|---|
| 归一化 | 非 http 拒绝并给 fix；去 fragment；去重保序；空输入；>10 个拒绝 |
| 阶梯 | 第 1 级 403（hard）→ **不再往下一级**；第 1 级 5xx（soft）→ 第 2 级成功；`attempts` 轨迹完整 |
| 批量 | 3 个 URL 在第 1 级批量失败 → 第 2 级批量成功（调用次数 = 2，不是 6） |
| 逐 URL 隔离 | A 成功 + B 404 → 1 页 ok + 1 页 failed |
| 健康度 | 闸门打开的引擎被跳过且上报，其余仍推进 |
| 截断 | `max_chars` 生效 + `Truncated: N of M` 提示；总预算 30k 只省略后续页（第一页不受限）+ `omitted` |
| 缓存回取 | 同 URL 带更大 `max_chars` → **不发新请求**、返回完整正文（前提：新的 `max_chars` 不超过上次实际请求的字符数；否则重抓一次，且提示会说清楚） |
| 缓存策略 | 失败/空内容不入缓存；TTL 到期失效 |
| 预算 | 两个工具的注册面合计 ≤3600；超了加载抛错 |
| 呈现 | `ok`/`partial`/`all-failed`/`invalid` 四种形态；`all-failed` 才是 `isError` |

---

## 10. 实现文件

当前实现文件如下：

```
src/engines/{keenable,tavily,exa,deepseek}.ts   wire 层（既有客户端，fetch 端点在这里）
src/contract/fetch.ts              toFetchRequest / normalizeUrl / clampMaxChars
src/adapters/types.ts              （共享）FetchedRaw / FetchAdapterOutcome / failAll / attributeToRequested
src/adapters/{keenable,tavily,exa,deepseek}.fetch.ts
src/adapters/index.ts              ADAPTERS_FETCH + FETCH_NATIVE_KEYS（与搜索注册表同文件）
src/router/fetch.ts                runFetch（阶梯）
src/router/page-cache.ts           PageCache（抓取全文缓存）
src/router/fetch-progress.ts       抓取进度收集与只读观察
src/contract/fetch-display.ts      公开抓取展示数据类型 v1
src/present/fetch-result.ts        classifyFetch / renderFetchResult
src/present/fetch-display.ts       公开数据校验与默认文本展示
src/tools/web-fetch.ts             schema + 薄适配 + TUI 渲染
src/tools/surface-budget.ts        合计 3600 字符的注册面预算（两个工具共用）
```

---

## 11. 已知风险

| 风险 | 缓解 |
|---|---|
| provider 抽取质量差异大（同一页面 Exa 给纯文本、Keenable 给 markdown） | 阶梯固定顺序，不混合；`engine` 字段如实标注 |
| 部分站点对 provider 全面拒绝（付费墙/Cloudflare） | 逐 URL 报失败原因（`Failed: <url> (reason)`），并提示该页需要人工/浏览器。**这是纯 provider 方案的固有边界**：不做本地抽取就没有第二套抓取路径 |
| 一次抓 10 页 × 20k 字符可能撑爆上下文 | 总预算 30k + 逐页截断 + `omitted` 提示；`details` 只保留展示层长度 |
| DeepSeek 只支持单条，批量时会变成 N 次调用 | 它排在阶梯最后一级，通常到不了；到不了就不花钱 |

---

## 12. 真实联网验证记录（2026-11-27）

密钥来自 agent 数据目录的 `web-access-data/web-access.env`（由 `/web-access` 管理，权限 `0600`，不入库）。

### 12.1 逐家结果（DeepSeek 换 key 后复测：**四家全通**）

| 引擎 | 搜索 | 抓取 | 搜索耗时 | 抓取耗时 |
|---|---|---|---|---|
| Keenable | ✅ 5 条 | ✅ 156 字符 | 837ms | 591ms |
| Tavily | ✅ 5 条 | ✅ 958 字符 | 1831ms | 643ms |
| Exa | ✅ 5 条 | ✅ 172 字符 | **2237ms** | 271ms |
| DeepSeek | ✅ 5 条 | ✅ 916 字符 | 561ms | 775ms |

> 第一把 DeepSeek key 被服务端拒绝（`401 Authentication Fails ... is invalid`）；
> 当时我们的分类正确给出 `hard` 并如实上报 —— 这本身也验证了分类链路。
> 换 key 后搜索与抓取均正常。

### 12.2 编排行为

```
runSearch 四家:   5049ms | 参与 deepseek,exa,keenable,tavily | 命中 10 | 失败 无
  首条命中：[deepseek+exa+keenable+tavily] 四引擎共识 → RRF 生效
runSearch 带操作符: 2564ms | 四家参与 | 命中 5 | 域名分布: tokio.rs（site: 生效）
  降级：tavily: 3 result(s) have an estimated date and were not filtered（估计日期不参与硬过滤）
runFetch 两页:     745ms | 2/2 成功 | 轨迹 keenable:ok（阶梯第一级即成功）
缓存回取:          0ms | cached=true（0 次上游调用）
```

### 12.2b 阶梯逐级真实验证（依次闸掉前面的引擎）

| 可用引擎 | 耗时 | 结果 | 轨迹 |
|---|---|---|---|
| 四家全开 | 745ms | keenable / 156 + 868 字符 | `keenable:ok` ×2 |
| 闸掉 keenable | 1789ms | tavily / 958 + 1001 字符 | `keenable:skipped → tavily:ok` |
| 再闸掉 tavily | 809ms | exa / 172 + 699 字符 | `… → exa:ok` |
| 再闸掉 exa | 348ms | deepseek / 916 + 641 字符 | `… → deepseek:ok` |

被闸的引擎如实出现在 `degraded`（`keenable: skipped (test gate, retry in 10m)`），且不阻断后续级别。

### 12.3 抓取质量差异（同一页面 example.com）

| 引擎 | 字符数 |
|---|---|
| Keenable | 156 |
| Exa | 172 |
| **Tavily** | **958** |
| DeepSeek | 916 |

Tavily / DeepSeek 抽取更完整；Keenable 免费且最快，排第一是为了省钱。
需要更完整正文时增大 `max_chars` 即可（不会换引擎）。

### 12.4 真实验证抓到的两个 bug（均已修）

**① 重定向归因错误**：Keenable 对 `https://www.rust-lang.org/` 返回
`https://rust-lang.org/`，适配器把 provider 返回的 URL 当作结果键 → 该页被丢弃、
下一级又抓一次（1638ms → 460ms）、轨迹撒谎。
修法：`attributeToRequested()`（精确 URL → 身份键），一律用**请求时的 URL** 作键，provider 地址进 `finalUrl`。

**② `maxBatch=1` 的引擎只能处理第一个 URL**：阶梯每级只取一次
`min(pending, maxBatch)`，DeepSeek 的 `maxBatch` 是 1 → 第二个 URL 被静默漏到
"没有引擎能抓"。修复：一级内**反复取块**直到该级没有待处理 URL（并加了"无进展即跳出"防死循环）。
这个 bug 只有在"前面三家都不可用"时才会暴露 —— 离线单测也补上了这条用例。


---

## 13. 审计修复记录（第二轮，外部审计）

外部审计在抓取链路上发现 5 处"文档说已实现、实际没生效"，均已修复并补测试：

| 项 | 修复 |
|---|---|
| 缓存截断语义是假承诺 | `PageCache` 记录 `fetchedMaxChars`，命中需"缓存够大"；命中时带 `truncated`；请求下限 50k |
| `engineFailure` 被丢弃 → 抓取永不熔断 | 四个 adapter 的 catch 整包返回（含 `engineFailure`） |
| `AbortError` 逃逸 → Esc/超时变成工具错误 | `runFetch` 包住 adapter 调用；deadline 可注入；工具层补 `Cancelled.` 分支 |
| `maxBatch=1` 的引擎只处理第一个 URL | 级内 `while` 反复取块，直到该级没有待处理 URL |
| 位置兜底把正文挂错 URL | 删除位置兜底，只按精确 URL / 身份键匹配 |
