/**
 * 呈现层：`FetchOutcome` → Pi 工具结果的 `content` + `details` + `isError`。
 *
 * 与 `web_search` 的呈现同构，但结果只有 4 种类型（ok / partial / all-failed / invalid），
 * 且核心矛盾不同：搜索要压**结果条数**，抓取要压**每页字符数**。
 * 对外 details 遵循 `docs/design/05-fetch-display-contract.md` 的 v1 契约；
 * 进度快照只带状态/来源/缓存标记，正文只在最终结果交付。
 *
 * 三个刻意的设计：
 *   1. `max_chars` 是**每页**上限，另有**总预算**（30 000 字符）。总预算只约束
 *      **后续页**：第一页始终按 `max_chars` 给足，否则 `max_chars` 大于总预算时
 *      唯一一页会被整页省略，模型拿到零正文（复现：40k 正文 + max_chars=40000）。
 *      只说"截断"会诱导模型加 `max_chars` 然后被同一个总预算再截一次。
 *   2. 截断提示区分可续读的已抓正文、需要重抓的上游截断和 provider 上限。缓存复用以缓存仍可用为前提。
 *   3. 逐 URL 失败必须逐条列出（`Failed: <url> (reason)`），不能只说"部分失败"。
 */

import { MAX_MAX_CHARS } from "../contract/fetch.ts";
import { stripControlChars } from "../contract/normalize.ts";
import type { FetchDetailsV1, FetchPageV1 } from "../contract/fetch-display.ts";
import type { FetchOutcome, FetchedPageResult } from "../router/fetch.ts";
import { displayFetchPages } from "./fetch-display.ts";

/** 整次返回的总字符预算（不是每页）。 */
const TOTAL_BUDGET_CHARS = 30_000;

export type FetchDetails = FetchDetailsV1;

/** 呈现层/TUI 共用的页数统计：被总预算省略的页**不是失败**。 */
export function summarizeFetchDetails(details: FetchDetails): { shown: number; failed: number; omitted: number } {
	return {
		shown: details.pages.filter((page) => page.content !== undefined).length,
		failed: details.pages.filter((page) => page.status === "failed").length,
		omitted: details.pages.filter((page) => page.omitted).length,
	};
}

export type FetchKind = "ok" | "partial" | "all-failed" | "invalid";

export interface RenderedFetch {
	content: string;
	details: FetchDetails;
	isError: boolean;
}

export function classifyFetch(outcome: FetchOutcome): FetchKind {
	if (outcome.invalid) return "invalid";
	const ok = outcome.pages.filter((p) => p.content !== undefined).length;
	if (ok === 0) return "all-failed";
	return ok === outcome.pages.length ? "ok" : "partial";
}

