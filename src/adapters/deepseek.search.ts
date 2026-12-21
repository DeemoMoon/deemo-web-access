/**
 * DeepSeek 适配器。
 *
 * 与其它家的差异：域名与日期限定**不在参数里**，而是由 `compile` 拼进
 * `native.query`（`site:` / `after:` 语法）—— 所以这里看不到它们，这是预期的。
 *
 * 错误分类按 `DeepSeekError` 的 status / type / code / retryable 四条线索判断，
 * 与 Keenable 一致：限流按服务端说的等，凭据/余额硬失败，其余软失败累计。
 */

import type { RawHit } from "../contract/types.ts";
import { type DeepSeekSearchResult, DeepSeekError, searchDeepSeek } from "../engines/deepseek.ts";
import type { AdapterFailure, AdapterResult } from "./types.ts";

export interface DeepSeekNative {
	query: string;
	count: number;
}

/** 结构性映射：wire 字段 → RawHit（不做语义归一）。 */
export function deepseekResultsToRawHits(results: readonly DeepSeekSearchResult[]): RawHit[] {
	return results.map((result) => {
		const raw: RawHit = { url: result.url };
		if (result.title) raw.title = result.title;
		// snippet 优先；缺失时用更长的 summary（DeepSeek 两者都有，语义同为摘要）
		const snippet = result.snippet ?? result.summary;
		if (snippet) raw.snippet = snippet;
		if (result.publishedAt) {
			raw.publishedAt = result.publishedAt;
			raw.publishedAtSource = "structured";
		}
		if (result.rerankScore !== undefined) raw.nativeScore = result.rerankScore;
		return raw;
	});
}

export function classifyDeepSeekError(error: unknown): { reason: string; kind: AdapterFailure["kind"]; retryAfterMs?: number } {
	if (error instanceof DeepSeekError) {
		const code = error.code ?? "";
		const retryAfterMs = (error.retryAfterSeconds ?? 0) * 1000 || undefined;

		if (error.status === 429 || code.includes("rate_limit") || (error.type ?? "").includes("rate_limit")) {
			return { reason: "deepseek rate limit hit; retry later", kind: "rate-limit", retryAfterMs };
		}
		if (
			code === "insufficient_balance" ||
			code === "invalid_api_key" ||
			error.param === "DEEPSEEK_API_KEY" ||
			error.status === 401 ||
			error.status === 402 ||
			error.status === 403
		) {
			return { reason: "deepseek rejected the request (API key or balance)", kind: "hard" };
		}
		if (code === "INVALID_RESPONSE") {
			// 200 + 脏响应体更可能是上游临时脏数据/网关异常，不是 key 失效；
			// 归 soft（两次后 60s 起指数退避），不要占 10 分钟 hard 冷却。
			return { reason: "deepseek returned an invalid response", kind: "soft" };
		}
		if (error.retryable === true || (error.status !== undefined && error.status >= 500)) {
			return { reason: `deepseek request failed (HTTP ${error.status ?? "?"})`, kind: "soft" };
		}
		return { reason: `deepseek returned an error (${code || `HTTP ${error.status ?? "?"}`})`, kind: "hard" };
	}
	if (error instanceof Error) return { reason: `deepseek request failed: ${error.message}`, kind: "soft" };
	return { reason: "deepseek request failed", kind: "soft" };
}

export async function searchWithDeepSeek(
	native: DeepSeekNative,
	ctx: { signal?: AbortSignal } = {},
): Promise<AdapterResult> {
	try {
		const response = await searchDeepSeek({ query: native.query, count: native.count, signal: ctx.signal });
		return { rawHits: deepseekResultsToRawHits(response.results), warnings: [] };
	} catch (error) {
		if (error instanceof Error && error.name === "AbortError") throw error;
		return { rawHits: [], warnings: [], failure: { engine: "deepseek", ...classifyDeepSeekError(error) } };
	}
}
