/**
 * web_fetch 的 canonical 层：入参归一化。
 *
 * 与 `canonical.ts` 的搜索版同构，但归一化的是 **URL 列表**而不是查询语义：
 * 只接受 http(s)、去 fragment（不参与请求）、去重保序、数量收敛。
 *
 * 刻意不做的事：
 *   - 不解析/不校验内网地址（provider 抓取发生在对方网络，见设计文档 D1）
 *   - 不跟随重定向（那是 provider 的事，最终 URL 由 provider 回报）
 */

const MAX_URLS = 10;

export interface FetchInput {
	/** 单 URL 便捷入口（与 `urls` 折叠成同一列表） */
	url?: string;
	urls?: string[];
	/** 每页字符上限 */
	max_chars?: number;
}

export interface FetchRequest {
	/** 已归一化：绝对 URL、去 fragment、去重、保序 */
	urls: string[];
	/** 已 clamp 到 [1000, 200000]，默认 20000 */
	maxChars: number;
	/** 被丢弃的非法/不可用 URL（必须让调用方上报，不能静默） */
	dropped: string[];
}

export type FetchRequestResult =
	| { ok: true; request: FetchRequest }
	| { ok: false; reason: string; fix: string };

/** 每页默认字符上限（约 5k token，够读完一篇文档）。 */
export const DEFAULT_MAX_CHARS = 20_000;
export const MIN_MAX_CHARS = 1_000;
export const MAX_MAX_CHARS = 200_000;

/**
 * 归一化成 FetchRequest。
 *
 * 失败返回**可执行**的 reason + fix（Anthropic 原则）：模型看得懂就能改。
 */
export function toFetchRequest(input: FetchInput): FetchRequestResult {
	const raw = [...(input.urls ?? []), ...(input.url ? [input.url] : [])];
	if (raw.length === 0) {
		return { ok: false, reason: "no URL given", fix: 'pass `url: "https://…"` or `urls: [...]`' };
	}

	const seen = new Set<string>();
	const urls: string[] = [];
	const rejected: string[] = [];

	for (const value of raw) {
		const normalized = normalizeUrl(value);
		if (!normalized) {
			rejected.push(value);
			continue;
		}
		if (seen.has(normalized)) continue;
		seen.add(normalized);
		urls.push(normalized);
	}

	if (urls.length === 0) {
		return {
			ok: false,
			reason: `none of the given values is a usable http(s) URL (${rejected.slice(0, 3).join(", ")})`,
			fix: "pass absolute http:// or https:// URLs",
		};
	}
	if (urls.length > MAX_URLS) {
		return {
			ok: false,
			reason: `${urls.length} URLs given; at most ${MAX_URLS} are accepted per call`,
			fix: `split into several web_fetch calls of at most ${MAX_URLS} URLs`,
		};
	}

	const maxChars = clampMaxChars(input.max_chars);
	return { ok: true, request: { urls, maxChars, dropped: rejected } };
}

/** 绝对 http(s) URL；去 fragment（# 之后的片段不参与请求）。 */
export function normalizeUrl(value: string): string | null {
	const trimmed = value.trim();
	if (!trimmed) return null;
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	url.hash = "";
	return url.href;
}

export function clampMaxChars(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_CHARS;
	return Math.min(MAX_MAX_CHARS, Math.max(MIN_MAX_CHARS, Math.trunc(value)));
}
