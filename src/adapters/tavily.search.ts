/**
 * Tavily 适配器 —— 与 `adapters/keenable.search.ts` 同构：字段收窄 → 调用 → 错误分类。
 *
 * 与 Keenable 版的两处差异，都不是"决策"，而是上游形态不同：
 *   1. 错误分类按 **HTTP 状态码**（`TavilyError` 没有稳定 code 字段，只有 status/param）
 *   2. 需要 API key（缺失时 manifest 的 `requiresEnv` 已把这家排除在候选池外，
 *      因此这里出现的鉴权错误一定是"key 无效/过期"，而不是"没配"）
 */

import type { RawHit } from "../contract/types.ts";
import type { AdapterFailure, AdapterResult } from "./types.ts";
import { type TavilySearchResult, TavilyError, searchTavily } from "../engines/tavily.ts";

/** compile 产出的原生参数收窄后的形态（与 `src/engines/tavily.ts` 的 options 对齐）。 */
export interface TavilyNative {
	query: string;
	count: number;
	includeDomains?: string[];
	excludeDomains?: string[];
	startDate?: string;
	endDate?: string;
	includePublishedDate?: boolean;
	filterByPublishedDate?: boolean;
}

/** 结构性映射：Tavily 的 wire 字段 → `RawHit`（不做语义归一）。 */
export function tavilyResultsToRawHits(results: readonly TavilySearchResult[]): RawHit[] {
	return results.map((result) => {
		const raw: RawHit = { url: result.url };
		if (result.title) raw.title = result.title;
		if (result.snippet) raw.snippet = result.snippet;
		if (result.publishedAt) {
			raw.publishedAt = result.publishedAt;
			// Tavily 的 published_date 是**估计值**（见 src/engines/tavily.ts 的字段注释），
			// 因此不能用于硬过滤，只能参考
			raw.publishedAtSource = "estimated";
		}
		// Tavily 的 score 只用于排障：不进 Hit，避免和别家分数量纲混用
		if (result.score !== undefined) raw.nativeScore = result.score;
		return raw;
	});
}

/**
 * 把上游异常翻译成"原因 + 类别"。
 *
 * Tavily 的 `TavilyError` 没有稳定 code，只能按 HTTP 状态分类：
 *   429 → 限流（按 Retry-After 冷却）；432 → 额度用尽（硬错误）；
 *   401/403 → key 失效（硬错误）；5xx / 网络 → 软错误（累计后上闸）。
 */
export function classifyTavilyError(error: unknown): { reason: string; kind: AdapterFailure["kind"]; retryAfterMs?: number } {
	if (error instanceof TavilyError) {
		const retryAfterMs = (error.retryAfterSeconds ?? 0) * 1000 || undefined;
		if (error.param === "TAVILY_API_KEY") {
			return { reason: "tavily rejected the API key (check TAVILY_API_KEY)", kind: "hard" };
		}
		// 限流
		if (error.status === 429) return { reason: "tavily rate limit hit; retry later", kind: "rate-limit", retryAfterMs };
		// 额度/凭据：重试无意义
		if (error.status === 432) return { reason: "tavily plan limit reached (out of credits)", kind: "hard" };
		if (error.status === 401 || error.status === 403) {
			return { reason: "tavily rejected the API key", kind: "hard" };
		}
		// 5xx 与"上游自己说可重试"的（434 容量、200 但响应体不合法）都算软错误。
		// 之前只看 status>=500，导致 434 与脏响应体被当成 hard，换来 10 分钟硬熔断。
		if ((error.status !== undefined && error.status >= 500) || error.retryable === true) {
			return {
				reason: `tavily request failed (HTTP ${error.status ?? "?"})`,
				kind: "soft",
			};
		}
		if (error.status !== undefined) {
			return { reason: `tavily rejected the request (HTTP ${error.status})`, kind: "hard" };
		}
		return { reason: `tavily request failed: ${error.message}`, kind: "soft" };
	}
	if (error instanceof Error) return { reason: `tavily request failed: ${error.message}`, kind: "soft" };
	return { reason: "tavily request failed", kind: "soft" };
}

/**
 * 执行一次上游调用。
 *
 * 中止（AbortError）原样抛出：取消不是失败，调用方需要区分它来产出「已取消」。
 */
export async function searchWithTavily(
	native: TavilyNative,
	ctx: { signal?: AbortSignal } = {},
): Promise<AdapterResult> {
	try {
		const response = await searchTavily({
			query: native.query,
			count: native.count,
			includeDomains: native.includeDomains,
			excludeDomains: native.excludeDomains,
			startDate: native.startDate,
			endDate: native.endDate,
			includePublishedDate: native.includePublishedDate,
			filterByPublishedDate: native.filterByPublishedDate,
			signal: ctx.signal,
		});

		return { rawHits: tavilyResultsToRawHits(response.results), warnings: [] };
	} catch (error) {
		if (error instanceof Error && error.name === "AbortError") throw error;
		return {
			rawHits: [],
			warnings: [],
			failure: { engine: "tavily", ...classifyTavilyError(error) },
		};
	}
}