export function renderFetchResult(outcome: FetchOutcome, opts: { maxChars: number; elapsedMs?: number }): RenderedFetch {
	const kind = classifyFetch(outcome);
	// 网页可控的字段（title / url / 上游错误文本）必须先剥控制字符：这些值会进 TUI，
	// 而 TUI 是直接写终端的（OSC 52 可改写剪贴板）。旧 session 的 details 也走这里。
	const pages = outcome.pages.map((page) => ({
		...page,
		url: stripControlChars(page.url),
		...(page.finalUrl !== undefined ? { finalUrl: stripControlChars(page.finalUrl) } : {}),
		...(page.title !== undefined ? { title: stripControlChars(page.title) } : {}),
		...(page.reason !== undefined ? { reason: stripControlChars(page.reason) } : {}),
		attempts: page.attempts.map((attempt) => ({
			...attempt,
			...(attempt.reason !== undefined ? { reason: stripControlChars(attempt.reason) } : {}),
		})),
	}));
	const degraded = outcome.degraded.map(stripControlChars);

	const okPages = pages.filter((p) => p.content !== undefined);
	const failedPages = pages.filter((p) => p.content === undefined);

	// 总预算只约束**后续页**：第一页按 max_chars 给足。否则单页 40k + max_chars=40000
	// 时第一页会撞上 30k 总预算、被整页省略，抓取成功却零正文。
	const blocks: string[] = [];
	const included = new Set<(typeof pages)[number]>();
	let omitted = 0;
	let used = 0;
	let budget = TOTAL_BUDGET_CHARS;
	for (const [index, page] of okPages.entries()) {
		const block = renderPage(page, opts.maxChars);
		if (index === 0) {
			budget = Math.max(TOTAL_BUDGET_CHARS, block.length);
			blocks.push(block);
			included.add(page);
			used = block.length;
			continue;
		}
		if (used + block.length > budget) {
			omitted = okPages.length - blocks.length;
			break;
		}
		blocks.push(block);
		included.add(page);
		used += block.length;
	}

	const details: FetchDetails = {
		version: 1,
		maxChars: opts.maxChars,
		status: kind === "ok" || kind === "partial" ? "completed" : "failed",
		pages: displayFetchPages(pages.map((page): FetchPageV1 => {
			const shown = page.content !== undefined && included.has(page);
			return {
				url: page.url,
				status: page.content !== undefined ? "completed" : "failed",
				...(page.finalUrl ? { finalUrl: page.finalUrl } : {}),
				...(page.title ? { title: page.title } : {}),
				// details 里只留**展示层长度**：全文进 session/--mode json 会膨胀到 MB 级，
				// 而缓存里已有全文（需要更多内容就带更大 max_chars 再调）。
				...(shown ? { content: truncateForDetails(page.content as string, opts.maxChars) } : {}),
				// 被总预算省略的页不带正文：details 必须与实际输出一致，否则 session 里
				// 会出现"content 没有正文、details 却有 40k"的自相矛盾。
				...(page.content !== undefined && !shown
					? { omitted: true as const, reason: "omitted (total output budget)" }
					: {}),
				...(page.truncated !== undefined ? { truncated: page.truncated } : {}),
				...(page.totalChars !== undefined ? { totalChars: page.totalChars } : {}),
				...(page.cappedByProvider ? { cappedByProvider: true } : {}),
				...(page.engine ? { engine: page.engine } : {}),
				...(page.cached ? { cached: true } : {}),
				...(page.cachedChars !== undefined ? { cachedChars: page.cachedChars } : {}),
				...(page.reason ? { reason: page.reason } : {}),
				attempts: page.attempts,
			};
		})),
		degraded,
		elapsedMs: opts.elapsedMs ?? outcome.elapsedMs,
		omitted,
		...(outcome.invalid
			? { invalid: { reason: stripControlChars(outcome.invalid.reason), fix: stripControlChars(outcome.invalid.fix) } }
			: {}),
	};

	if (kind === "invalid") {
		const invalid = details.invalid as { reason: string; fix: string };
		return {
			content: `Invalid request: ${invalid.reason}\nFix: ${invalid.fix}`,
			details,
			isError: true,
		};
	}

	if (okPages.length === 0) {
		const lines = failedPages.map((page) => `- ${page.url}: ${page.reason ?? "failed"}`);
		return {
			content: `Could not fetch any of the requested pages.\n\n${lines.join("\n")}\n\nSome sites refuse automated access; try a different source for the same information.`,
			details,
			isError: true,
		};
	}

	let content = blocks.join("\n\n---\n\n");

	if (failedPages.length > 0) {
		content += `\n\nFailed:\n${failedPages.map((page) => `- ${page.url}: ${page.reason ?? "failed"}`).join("\n")}`;
	}
	if (omitted > 0) {
		content += `\n\n${omitted} page(s) omitted (total output budget). Request fewer URLs per call or lower max_chars.`;
	}
	if (details.degraded.length > 0) {
		content += `\n\nDegraded: ${details.degraded.join("; ")}`;
	}

	return { content, details, isError: false };
}

/** 执行中的完整结构；只提供状态、来源与缓存标记，正文只在最终结果交付。 */
export function renderFetchProgress(opts: { maxChars: number; pages: readonly FetchPageV1[]; elapsedMs: number }): FetchDetails {
	const pages = opts.pages.map((page): FetchPageV1 => ({
		url: page.url,
		status: page.status,
		...(page.activeEngine ? { activeEngine: page.activeEngine } : {}),
		...(page.engine ? { engine: page.engine } : {}),
		...(page.cached ? { cached: true } : {}),
		...(page.reason ? { reason: page.reason } : {}),
		attempts: [],
	}));
	return {
		version: 1,
		maxChars: opts.maxChars,
		status: "running",
		pages: displayFetchPages(pages),
		degraded: [],
		elapsedMs: opts.elapsedMs,
		omitted: 0,
	};
}

