/**
 * Keenable 适配器 —— 只做三件事，且**只做**这三件事：
 *
 *   1. 字段翻译：把 `CompiledRequest.native` 收窄成本引擎的入参类型（仍是 1:1，不做决策）
 *   2. 调用上游
 *   3. 错误分类：抛 AbortError 让调用方识别取消；其余转成 `PartialFailure`（不抛）
 *
 * 明确不做：
 *   - 不决定参数（谁该收到 `site`、`count` 该是多少 → `contract/compile.ts`）
 *   - 不做语义归一（URL/日期/snippet → `contract/normalize.ts`）
 *   - 不做降级策略（多站怎么过滤 → compile 产出 postFilters，调用方执行）
 *
 * 这条边界是刻意划的：适配器看不到全局信息（预算、其它引擎、健康、query 语义），
 * 让它"自己看着办"会让同一个 canonical 请求在不同引擎上行为不可解释、无法复现。
 */

import type { RawHit } from "../contract/types.ts";
import type { AdapterFailure, AdapterResult } from "./types.ts";
import { KeenableError, type KeenableSearchResult, searchKeenable } from "../engines/keenable.ts";

/** compile 产出的原生参数收窄后的形态（与 `src/engines/keenable.ts` 的 options 对齐）。 */
export interface KeenableNative {
	query: string;
	count: number;
	site?: string;
	excludeDomains?: string[];
	publishedAfter?: string;
	publishedBefore?: string;
}

/**
 * 结构性映射：Keenable 的 wire 字段 → `RawHit`。
 *
 * 只做字段对位与缺失回退，**不做** URL 归一化 / 日期格式化 / snippet 截断 ——
 * 那些是跨引擎语义，放这里就会变成四份复制。
 *
 * 导出以便离线验证：可以喂一段录制的上游响应，在不发网络请求的前提下断言结果。
 */
export function keepenableResultsToRawHits(results: readonly KeenableSearchResult[]): RawHit[] {
	return results.map((result) => {
		const raw: RawHit = { url: result.url };
		if (result.title) raw.title = result.title;
		if (result.snippet) raw.snippet = result.snippet;
		if (result.publishedAt) {
			raw.publishedAt = result.publishedAt;
			raw.publishedAtSource = "structured";
		}
		return raw;
	});
}

/**
 * 把上游异常翻译成"原因 + 类别"。
 *
 * 类别决定健康度怎么记账：
 *   rate-limit —— 按服务端说的等（无 Retry-After 时用保守默认）
 *   hard       —— 参数/凭据/额度问题，重试无意义，长冷却
 *   soft       —— 网络/5xx/响应格式，累计后上闸
 */
export function classifyKeenableError(error: unknown): { reason: string; kind: AdapterFailure["kind"]; retryAfterMs?: number } {
	if (error instanceof KeenableError) {
		const code = error.code ?? "";
		const retryAfterMs = (error.retryAfterSeconds ?? 0) * 1000 || undefined;

		// 限流：code、type、status 三条线索都认 —— 上游有时只给其中一条
		const isRateLimit =
			code.startsWith("rate_limit") || error.type === "rate_limit_error" || error.status === 429;
		if (isRateLimit) {
			return {
				reason: "keenable rate limit hit (public tier is rate limited per IP); retry later or set KEENABLE_API_KEY",
				kind: "rate-limit",
				retryAfterMs,
			};
		}

		if (code === "insufficient_credits" || error.status === 402 || error.status === 401) {
			return { reason: "keenable rejected the request (credits or API key)", kind: "hard" };
		}

		// 5xx / 网络 / 响应体不合法 = 软错误（累计后上闸，一次成功即清零）
		if (
			code === "network_error" ||
			code === "invalid_response" ||
			(error.status !== undefined && error.status >= 500) ||
			error.retryable === true
		) {
			return { reason: `keenable request failed (${code || `HTTP ${error.status ?? "?"}`})`, kind: "soft" };
		}

		return { reason: `keenable returned an error (${code || `HTTP ${error.status ?? "?"}`})`, kind: "hard" };
	}
	if (error instanceof Error) {
		return { reason: `keenable request failed: ${error.message}`, kind: "soft" };
	}
	return { reason: "keenable request failed", kind: "soft" };
}

/**
 * 执行一次上游调用。
 *
 * 中止（AbortError）原样抛出：取消不是失败，调用方需要区分它来产出「已取消」
 * 而不是一条失败记录。
 */
export async function searchWithKeenable(
	native: KeenableNative,
	ctx: { signal?: AbortSignal } = {},
): Promise<AdapterResult> {
	try {
		const response = await searchKeenable({
			query: native.query,
			count: native.count,
			site: native.site,
			excludeDomains: native.excludeDomains,
			publishedAfter: native.publishedAfter,
			publishedBefore: native.publishedBefore,
			signal: ctx.signal,
		});

		return {
			rawHits: keepenableResultsToRawHits(response.results),
			warnings: response.warning ? [response.warning] : [],
		};
	} catch (error) {
		if (error instanceof Error && error.name === "AbortError") throw error;
		return {
			rawHits: [],
			warnings: [],
			failure: { engine: "keenable", ...classifyKeenableError(error) },
		};
	}
}
