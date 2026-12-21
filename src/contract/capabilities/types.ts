/**
 * 能力声明的类型 —— `CapabilityManifest` 是**数据**，不是代码分支。
 *
 * 为什么必须是数据（而不是"每个适配器自己决定"）：
 *   路由层要做"选池"决策，而选池的前提是**事先**知道每家能吃什么。如果这些知识
 *   藏在适配器的函数体里，路由层就只能靠 try/catch 事后发现 —— 那时的代价是
 *   一次无效调用 + 一份 credit。所以声明必须可读、可枚举、可测试。
 *
 * 判据：manifest 里只放"这家引擎是什么样"，不放"这次请求该怎么办"。
 * 后者属于 `compile()`（给定 canonical + manifest + policy，唯一确定）。
 */

import type { CanonicalQuery } from "../canonical.ts";

/**
 * 引擎 id —— 从注册表 `MANIFESTS` 的**键**派生（见 `./index.ts`），不再手写联合类型。
 * 这里只做类型转出，运行时不引入任何东西（纯类型）。
 */
export type { ProviderId } from "./index.ts";

/** 额度/用量查询方式。 */
export type UsageApiSpec =
	/** 实时查引擎余额/用量 API（权威，覆盖组织全量）；`allowance` 为可画条的总量。 */
	| { kind: "balance"; allowance?: { total: number; unit: string } }
	/** 引擎只回报每次调用成本：本地累计，用作“自上次消耗”（如 Exa）；`allowance` 同左。 */
	| { kind: "cost-ledger"; allowance?: { total: number; unit: string } };

/** canonical 字段名（与冻结的 6 参数一一对应）。 */
export type CanonicalField =
	| "query"
	| "limit"
	| "include_domains"
	| "exclude_domains"
	| "published_after"
	| "published_before";

/**
 * 一个 canonical 字段在某家引擎上的处理方式。四选一，必须显式声明。
 *
 * 加 `native-or-postfilter` 是因为真实世界存在"单个值能下推、多个值只能本地过滤"
 * 的字段（Keenable 的 `site` 只接受单站）。把它拆成两个 kind 会逼调用方写分支，
 * 合并成 `native` 又会隐藏"多值时会降级"这个事实。
 */
export type Support =
	/** 直接映射到同名/异名原生字段。`cap` 是这家能吃的上限。 */
	| { kind: "native"; native: string; cap?: number }
	/** 不超过 `cap` 个值时下推；超过则改为本地后置过滤（并在 notes 里报告）。 */
	| { kind: "native-or-postfilter"; native: string; cap: number }
	/** 换形态映射（date-only、路径被丢弃等），有损时由 compile 产出对应 note。 */
	| { kind: "translate"; native: string }
	/** 只能写回 query 字符串（如 DeepSeek 的 site:/after: 语法）。 */
	| { kind: "query-syntax" };

/** 跨字段约束（E 类问题）。违反时 `compile` 返回不可行 + 可执行修复建议。 */
export interface Constraint {
	id: string;
	/** 面向模型/开发者的原因。 */
	reason: string;
	/** 可执行的修复建议（Anthropic 原则：错误信息要能指导下一步）。 */
	fix: string;
	/** 纯判定：命中即违规。 */
	violated: (q: CanonicalQuery) => boolean;
}

