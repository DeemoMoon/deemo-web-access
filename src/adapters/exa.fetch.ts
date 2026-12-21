/**
 * Exa 抓取适配器（`/contents`）。
 *
 * Exa 用 `statuses[]` 逐 URL 回报成功/失败，`results[]` 只放成功的条目，
 * 因此同样要把两个数组还原成统一的 per-URL 语义。
 *
 * 三条硬约束（都是审计实测出来的）：
 *   1. **只请求正文**：`highlights: false`。Exa 对 highlights/text/summary 分别计费，
 *      同时请求等于多买一份用不到的内容视图。
 *   2. **只有 `text` 算正文**：snippet/summary 是片段/摘要，不能伪装成全文返回；
 *      缺失时是 per-URL soft failure，让阶梯换一家，而不是静默丢页（旧实现 `continue`
 *      既不进 pages 也不进 failures，还会让同一批无正文 URL 被再打一次）。
 *   3. `statuses[].id` 可能是**文档 ID**：先按请求 URL → 文档 ID → 结果 URL 映射归因；
 *      多 URL 批次无法归因时只发批次 note，不伪造一个 URL failure。
 */

import { type ExaContentsStatus, ExaError, fetchExaContents } from "../engines/exa.ts";
import { classifyExaError } from "./exa.search.ts";
import { fetchInChunks, keyedAccumulator } from "./chunked.ts";
import type { FetchAdapterOutcome, FetchedFailure, FetchedRaw } from "./types.ts";
import { attributeToRequested, classifyPageFailure } from "./types.ts";

export interface ExaFetchNative {
	maxChars: number;
}

/**
 * `/contents` 的批量上限。导出是为了让 `test/contract/limits.test.ts` 把它与
 * `manifest.fetch.maxBatch` 钉在一起 —— 这三个数字（manifest / adapter / engine）
 * 以前是三份可以各自漂移的真相。
 */
export const EXA_FETCH_MAX_BATCH = 20;

function statusFailure(url: string, status: ExaContentsStatus): FetchedFailure {
	const httpStatus = status.error?.httpStatusCode;
	return {
		url,
		reason: status.error?.tag ?? `crawl failed${httpStatus ? ` (${httpStatus})` : ""}`,
		failureKind: classifyPageFailure(httpStatus),
	};
}

export async function fetchWithExa(
	native: ExaFetchNative,
	urls: readonly string[],
	ctx: { signal?: AbortSignal } = {},
): Promise<FetchAdapterOutcome> {
	const state = keyedAccumulator();

	return fetchInChunks({
		urls,
		batchSize: EXA_FETCH_MAX_BATCH,
		state,
		classify: (error) => (error instanceof ExaError ? classifyExaError(error) : undefined),
		call: async (chunk) => {
			const response = await fetchExaContents({
				urls: [...chunk],
				highlights: false,
				text: true,
				textMaxCharacters: native.maxChars,
				signal: ctx.signal,
			});

			const attributed = attributeToRequested(chunk, response.results, (p) => p.url);
			// 只有**成功**结果带 id。失败的页面通常不在 results 里，因此文档 ID 错误在
			// 多 URL 批次里通常无法反查 URL（只能发 note）。保留这个映射是防御性的：
			// 若上游同时返回了某文档的成功结果与 error status，至少能归因。
			const docIdToUrl = new Map<string, string>();
			for (const result of response.results) {
				if (result.id) docIdToUrl.set(result.id, result.url);
			}
			const resultUrlToRequested = new Map<string, string>();
			for (const { url, item } of attributed) resultUrlToRequested.set(item.url, url);

			const resolveStatusUrl = (id: string): string | undefined => {
				if (chunk.includes(id)) return id;
				const docUrl = docIdToUrl.get(id);
				if (!docUrl) return undefined;
				const direct = chunk.find((url) => url === docUrl);
				return direct ?? resultUrlToRequested.get(docUrl);
			};

			for (const status of response.statuses) {
				if (status.status !== "error") continue;
				const url = resolveStatusUrl(status.id);
				if (url) {
					state.addFailure(statusFailure(url, status));
					continue;
				}
				// 单 URL 批次里没有歧义：状态就是这一页的。
				if (chunk.length === 1) {
					const only = chunk[0] as string;
					state.addFailure(statusFailure(only, status));
					continue;
				}
				// 多 URL 批次不能猜（猜错会把正文挂到别的 URL 上，见 attributeToRequested）。
				state.addNote(`exa: could not attribute status id "${status.id}" to a requested URL`);
			}

			for (const { url, item: page, finalUrl } of attributed) {
				if (!page.text) {
					// 只有 snippet/summary 的页面不是正文：交给下一级，而不是把片段当全文。
					if (!state.hasFailure(url)) {
						state.addFailure({
							url,
							reason: "exa returned no text for this page",
							failureKind: "soft",
						});
					}
					continue;
				}
				const raw: FetchedRaw = { url, finalUrl, content: page.text };
				if (page.title) raw.title = page.title;
				if (page.publishedAt) raw.publishedAt = page.publishedAt;
				// Exa 按 textMaxCharacters 截断，但它不告诉我们原文长度
				raw.truncated = page.text.length >= native.maxChars;
				state.pages.push(raw);
			}
		},
	});
}