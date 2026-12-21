/**
 * Keenable 抓取适配器。免费档，因此排在阶梯第一级。
 *
 * 它是四家里**唯一逐页回报错误**的（`results[i].error`），所以 per-URL 语义天然成立；
 * 无 key 时一次只能传 1 个 URL —— 由本适配器内部分块，阶梯无感。
 */

import { fetchKeenable, KeenableError } from "../engines/keenable.ts";
import { classifyKeenableError } from "./keenable.search.ts";
import { fetchInChunks, listAccumulator } from "./chunked.ts";
import type { FetchAdapterOutcome, FetchedRaw } from "./types.ts";
import { attributeToRequested, classifyPageFailure } from "./types.ts";

export interface KeenableFetchNative {
	maxChars: number;
	maxAgeHours?: number;
}

/** 无 key 时 public 档只接受单个 URL。 */
/**
 * 批量上限：带 key 20，不带 key 1（上游限制）。导出给 `test/contract/limits.test.ts`：
 * manifest 的 `fetch.maxBatch` 只能声明**带 key**的那个，否则 router 会切出
 * adapter 处理不了的大块。
 */
export const KEENABLE_FETCH_MAX_BATCH_KEYED = 20;
export const KEENABLE_FETCH_MAX_BATCH_UNKEYED = 1;

export async function fetchWithKeenable(
	native: KeenableFetchNative,
	urls: readonly string[],
	ctx: { signal?: AbortSignal } = {},
): Promise<FetchAdapterOutcome> {
	const batch = process.env.KEENABLE_API_KEY?.trim() ? KEENABLE_FETCH_MAX_BATCH_KEYED : KEENABLE_FETCH_MAX_BATCH_UNKEYED;
	const state = listAccumulator();

	return fetchInChunks({
		urls,
		batchSize: batch,
		state,
		classify: (error) => (error instanceof KeenableError ? classifyKeenableError(error) : undefined),
		call: async (chunk) => {
			const response = await fetchKeenable({
				urls: [...chunk],
				maxChars: native.maxChars,
				maxAgeHours: native.maxAgeHours,
				signal: ctx.signal,
			});

			// provider 可能返回重定向后的地址 → 必须归因回请求时的 URL
			for (const { url, item: page, finalUrl } of attributeToRequested(chunk, response.results, (p) => p.url)) {
				if (page.error || !page.content) {
					state.addFailure({
						url,
						// provider 的逐页错误：有状态码按状态码分类，否则视为软错误
						reason: page.error?.message ?? page.error?.error ?? "no content extracted",
						failureKind: classifyPageFailure(page.error?.status),
					});
					continue;
				}
				const raw: FetchedRaw = { url, finalUrl, content: page.content };
				if (page.title) raw.title = page.title;
				if (page.publishedAt) raw.publishedAt = page.publishedAt;
				if (page.truncated !== undefined) raw.truncated = page.truncated;
				if (page.totalChars !== undefined) raw.totalChars = page.totalChars;
				state.pages.push(raw);
			}
		},
	});
}

