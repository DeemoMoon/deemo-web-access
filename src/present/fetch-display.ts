/** 默认抓取工具块消费公开数据；不做 IO 或 ANSI 样式，第三方无需依赖此实现。 */
import type { FetchDetailsV1, FetchPageStatusV1, FetchPageV1, FetchStatusV1 } from "../contract/fetch-display.ts";
import { stripControlChars } from "../contract/normalize.ts";

const STATUS_LABEL: Record<FetchStatusV1, string> = {
	running: "抓取中…", completed: "抓取完成", failed: "抓取失败", cancelled: "已取消",
};
const PAGE_LABEL: Record<FetchPageStatusV1, string> = {
	pending: "等待中", running: "抓取中", completed: "完成", failed: "失败", cancelled: "已取消",
};

/** 旧会话没有 v1 字段的 details；保留原有默认布局。 */
export interface LegacyFetchDetails {
	maxChars: number;
	pages: Array<{
		url: string;
		finalUrl?: string;
		title?: string;
		content?: string;
		truncated?: boolean;
		totalChars?: number;
		engine?: string;
		cached?: boolean;
		omitted?: true;
		cachedChars?: number;
		reason?: string;
		attempts: Array<{ engine: string; result: string; reason?: string }>;
	}>;
	degraded: string[];
	elapsedMs: number;
	omitted: number;
	invalid?: { reason: string; fix: string };
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function strings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}
function nonnegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function optionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}
function optionalBoolean(value: unknown): boolean {
	return value === undefined || typeof value === "boolean";
}
function optionalNonnegative(value: unknown): boolean {
	return value === undefined || nonnegative(value);
}
function isAttempt(value: unknown): boolean {
	return record(value) && typeof value.engine === "string" && typeof value.result === "string" && optionalString(value.reason);
}
function isPage(value: unknown): boolean {
	return record(value)
		&& typeof value.url === "string"
		&& typeof value.status === "string"
		&& ["pending", "running", "completed", "failed", "cancelled"].includes(value.status)
		&& optionalString(value.activeEngine) && optionalString(value.finalUrl) && optionalString(value.title)
		&& optionalString(value.content) && optionalBoolean(value.truncated) && optionalNonnegative(value.totalChars)
		&& optionalBoolean(value.cappedByProvider) && optionalString(value.engine) && optionalBoolean(value.cached)
		&& (value.omitted === undefined || value.omitted === true) && optionalNonnegative(value.cachedChars)
		&& optionalString(value.reason) && Array.isArray(value.attempts) && value.attempts.every(isAttempt);
}

/** 历史/外部数据必须先校验，不能仅靠类型断言驱动渲染。 */
export function isFetchDetailsV1(value: unknown): value is FetchDetailsV1 {
	if (!record(value) || value.version !== 1 || !nonnegative(value.maxChars)
		|| typeof value.status !== "string" || !Object.hasOwn(STATUS_LABEL, value.status)
		|| !Array.isArray(value.pages) || !value.pages.every(isPage)
		|| !strings(value.degraded) || !nonnegative(value.elapsedMs)
		|| !Number.isInteger(value.omitted) || !nonnegative(value.omitted)) return false;
	if (value.invalid !== undefined && !(record(value.invalid)
		&& typeof value.invalid.reason === "string" && typeof value.invalid.fix === "string")) return false;
	return true;
}

/** 旧版没有 version/status 的记录，先补临时 v1 字段做同一套结构校验。 */
export function isLegacyFetchDetails(value: unknown): value is LegacyFetchDetails {
	if (!record(value) || "version" in value || !Array.isArray(value.pages) || !Array.isArray(value.degraded)) return false;
	const normalized = {
		...value,
		version: 1,
		status: value.pages.some((page) => record(page) && (page.content !== undefined || page.omitted === true))
			? "completed" : "failed",
		pages: value.pages.map((page) => record(page) ? {
			...page,
			status: page.omitted === true || page.content !== undefined ? "completed" : "failed",
			attempts: page.attempts,
		} : page),
	};
	return isFetchDetailsV1(normalized);
}

/** 公开页字段只保留展示所需值，并剥除网页/上游可控字段里的控制字符。 */
export function displayFetchPages(pages: readonly FetchPageV1[]): FetchPageV1[] {
	return pages.map((page) => ({
		url: stripControlChars(page.url),
		status: page.status,
		...(page.activeEngine ? { activeEngine: stripControlChars(page.activeEngine) } : {}),
		...(page.finalUrl !== undefined ? { finalUrl: stripControlChars(page.finalUrl) } : {}),
		...(page.title !== undefined ? { title: stripControlChars(page.title) } : {}),
		...(page.content !== undefined ? { content: page.content } : {}),
		...(page.truncated !== undefined ? { truncated: page.truncated } : {}),
		...(page.totalChars !== undefined ? { totalChars: page.totalChars } : {}),
		...(page.cappedByProvider ? { cappedByProvider: true } : {}),
		...(page.engine ? { engine: stripControlChars(page.engine) } : {}),
		...(page.cached ? { cached: true } : {}),
		...(page.omitted ? { omitted: true as const } : {}),
		...(page.cachedChars !== undefined ? { cachedChars: page.cachedChars } : {}),
		...(page.reason ? { reason: stripControlChars(page.reason) } : {}),
		attempts: page.attempts.map((attempt) => ({
			engine: stripControlChars(attempt.engine),
			result: stripControlChars(attempt.result),
			...(attempt.reason ? { reason: stripControlChars(attempt.reason) } : {}),
		})),
	}));
}

export function fetchDisplayText(details: FetchDetailsV1, expanded: boolean): string {
	const delivered = details.pages.filter((page) => page.content !== undefined).length;
	const failed = details.pages.filter((page) => page.status === "failed").length;
	const omitted = details.pages.filter((page) => page.omitted).length;
	let head = `${STATUS_LABEL[details.status]} · ${delivered} 页 · ${Math.round(details.elapsedMs)}ms`;
	if (failed > 0) head += ` · ${failed} 页失败`;
	if (omitted > 0) head += ` · 省略 ${omitted}`;
	const lines = [head];
	if (details.invalid) {
		lines.push(details.invalid.reason, `修复：${details.invalid.fix}`);
	}
	const shown = expanded ? details.pages : details.pages.slice(0, 3);
	for (const page of shown) {
		if (page.title) {
			lines.push(page.title, `  ${page.finalUrl ?? page.url}`);
		} else {
			lines.push(page.url);
		}
		const meta = [PAGE_LABEL[page.status]];
		if (page.activeEngine) meta.push(page.activeEngine);
		else if (page.engine) meta.push(page.engine);
		if (page.cached) meta.push("缓存");
		if (page.omitted) meta.push("已省略（总预算）");
		else if (page.content !== undefined) meta.push(`${page.content.length} 字符`);
		if (page.reason && (page.status === "failed" || page.omitted)) meta.push(page.reason);
		lines.push(`  ${meta.join(" · ")}`);
	}
	if (shown.length < details.pages.length) lines.push(`… 还有 ${details.pages.length - shown.length} 页`);
	if (details.degraded.length > 0) lines.push(`降级：${details.degraded.join("；")}`);
	return lines.map(stripControlChars).join("\n");
}
