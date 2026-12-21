/**
 * DeepSeek 的能力声明 —— 纯数据。
 *
 * 与前两家的关键差异：**它没有结构化的域名/日期参数**，只能把限定写回 query
 * 字符串（`site:` / `-site:` / `after:` / `before:`）。因此四个字段都是
 * `query-syntax` 类型，`compile` 会把操作符拼进 `native.query`。
 *
 * 两个必须由 manifest 表达的硬约束：
 *   1. `maxQueryChars: 128` —— schema 允许 512，直接透传会让上游抛
 *      `invalid_parameter`（被分类成 hard → 10 分钟熔断）。`compile` 会提前判定并
 *      让这一家"本次跳过"，其它引擎照常服务。
 *   2. 多站 `site:` 的 OR 语义未经证实 → compile 额外挂本地过滤兜底。
 *
 * 刻意不使用：`oriQuestion` / `localization`（前者是 router 该生成的会话上下文，
 * 后者是安装级配置；都不是模型能填的），`needContent`（正文归 fetch 管道）。
 */

import type { CapabilityManifest } from "./types.ts";

export const deepseekManifest: CapabilityManifest = {
	id: "deepseek",
	label: "DeepSeek",
	docsUrl: "https://platform.deepseek.com/api_keys",
	// 收费：只在 primary 引擎全都不可用时才启用（见 router/search.ts 的两段式选池）
	role: "backup",
	fields: {
		query: { kind: "native", native: "query" },
		limit: { kind: "native", native: "count", cap: 50 },
		include_domains: { kind: "query-syntax" },
		exclude_domains: { kind: "query-syntax" },
		published_after: { kind: "query-syntax" },
		published_before: { kind: "query-syntax" },
	},
	limits: { supportsPathInDomain: false, maxQueryChars: 128 },
	// 服务端按 query 语法过滤，严格度无法验证 → 视为软过滤，路由层会做本地兜底
	dateFilter: "soft",
	// 只有它支持 lang:zh,en 这种 query 语法
	supportsQueryLang: true,
	returnsPublishedAt: true,
	constraints: [],
	requiresEnv: ["DEEPSEEK_API_KEY"],
	// 只支持单条 URL：阶梯会为它逐个调用
	fetch: { maxBatch: 1 },
	cost: { tier: 1, creditsPerCall: "unknown", note: "verify against the actual bill" },
	// 余额可查：面板打开时实时取（失败则回落“不可知”）；具体端点由 provider 在 usage/query.ts 映射
	usageApi: { kind: "balance" },
};
