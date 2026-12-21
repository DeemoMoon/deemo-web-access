/**
 * Tavily 抓取适配器（`/extract`）。
 *
 * 与 Keenable 的差异：它不逐页回报错误，而是把失败的 URL 放进 `failedResults`，
 * 成功的放进 `results`（**顺序不保证**，必须按 url 匹配）。适配器负责把这个形状
 * 还原成统一的 per-URL 语义。
 */

import { extractTavily, TavilyError } from "../engines/tavily.ts";
import { classifyTavilyError } from "./tavily.search.ts";
import { fetchInChunks, listAccumulator } from "./chunked.ts";
import type { FetchAdapterOutcome, FetchedRaw } from "./types.ts";
import { attributeToRequested } from "./types.ts";

/**
 * Tavily 的 `/extract` 没有"要多少字符"的参数（截断在呈现层做），
 * 所以这里刻意是空形状 —— 保留接口是为了与其它适配器同构。
 */
export type TavilyFetchNative = Record<string, never>;

/**
 * `/extract` 的批量上限。导出给 `test/contract/limits.test.ts` 与 manifest 对齐
 * （引擎侧还有 MAX_EXTRACT_URLS，那个也在同一个测试里钉住）。
 */
export const TAVILY_FETCH_MAX_BATCH = 20;

export async function fetchWithTavily(
	_native: TavilyFetchNative,
	urls: readonly string[],
	ctx: { signal?: AbortSignal } = {},
): Promise<FetchAdapterOutcome> {
	const state = listAccumulator();

	return fetchInChunks({
		urls,
		batchSize: TAVILY_FETCH_MAX_BATCH,
		state,
		classify: (error) => (error instanceof TavilyError ? classifyTavilyError(error) : undefined),
		call: async (chunk) => {
			const response = await extractTavily({
				urls: [...chunk],
				format: "markdown",
				signal: ctx.signal,
			});

			for (const { url, item: page, finalUrl } of attributeToRequested(chunk, response.results, (p) => p.url)) {
				if (!page.content) continue;
				const raw: FetchedRaw = { url, finalUrl, content: page.content };
				if (page.publishedAt) raw.publishedAt = page.publishedAt;
				state.pages.push(raw);
			}

			for (const failure of response.failedResults) {
				state.addFailure({
					url: failure.url,
					reason: failure.error || "extraction failed",
					// Tavily 的 extract 失败多为"该页取不到内容"（付费墙/JS），换家可能有用 → soft
					failureKind: "soft",
				});
			}

			// 既不在 results 也不在 failedResults 的（理论上不该出现）也要有个交代
			for (const url of chunk) {
				if (state.covered(url)) continue;
				state.addFailure({ url, reason: "provider returned no result for this URL", failureKind: "soft" });
			}
		},
	});
}