export interface CapabilityManifest {
	// 引擎 id。真值来自注册表（`MANIFESTS`）的键；此处用 `string` 而非联合类型，
	// 好让 `ProviderId` 从注册表派生而不产生自引用循环。
	id: string;
	/**
	 * 人读名称，只用于 TUI（`/web-access` 的引擎列表）。缺省用 `id`。
	 * 它**不进模型上下文**，所以按开发者注释的语言规则写中文。
	 */
	label?: string;
	/**
	 * 申请 API key 的页面。只用于 TUI 提示，路由/契约层不读。
	 * 没有申请页（例如无需 key 的引擎）就留空。
	 */
	docsUrl?: string;
	fields: Record<CanonicalField, Support>;
	limits: {
		/**
		 * 注意：条数上限**不**在这里声明 —— 唯一真源是 `fields.limit.cap`
		 * （`compile` 读它并产出 `limit-clamped` note）。域名数量上限也不在这里：
		 * 由 schema 的 `maxItems: 10` 与 preflight 负责。
		 */
		/** 是否支持 `host/path` 形式的站点限定。 */
		supportsPathInDomain: boolean;
		/**
		 * 引擎对 query 字符串的长度上限（Unicode 字符数）。设置后 `compile` 会提前
		 * 判定：超长就跳过这一家并上报，而不是让上游抛 invalid_parameter 变成硬失败。
		 */
		maxQueryChars?: number;
		/**
		 * 即使域名参数已经原生下推，也在本地再做一次过滤。
		 *
		 * 用于"上游可能放宽约束"的引擎：Exa 会用 `RESTRICTIONS_RELAXED` notice 告知
		 * 某些限定没有严格执行，路由层不能把越界结果当成符合约束的结果。
		 */
		alwaysLocalDomainFilter?: boolean;
	};
	/**
	 * 时间过滤的严格度：决定 `compile` 是否需要提示调用方在融合前做本地兜底过滤。
	 *   strict = 推下去即严格；soft = 上游可能宽松；none = 不支持。
	 */
	dateFilter: "strict" | "soft" | "none";
	/**
	 * 路由角色：
	 *   - `primary`（默认）：正常参与搜索/抓取；
	 *   - `backup`：**只在 primary 全都不可用（失败/被闸/没配）时才启用**。
	 *
	 * 用途：把"贵但兜底"的引擎放在第二梯队，避免每次搜索都给它付费。
	 */
	role?: "primary" | "backup";
	/** 是否支持把 `lang:xx` 写回 query（目前只有 DeepSeek；其它家收到 lang 会产出 field-dropped）。 */
	supportsQueryLang?: boolean;
	/** 结果里是否带发布时间（没有就无法做本地兜底）。 */
	returnsPublishedAt: boolean;
	constraints: Constraint[];
	/**
	 * 日期窗口的原生字段名。有些引擎的日期过滤**不是单个字段**：
	 * Tavily 用 `start_date` + `include_published_date`（否则根本拿不到日期），
	 * 再用 `filter_by_published_date` 决定是否严格。这些必须声明为数据，
	 * 否则 compile 就得为它开 provider 分支。
	 */
	dateWindow?: {
		start: string;
		end: string;
		/** 一旦给了窗口就必须一起置 true 的伴生字段 */
		requiresFlag?: string;
		/** 只有 policy 要求严格过滤时才置 true 的字段 */
		strictFlag?: string;
	};
	/**
	 * 需要哪些环境变量才算"已配置"。缺失时该引擎**不进入候选池**
	 * （这是安装配置事实，不是运行时降级，所以不进 degraded/partialFailures）。
	 */
	requiresEnv?: string[];
	/**
	 * **可选**的环境变量：有值会改变运行档位，没有值也能用。
	 *
	 * 与 `requiresEnv` 的区别是语义，不是数量：缺 `requiresEnv` 的引擎**不进候选池**，
	 * 缺 `optionalEnv` 只是少一档能力（例如 Keenable 无 key 走公共档、按 IP 限流）。
	 * 二者都进 `knownKeyNames()`，所以都能通过 `/web-access` 写进 key 文件。
	 */
	optionalEnv?: string[];
	/**
	 * 抓取能力（web_fetch 用）。缺省表示这家没有 fetch 端点。
	 *
	 * `maxBatch` 是**单次调用能接受多少个 URL**（DeepSeek 只支持 1）。阶梯会按它切块，
	 * 适配器内部还会再按自身限制（例如 Keenable 无 key 时只能 1 个）收敛。
	 */
	fetch?: {
		maxBatch: number;
		/** provider 自己的字符上限；我们传更小的 max_chars 时不冲突，传更大时按它收敛 */
		maxChars?: number;
	};
	/** 成本档，用于路由的预算判断；`unknown` 表示需按实际账单校准。 */
	cost: { tier: 0 | 1 | 2; creditsPerCall: number | "unknown"; note?: string };
	/**
	 * 额度/用量查询方式（可选）。缺省表示无法通过 API 查额度 → 面板显示"不可知"。
	 * `kind` 决定 `usage/query.ts` 用哪段实现；具体端点与解析都在那边。
	 */
	usageApi?: UsageApiSpec;
}
