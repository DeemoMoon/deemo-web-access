/**
 * Exa 适配器。
 *
 * Exa 的原生参数最全：域名限定支持路径与通配，日期是结构化字段，因此这里
 * **不需要任何兜底**（`dateFilter: "strict"`、`supportsPathInDomain: true`）。
 *
 * `ExaError` 没有稳定的 code 字段，只有 status / tag / retryable，所以分类按这几条。
 */

import type { RawHit } from "../contract/types.ts";
import { type ExaSearchResult, ExaError, searchExa } from "../engines/exa.ts";
import type { AdapterFailure, AdapterResult } from "./types.ts";

export interface ExaNative {
	query: string;
	count: number;
	includeDomains?: string[];
	excludeDomains?: string[];
	startPublishedDate?: string;
	endPublishedDate?: string;
}

/** 结构性映射：wire 字段 → RawHit（不做语义归一）。 */
export function exaResultsToRawHits(results: readonly ExaSearchResult[]): RawHit[] {
	return results.map((result) => {
		const raw: RawHit = { url: result.url };
		if (result.title) raw.title = result.title;
		const snippet = result.snippet ?? result.summary ?? result.text;
		if (snippet) raw.snippet = snippet;
		if (result.publishedAt) {
			raw.publishedAt = result.publishedAt;
			raw.publishedAtSource = "structured";
		}
		return raw;
	});
}

/** 从 Exa 的 `costDollars`（`Record<string, unknown>`）里取 `total`（USD）。 */
function costUsdOf(costDollars: Record<string, unknown> | undefined): number | undefined {
	const total = costDollars?.total;
	return typeof total === "number" && !Number.isNaN(total) ? total : undefined;
}

export function classifyExaError(error: unknown): { reason: string; kind: AdapterFailure["kind"]; retryAfterMs?: number } {
	if (error instanceof ExaError) {
		const tag = (error.tag ?? "").toUpperCase();
		const retryAfterMs = (error.retryAfterSeconds ?? 0) * 1000 || undefined;

		if (error.status === 429 || tag.includes("RATE_LIMIT")) {
			return { reason: "exa rate limit hit; retry later", kind: "rate-limit", retryAfterMs };
		}
		if (error.status === 401 || error.status === 402 || error.status === 403 || tag.includes("API_KEY")) {
			return { reason: "exa rejected the request (API key or credits)", kind: "hard" };
		}
		if (tag.includes("INVALID_RESPONSE")) {
			// 200 + 脏响应体更可能是上游临时脏数据/网关异常，不是 key 失效；
			// 归 soft（两次后 60s 起指数退避），不要占 10 分钟 hard 冷却。
			return { reason: "exa returned an invalid response", kind: "soft" };
		}
		if (error.retryable === true || (error.status !== undefined && error.status >= 500)) {
			return { reason: `exa request failed (HTTP ${error.status ?? "?"})`, kind: "soft" };
		}
		if (error.param !== undefined) {
			return { reason: `exa rejected the parameter (${error.param})`, kind: "hard" };
		}
		return { reason: `exa returned an error (${tag || `HTTP ${error.status ?? "?"}`})`, kind: "hard" };
	}
	if (error instanceof Error) return { reason: `exa request failed: ${error.message}`, kind: "soft" };
	return { reason: "exa request failed", kind: "soft" };
}

export async function searchWithExa(native: ExaNative, ctx: { signal?: AbortSignal } = {}): Promise<AdapterResult> {
	try {
		const response = await searchExa({
			query: native.query,
			count: native.count,
			includeDomains: native.includeDomains,
			excludeDomains: native.excludeDomains,
			startPublishedDate: native.startPublishedDate,
			endPublishedDate: native.endPublishedDate,
			signal: ctx.signal,
		});
		const costUsd = costUsdOf(response.costDollars);
		return {
			rawHits: exaResultsToRawHits(response.results),
			// Exa 的 `notices` 是**写给模型的执行说明**（例如 RESTRICTIONS_RELAXED）：
			// 引擎层解析了就不能丢。这里映射到本函数的 `warnings` 输出，而该输出会被
			// router 转成 `engine-warning` note 进入 degraded（即模型可见）。
			// Exa 响应里的 `warnings` 字段是写给开发者的，刻意不转发。
			warnings: (response.notices ?? []).map((notice) =>
				notice.code ? `${notice.code}: ${notice.message}` : notice.message,
			),
			...(costUsd !== undefined ? { costUsd } : {}),
		};
	} catch (error) {
		if (error instanceof Error && error.name === "AbortError") throw error;
		return { rawHits: [], warnings: [], failure: { engine: "exa", ...classifyExaError(error) } };
	}
}