/** 取消时保留已完成/已失败页的状态；未完成页标为 cancelled，不交付部分正文。 */
export function renderFetchCancelled(opts: { maxChars: number; pages: readonly FetchPageV1[]; elapsedMs: number }): FetchDetails {
	const pages = opts.pages.map((page): FetchPageV1 => {
		const terminal = page.status === "completed" || page.status === "failed";
		return {
			url: page.url,
			status: terminal ? page.status : "cancelled",
			...(page.engine ? { engine: page.engine } : {}),
			...(page.cached ? { cached: true } : {}),
			...(terminal && page.reason ? { reason: page.reason } : {}),
			...(terminal ? {} : { reason: "Cancelled." }),
			attempts: [],
		};
	});
	return {
		version: 1,
		maxChars: opts.maxChars,
		status: "cancelled",
		pages: displayFetchPages(pages),
		degraded: [],
		elapsedMs: opts.elapsedMs,
		omitted: 0,
	};
}

function renderPage(page: FetchedPageResult, maxChars: number): string {
	const content = page.content ?? "";
	const truncatedUpstream = page.truncated === true;
	const reportedTotal = page.totalChars;
	const exactTotal = reportedTotal !== undefined && Number.isSafeInteger(reportedTotal) && reportedTotal >= content.length
		? reportedTotal : undefined;
	// 没有截断标记并不证明正文完整；需要上游确认未截断，或已取得其报告的总长度。
	const complete = !truncatedUpstream && (exactTotal === undefined ? page.truncated === false : exactTotal === content.length);
	const totalLabel = exactTotal ?? `${content.length}${complete ? "" : "+"}`;
	const cut = content.length > maxChars;
	const body = cut ? `${content.slice(0, maxChars - 1)}…` : content;
	const shown = Math.min(body.length, maxChars);

	const lines: string[] = [];
	if (page.title) lines.push(`# ${page.title}`);
	lines.push(page.finalUrl ?? page.url);
	lines.push("");
	lines.push(body);

	const meta: string[] = [];
	if (page.engine) meta.push(`Fetched by: ${page.engine}`);
	if (page.cached) meta.push("served from cache");
	if (cut || truncatedUpstream) {
		const label = `Truncated: ${shown} of ${totalLabel} chars`;
		// cachedChars 是上次请求量，不是正文长度。只有非封顶的上游残页会受此命中门槛限制。
		const lastRequest = page.cachedChars ?? maxChars;
		const available = Math.min(MAX_MAX_CHARS, content.length, truncatedUpstream && !page.cappedByProvider ? lastRequest : MAX_MAX_CHARS);
		if (available > maxChars) {
			const target = complete && available === content.length ? "the full fetched text" : "the fetched portion";
			meta.push(`${label} — call web_fetch again with max_chars=${available} to read ${target} if the cached copy is still available.`);
		} else if (truncatedUpstream && !page.cappedByProvider) {
			// 不只是放宽展示预算：必须超过上次向 provider 请求的量，才不会取回同一份残页。
			const next = Math.min(MAX_MAX_CHARS, Math.ceil(Math.max(lastRequest + 1, maxChars * 2, reportedTotal ?? 0)));
			meta.push(next > Math.max(maxChars, lastRequest)
				? `${label} — call web_fetch again with max_chars=${next} to fetch the page again and try to get more text.`
				: `${label} (no larger request is available with max_chars).`);
		} else {
			meta.push(`${label}${page.cappedByProvider ? "." : " (maximum output per page reached)."}`);
		}
		if (page.cappedByProvider) meta.push("This source cannot return more text for this page.");
	}
	if (meta.length > 0) lines.push("", ...meta);

	return lines.join("\n");
}

/** details 里的正文与 content 对齐（保留 totalChars 供判断）。 */
function truncateForDetails(content: string, maxChars: number): string {
	return content.length > maxChars ? content.slice(0, maxChars) : content;
}
