/**
 * Keenable 的能力声明 —— 纯数据。
 *
 * 这里只回答"Keenable 是什么样"，不回答"这次请求该怎么办"。所有映射细节来自
 * `src/engines/keenable.ts` 的 options 注释（实测口径），不是猜的。
 *
 * 校准记录（2026-11，来自 wrapper 的接口注释与实测）：
 *   - `count`        1–50
 *   - `site`         **单站**，支持 `host/path` 与子域
 *   - `excludeDomains` 最多 1000，**只接受域名**（路径无意义）
 *   - `publishedAfter/Before` 接受 `YYYY-MM-DD` / ISO / 相对简写 `"7d"`，且设了就
 *                     **排除无发布日期的页面**（原生严格）
 *   - 无 key 走 public 档，按 IP 限流
 */

import type { CapabilityManifest } from "./types.ts";

export const keenableManifest: CapabilityManifest = {
	id: "keenable",
	label: "Keenable",
	// 创建 key 的控制台；文档页是 https://docs.keenable.ai/api-keys
	docsUrl: "https://app.keenable.ai/console",
	fields: {
		query: { kind: "native", native: "query" },
		limit: { kind: "native", native: "count", cap: 50 },
		// 只支持单站：1 个可下推，多个只能拉回本地过滤（保留率可能很低）
		include_domains: { kind: "native-or-postfilter", native: "site", cap: 1 },
		// 原生支持，但只接受域名 —— 带路径的限定会被降级为"忽略路径"
		exclude_domains: {
			kind: "translate",
			native: "excludeDomains",
		},
		// 原生支持日期窗口（含相对简写），且是严格过滤
		published_after: { kind: "native", native: "publishedAfter" },
		published_before: { kind: "native", native: "publishedBefore" },
	},
	limits: { supportsPathInDomain: true },
	dateFilter: "strict",
	returnsPublishedAt: true,
	constraints: [
		{
			id: "include.multi-site",
			reason: "keenable accepts a single site; multiple sites cannot be pushed down",
			fix: "reduce include_domains to one site, or accept local filtering of the results",
			// 不违规：多站是"可降级"而非"不可执行"。留作 router 决定是否剔除该引擎
			violated: () => false,
		},
	],
	// **可选**：无 key 走 /v1/search/public（按 IP 限流、fetch 只能 1 个 URL）；
	// 有 key 走 /v1/search（更高配额、批量 fetch）。因此不像 Tavily 那样写 requiresEnv。
	optionalEnv: ["KEENABLE_API_KEY"],
	fetch: { maxBatch: 20, maxChars: 50_000 },
	cost: { tier: 0, creditsPerCall: 0, note: "public tier is rate limited per IP" },
	// 余额可查：GET /v1/billing（X-API-Key）→ account.balance.available（只给余额）
	// 用量可查：GET /v1/usage → 本月请求数；免费额度 100k 请求/月用来画进度条。
	usageApi: { kind: "balance", allowance: { total: 100000, unit: "req" } },
};
