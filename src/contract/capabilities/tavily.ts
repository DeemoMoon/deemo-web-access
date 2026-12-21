/**
 * Tavily 的能力声明 —— 纯数据。
 *
 * 与 Keenable 的差异正好把 manifest 抽象逼出来三件事：
 *   1. 日期过滤不是单字段：`start_date` 还得配 `include_published_date`
 *      （否则结果里没有日期），严格过滤还要 `filter_by_published_date`。
 *      → 抽象成 manifest 级的 `dateWindow`，而不是在 compile 里写 provider 分支。
 *   2. 单次上限只有 20（Keenable 是 50）→ `limit.cap` 已在 Support 里。
 *   3. 强制需要 API key → `requiresEnv`，缺失时不进候选池。
 *
 * 刻意**不使用**的原生能力（记录在此避免后人误以为是遗漏）：
 *   - `topic: general|news|finance`：canonical 没有 topic，且无法从 query 可靠推导
 *     （推断错了会静默改变结果集）；当前不暴露该参数。
 *   - `search_depth: basic|advanced`：属于成本策略，canonical 目前没有 quality 维度；
 *     留空 = 用上游默认 basic（1 credit）。
 *   - `include_raw_content` / `chunks_per_source` / `include_answer`：正文归 fetch 管道，
 *     生成式答案不属于 web_search 的契约。
 */

import type { CapabilityManifest } from "./types.ts";

export const tavilyManifest: CapabilityManifest = {
	id: "tavily",
	label: "Tavily",
	docsUrl: "https://app.tavily.com/home",
	fields: {
		query: { kind: "native", native: "query" },
		limit: { kind: "native", native: "count", cap: 20 },
		include_domains: { kind: "native", native: "includeDomains", cap: 300 },
		exclude_domains: { kind: "native", native: "excludeDomains", cap: 150 },
		// 日期窗口走 dateWindow 声明；这里标记为 translate，因为值需要从 canonical 的
		// 相对简写/ISO 形态转成 Tavily 接受的 YYYY-MM-DD（由 contract/timeWindow.ts 解析）。
		published_after: {
			kind: "translate",
			native: "startDate",
		},
		published_before: {
			kind: "translate",
			native: "endDate",
		},
	},
	dateWindow: {
		start: "startDate",
		end: "endDate",
		requiresFlag: "includePublishedDate",
		strictFlag: "filterByPublishedDate",
	},
	limits: { supportsPathInDomain: false },
	// 默认不严格：`filter_by_published_date` 会砍掉没有发布日期的页面，
	// 对"查某个技术当前情况"是灾难。严格模式由 policy 决定。
	dateFilter: "soft",
	returnsPublishedAt: true,
	constraints: [],
	requiresEnv: ["TAVILY_API_KEY"],
	fetch: { maxBatch: 20 },
	cost: { tier: 1, creditsPerCall: 1, note: "search_depth=advanced costs 2 credits" },
	// 额度可查：GET /usage（Bearer）→ account.plan_usage / plan_limit（无则 key.usage / limit）
	usageApi: { kind: "balance" },
};
