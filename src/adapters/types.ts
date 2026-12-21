/**
 * 适配器的统一返回形状。
 *
 * 刻意保持极窄：适配器只回报"拿到了什么原始结果"和"这一家失败了没有、属于哪一类"。
 * 任何跨引擎判断（谁更相关、要不要降级、结果怎么合并）都不在这里。
 *
 * `kind` 是唯一需要适配器判断的东西：只有它读得到上游错误结构（HTTP 状态、错误码），
 * 而健康度记账必须区分"硬错误（重试无意义）"、"限流（按服务端说的等）"、
 * "软错误（累计后上闸）"。
 */

import type { FailureKind, PartialFailure, RawHit } from "../contract/types.ts";

export interface AdapterFailure extends PartialFailure {
	kind: FailureKind;
	/** 服务端明确要求的等待时间（429 的 Retry-After），用于健康度冷却。 */
	retryAfterMs?: number;
}

export interface AdapterResult {
	/** 只做了结构映射的结果；语义归一由 contract/normalize.ts 负责。 */
	rawHits: RawHit[];
	/** 上游的提示信息（例如"query 被当成 URL 直接抓取了"）。 */
	warnings: string[];
	/** 本次调用的估算花费（USD）；只有会上报成本的引擎才有值（如 Exa 的 costDollars.total）。 */
	costUsd?: number;
	/** 本次调用的失败；有值表示这一家没拿到结果。 */
	failure?: AdapterFailure;
}

/** 适配器的统一调用签名：native 参数由 compile 产出，适配器只负责落地。 */
export type AdapterCall = (
	native: Record<string, unknown>,
	ctx: { signal?: AbortSignal },
) => Promise<AdapterResult>;

/* ============================================================================
 * 抓取适配器（fetch）的共享类型与工具
 * ---------------------------------------------------------------------------
 * 与搜索的差别：搜索按**引擎**聚合失败，抓取按 **URL** 聚合 —— 同一个 URL 可能被
 * A 家拒绝、被 B 家取到。所以这里需要 per-URL 的结果形状与归因工具。
 * ========================================================================== */

export interface FetchedRaw {
	/** 请求时的 URL */
	url: string;
	/** 重定向后的最终 URL；provider 未提供时等于 `url` */
	finalUrl: string;
	title?: string;
	/** markdown-ish 正文 */
	content: string;
	/** provider 自己报告已截断 */
	truncated?: boolean;
	totalChars?: number;
	publishedAt?: string;
}

export interface FetchedFailure {
	url: string;
	reason: string;
	failureKind: FailureKind;
}

export interface FetchAdapterOutcome {
	pages: FetchedRaw[];
	failures: FetchedFailure[];
	/**
	 * 无法归因到单个 URL 的批次级提示（例如 Exa 的 status id 是文档 ID、
	 * 多 URL 批次里无法确定是哪一页）。路由层会把它并入 `degraded`。
	 */
	notes?: string[];
	/**
	 * 整批失败（引擎级错误：429 / 5xx / 凭据）。
	 *
	 * 必须与"某个 URL 抓不到"分开：前者该记健康度并可能熔断，后者只是那一页的问题。
	 */
	engineFailure?: { reason: string; failureKind: FailureKind };
}

export type FetchAdapterCall = (
	native: Record<string, unknown>,
	urls: readonly string[],
	ctx: { signal?: AbortSignal },
) => Promise<FetchAdapterOutcome>;

/** 整批失败时把它展开成逐 URL 失败（阶梯需要 per-URL 语义才能继续下一级）。 */
export function failAll(urls: readonly string[], reason: string, failureKind: FailureKind): FetchAdapterOutcome {
	return {
		pages: [],
		failures: urls.map((url) => ({ url, reason, failureKind })),
		engineFailure: { reason, failureKind },
	};
}

/**
 * 把 provider 返回的条目归因回**请求时**的 URL。
 *
 * 为什么必须做：provider 常返回**重定向后**的地址。实测 Keenable 对
 * `https://www.rust-lang.org/` 返回 `https://rust-lang.org/`。如果直接拿返回的 url
 * 当键，上游结果会挂在一个"请求里没有的 URL"上：该页被丢弃、下一级再抓一次
 * （多花一次钱），而且阶梯轨迹会撒谎。
 *
 * 匹配顺序：精确 URL → 身份键（忽略 scheme/www/尾斜杠）。**不做位置兜底**：
 * provider 可能乱序返回（Tavily 明确不保证顺序），按位置分配会把正文挂错 URL。
 * 匹配不到的条目**丢弃**（宁可少一条，也不张冠李戴）。
 */
export function attributeToRequested<T>(
	requested: readonly string[],
	items: readonly T[],
	getUrl: (item: T) => string | undefined,
): Array<{ url: string; item: T; finalUrl: string }> {
	const identity = (raw: string): string | null => {
		try {
			const url = new URL(raw);
			const host = url.hostname.toLowerCase().replace(/^www\./, "");
			const path = url.pathname.replace(/\/+$/, "") || "/";
			return `${host}${path}${url.search}`;
		} catch {
			return null;
		}
	};

	const byExact = new Map<string, number>();
	const byIdentity = new Map<string, number>();
	requested.forEach((url, index) => {
		byExact.set(url, index);
		const key = identity(url);
		if (key) byIdentity.set(key, index);
	});

	const out: Array<{ url: string; item: T; finalUrl: string }> = [];
	const used = new Set<number>();

	for (const item of items) {
		const reported = getUrl(item);
		if (!reported) continue;

		let index = byExact.get(reported);
		if (index === undefined) {
			const key = identity(reported);
			if (key) index = byIdentity.get(key);
		}
		// 刻意**不做**位置兜底：Tavily 明确"输出顺序不保证"，按位置分配会把 A 的正文
		// 挂到 B 上（审计实测）。匹配不到就丢弃 —— 宁可少一条，也不能张冠李戴。
		if (index === undefined || used.has(index)) continue;

		used.add(index);
		out.push({ url: requested[index] as string, item, finalUrl: reported });
	}

	return out;
}

/**
 * 逐 URL 失败按 HTTP 状态分类（唯一真源）。
 *
 * 为什么要统一：此前 Keenable/Exa 把 404/403 判 `hard`（不再升级，省一次调用），
 * 而 Tavily/DeepSeek 一律 `soft`（继续升级），于是"同一个 404 是不是还会再花钱"
 * 取决于它排在第几级。
 *
 * 没有状态码时（例如 Tavily 的 `failedResults` 只给一段文本）只能按 `soft` 处理：
 * 无法区分"页面不存在"和"该家抓不到"，宁可多试一级也不要把能抓到的页面判死。
 */
export function classifyPageFailure(status: number | undefined): FailureKind {
	if (status === undefined) return "soft";
	// 页面级的硬错误：换家也一样
	if (status === 401 || status === 403 || status === 404 || status === 410 || status === 451) return "hard";
	// 上游自身问题（限流/5xx）：换家可能成功
	return "soft";
}
