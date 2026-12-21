/**
 * Exa 的能力声明 —— 纯数据。
 *
 * 它是四家里参数最全的：域名限定原生支持 **路径与 `*.` 通配**
 * （`supportsPathInDomain: true`），日期窗口也是原生结构化字段，因此不需要
 * query 语法、也不需要兜底过滤。
 *
 * 刻意不使用（记录在此避免被当成遗漏）：
 *   - `category`（company/people/news…）：只有它支持，且 `people` 是另一个索引。
 *     当前不暴露参数，因此不启用；仅暴露参数而不强制选池会让限定静默失效。
 *   - `type: lite`：成本策略，canonical 目前没有 quality 维度，留空走上游默认 `auto`。
 *   - `text` / `summary` / `highlights*`：正文与生成式摘要归 fetch 管道。
 *   - `objective`：应由 router 从会话上下文生成，不是模型填的字段。
 */

import type { CapabilityManifest } from "./types.ts";

export const exaManifest: CapabilityManifest = {
	id: "exa",
	label: "Exa",
	docsUrl: "https://dashboard.exa.ai/api-keys",
	fields: {
		query: { kind: "native", native: "query" },
		limit: { kind: "native", native: "count", cap: 100 },
		include_domains: { kind: "native", native: "includeDomains", cap: 1200 },
		exclude_domains: { kind: "native", native: "excludeDomains", cap: 1200 },
		published_after: { kind: "native", native: "startPublishedDate" },
		published_before: { kind: "native", native: "endPublishedDate" },
	},
	dateWindow: { start: "startPublishedDate", end: "endPublishedDate" },
	limits: { supportsPathInDomain: true, alwaysLocalDomainFilter: true },
	// 推下去即严格：Exa 原生按日期字段过滤
	dateFilter: "strict",
	returnsPublishedAt: true,
	constraints: [],
	requiresEnv: ["EXA_API_KEY"],
	fetch: { maxBatch: 20 },
	cost: { tier: 1, creditsPerCall: "unknown", note: "type=auto; text/summary cost extra" },
	// Exa 无可用的余额 API（需 service key）；但每次 /search 返回 costDollars，
	// 本地累计花费作为“自上次消耗”（仅统计本扩展调用）；$10/月免费额度用来画条。
	usageApi: { kind: "cost-ledger", allowance: { total: 10, unit: "USD" } },
};
