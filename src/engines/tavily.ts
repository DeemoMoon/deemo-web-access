/**
 * Tavily API 封装：搜索与内容提取。
 *
 * 所属层次：**wire 层**（src/engines/）。只负责请求构造、参数校验、响应解析与错误对象；
 * 跨引擎语义在 src/contract/，选择与降级在 src/router/。
 * - `searchTavily()`：调用 `POST /search`，按 query 搜索网页。
 * - `extractTavily()`：调用 `POST /extract`，读取已知 URL 的正文或相关片段。
 *
 * 两者都负责发请求、校验参数，并把 Tavily 的原始响应归一化成稳定结构。
 *
 * 认证：读取环境变量 `TAVILY_API_KEY`，通过 `Authorization: Bearer` 发送。
 *
 * @see https://docs.tavily.com/documentation/api-reference/endpoint/search
 * @see https://docs.tavily.com/documentation/api-reference/endpoint/extract
 * @see https://docs.tavily.com/documentation/best-practices/best-practices-search
 * @see https://docs.tavily.com/documentation/best-practices/best-practices-extract
 */

import { asNumber, asString, isRecord, redactSecret, retryAfterHeader, PROVIDER_RESPONSE_MAX_CHARS } from "./primitives.ts";
import { isValidCalendarParts } from "./dates.ts";

/** Tavily 的搜索深度，影响延迟、相关性和 credits。 */
export type TavilySearchDepth = "basic" | "advanced" | "fast" | "ultra-fast";

/** Tavily 的搜索主题。 */
export type TavilyTopic = "general" | "news" | "finance";

/** Tavily 的相对时间范围。 */
export type TavilyTimeRange = "day" | "week" | "month" | "year";

/** Tavily 的答案模式：true/basic 为快速答案，advanced 为详细答案。 */
export type TavilyAnswer = boolean | "basic" | "advanced";

/** Tavily 的正文返回模式：true/markdown 返回 markdown，text 返回纯文本。 */
export type TavilyRawContent = boolean | "markdown" | "text";

/** `searchTavily()` 的入参。 */
export interface TavilySearchOptions {
	/**
	 * 搜索词。
	 *
	 * Tavily 最佳实践建议控制在 1500 字符以内；复杂问题拆成多个独立搜索。
	 */
	query: string;
	/** 返回条数，对应 `max_results`，0–20；不传时由 Tavily 使用默认值 10。 */
	count?: number;
	/** 搜索深度；不传时由 Tavily 使用 `basic`。`advanced` 消耗 2 credits。 */
	searchDepth?: TavilySearchDepth;
	/** 每条结果的片段数，1–3；`ultra-fast` 不支持。 */
	chunksPerSource?: number;
	/** 搜索主题；`news` 会自动包含发布时间。 */
	topic?: TavilyTopic;

	/** 只在这些域名内搜索，最多 300 个。 */
	includeDomains?: string[];
	/** 排除这些域名，最多 150 个。 */
	excludeDomains?: string[];

	/** 相对时间范围，例如最近一周。 */
	timeRange?: TavilyTimeRange;
	/** 发布时间下界，格式 `YYYY-MM-DD`。 */
	startDate?: string;
	/** 发布时间上界，格式 `YYYY-MM-DD`。 */
	endDate?: string;
	/** 是否在结果里返回 `published_date`；`topic: "news"` 时自动开启。 */
	includePublishedDate?: boolean;
	/** 是否严格过滤发布时间窗口外的结果；会同时开启 `includePublishedDate`。 */
	filterByPublishedDate?: boolean;
	/** 缓存副本的最大年龄（小时）：-1 只用缓存，0 实时读取，最大 720。 */
	maxAgeHours?: number;

	/** 是否让 Tavily 生成答案。 */
	includeAnswer?: TavilyAnswer;
	/** 是否返回整页正文；会增加 payload 和延迟。 */
	includeRawContent?: TavilyRawContent;

	/** 用于取消请求。 */
	signal?: AbortSignal;
}

/** 单条搜索结果，已从 Tavily 的原始字段归一化。 */
export interface TavilySearchResult {
	/** Tavily 的文档 ID；API 返回时才有。 */
	id?: string;
	/** 页面标题；缺失时回退为 URL。 */
	title: string;
	/** 页面地址。 */
	url: string;
	/** 与查询相关的片段；来自 Tavily 的 `content`，多片段用 `[...]` 连接。 */
	snippet?: string;
	/** 相关性评分，越高越相关。 */
	score?: number;
	/** 整页正文；只有请求了 `includeRawContent` 时才有。 */
	rawContent?: string;
	/** Tavily 估计的发布时间；原样保留 Tavily 的字符串格式。 */
	publishedAt?: string;
}

/** `searchTavily()` 的返回值。 */
export interface TavilySearchResponse {
	/** Tavily 实际执行的 query。 */
	query: string;
	/** Tavily 生成的答案；只有请求了 `includeAnswer` 时才有。 */
	answer?: string;
	/** 搜索结果，按相关性排序。 */
	results: TavilySearchResult[];
	/** 服务端处理耗时，单位秒。 */
	responseTime?: number;
	/** Tavily 请求 ID，反馈问题时使用。 */
	requestId?: string;
	/** 本次调用消耗的 credits。内部始终请求 `include_usage`。 */
	usage?: { credits?: number };
}

/** `extractTavily()` 的入参。 */
export interface TavilyExtractOptions {
	/**
	 * 要提取的页面，1–20 个。
	 * 每个必须是 `http`/`https` 绝对 URL；重复 URL 会先去重。
	 * 任一 URL 非法会在本地直接拒绝整个调用，不会进入 `failedResults`。
	 */
	urls: string[];
	/**
	 * 用于对提取出的 chunks 重排的查询。
	 * 提供后 `content` 是重排后的片段，而不是整页；不传则返回完整正文。
	 */
	query?: string;
	/** 每条 URL 返回几个相关 chunk，1–5；必须配合 `query`。 */
	chunksPerSource?: number;
	/**
	 * 提取深度；`advanced` 能处理表格和复杂页面，但更慢。
	 * 计费：basic 每 5 个成功 URL 1 credit；advanced 每 5 个成功 URL 2 credits。
	 */
	extractDepth?: "basic" | "advanced";
	/** 正文格式；默认 `markdown`，`text` 可能更慢。 */
	format?: "markdown" | "text";
	/** 是否在结果里返回 `published_date`；beta 功能。 */
	includePublishedDate?: boolean;
	/**
	 * 单个 URL 的服务端提取超时，单位秒，1–60。
	 * 不传时 basic 默认 10 秒，advanced 默认 30 秒。
	 */
	timeout?: number;
	/** 用于取消请求。 */
	signal?: AbortSignal;
}

/** 单个 URL 的提取结果。 */
export interface TavilyExtractedPage {
	/** 页面地址。 */
	url: string;
	/**
	 * 提取到的内容，来自 Tavily 的 `raw_content`。
	 * 不传 `query` 时是完整正文；传了 `query` 时是重排后的 chunks。
	 */
	content?: string;
	/** Tavily 估计的发布时间；原样保留 Tavily 的字符串格式。 */
	publishedAt?: string;
}

/** 单个 URL 的提取失败信息。 */
export interface TavilyFailedResult {
	/** 失败的 URL。 */
	url: string;
	/** 失败原因。 */
	error: string;
}

/** `extractTavily()` 的返回值。 */
export interface TavilyExtractResponse {
	/** 成功提取的页面；输出顺序不保证，按 `url` 匹配。 */
	results: TavilyExtractedPage[];
	/** 失败的 URL；全部成功时为空数组。 */
	failedResults: TavilyFailedResult[];
	/** 服务端处理耗时，单位秒。 */
	responseTime?: number;
	/** Tavily 请求 ID，反馈问题时使用。 */
	requestId?: string;
	/** 本次调用消耗的 credits；未达到计费阈值时可能为 0。 */
	usage?: { credits?: number };
}

/** `TavilyError` 携带的结构化错误信息。 */
export interface TavilyErrorDetails {
	/** HTTP 状态码；本地校验或网络错误时为空。 */
	status?: number;
	/** 参数校验失败时，出错的参数名。 */
	param?: string;
	/** Tavily 请求 ID，反馈问题时使用。 */
	requestId?: string;
	/** 原样重试是否可能成功。 */
	retryable?: boolean;
	/** 建议等待的秒数，来自 `Retry-After` 头。 */
	retryAfterSeconds?: number;
	/**
	 * 原始 `detail`：422 为数组；extract 400 为 `{ error, failed_results }` 对象；
	 * 其他情况可能是字符串。
	 */
	details?: unknown;
	/** 底层原始错误，例如 fetch 抛出的网络错误；仅用于排障。 */
	cause?: unknown;
}

/**
 * Tavily 调用失败的统一错误类型。
 *
 * Tavily 没有稳定的机器可读错误 tag，因此按 HTTP 状态码和 `retryable` 分支。
 */
export class TavilyError extends Error {
	/** HTTP 状态码；本地校验或网络错误时为空。 */
	readonly status?: number;
	/** 参数校验失败时，出错的参数名。 */
	readonly param?: string;
	/** Tavily 请求 ID，反馈问题时使用。 */
	readonly requestId?: string;
	/** 原样重试是否可能成功。 */
	readonly retryable?: boolean;
	/** 建议等待的秒数，来自 `Retry-After` 头。 */
	readonly retryAfterSeconds?: number;
	/**
	 * 原始 `detail`：422 为数组；extract 400 为 `{ error, failed_results }` 对象；
	 * 其他情况可能是字符串。
	 */
	readonly details?: unknown;
	/** 底层原始错误，例如 fetch 抛出的网络错误；仅用于排障。 */
	readonly cause?: unknown;

	constructor(message: string, details: TavilyErrorDetails = {}) {
		super(message);
		this.name = "TavilyError";
		this.status = details.status;
		this.param = details.param;
		this.requestId = details.requestId;
		this.retryable = details.retryable;
		this.retryAfterSeconds = details.retryAfterSeconds;
		this.details = details.details;
		this.cause = details.cause;
	}
}

const API_BASE_URL = "https://api.tavily.com";
const MAX_RESULTS = 20;
const MAX_INCLUDE_DOMAINS = 300;
const MAX_EXCLUDE_DOMAINS = 150;
const MAX_EXTRACT_URLS = 20;
const MIN_MAX_AGE_HOURS = -1;
const MAX_MAX_AGE_HOURS = 720;
const MIN_CHUNKS_PER_SOURCE = 1;
const MAX_CHUNKS_PER_SOURCE = 3;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 引擎侧的硬上限（校验用）导出**仅为可执行约束**：`contract/capabilities/tavily.ts`
 * 的 `cap` 必须与这里相等，否则一次"看起来无害"的 manifest 调整会让本引擎抛
 * `param` 错误 —— 而同一个参数错误在 exa 是 hard、在 tavily 是 soft，后果更难查。
 * 断言在 `test/contract/limits.test.ts`。
 */
export const TAVILY_LIMITS = {
	results: MAX_RESULTS,
	includeDomains: MAX_INCLUDE_DOMAINS,
	excludeDomains: MAX_EXCLUDE_DOMAINS,
	extractUrls: MAX_EXTRACT_URLS,
} as const;

/** 把数字或数字字符串转成有限数字；用于 `response_time` 这类字段。 */
function asNumberLike(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

/** 检查 `YYYY-MM-DD` 是否是真实存在的日历日期。 */
function isValidCalendarDate(value: string): boolean {
	const [yearText, monthText, dayText] = value.split("-");
	return isValidCalendarParts(Number(yearText), Number(monthText), Number(dayText));
}

/** 校验并清理日期字符串，只接受 `YYYY-MM-DD`。 */
function normalizeDate(value: unknown, param: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !ISO_DATE.test(value.trim()) || !isValidCalendarDate(value.trim())) {
		throw new TavilyError(`${param} must be a valid date in YYYY-MM-DD format`, {
			param,
			retryable: false,
		});
	}
	return value.trim();
}

/** 校验并清理域名列表；会 trim 和去重。 */
function normalizeDomains(value: unknown, param: string, max: number): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) {
		throw new TavilyError(`${param} must be an array of up to ${max} strings`, {
			param,
			retryable: false,
		});
	}

	const domains = value.map((item, index) => {
		if (typeof item !== "string" || !item.trim()) {
			throw new TavilyError(`${param}[${index}] must be a non-empty string`, {
				param: `${param}[${index}]`,
				retryable: false,
			});
		}

		const domain = item.trim();
		// 允许 example.com、example.com/path、*.example.com；拒绝 scheme、空白、query、fragment。
		if (/\s/.test(domain) || domain.includes("://") || /^[a-z][a-z0-9+.-]*:/i.test(domain) || /[?#]/.test(domain)) {
			throw new TavilyError(
				`${param}[${index}] must be a domain or domain path without scheme, whitespace, query or fragment`,
				{
					param: `${param}[${index}]`,
					retryable: false,
				},
			);
		}

		return domain;
	});

	const unique = [...new Set(domains)];
	if (unique.length > max) {
		throw new TavilyError(`${param} must contain at most ${max} unique strings`, {
			param,
			retryable: false,
		});
	}

	return unique;
}

/** 校验并清理 extract 的 URL 列表；去重并保持首次出现顺序。 */
function normalizeExtractUrls(value: unknown): string[] {
	if (!Array.isArray(value) || value.length < 1) {
		throw new TavilyError(`urls must be an array of 1 to ${MAX_EXTRACT_URLS} URLs`, {
			param: "urls",
			retryable: false,
		});
	}

	const urls = value.map((item, index) => {
		const param = `urls[${index}]`;

		if (typeof item !== "string" || !item.trim()) {
			throw new TavilyError(`${param} must be a non-empty string`, {
				param,
				retryable: false,
			});
		}

		const url = item.trim();
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			throw new TavilyError(`${param} must be an absolute URL`, {
				param,
				retryable: false,
			});
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new TavilyError(`${param} must use http or https`, {
				param,
				retryable: false,
			});
		}

		return url;
	});

	const unique = [...new Set(urls)];
	if (unique.length > MAX_EXTRACT_URLS) {
		throw new TavilyError(`urls must contain 1 to ${MAX_EXTRACT_URLS} unique URLs after deduplication`, {
			param: "urls",
			retryable: false,
		});
	}

	return unique;
}

/** 递归脱敏 JSON 值，用于错误响应里的 detail。 */
function redactValue(value: unknown, secret: string | undefined): unknown {
	if (!secret) return value;
	if (typeof value === "string") return value.replaceAll(secret, "[redacted]");
	if (Array.isArray(value)) return value.map((item) => redactValue(item, secret));
	if (isRecord(value)) {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, redactValue(item, secret)]),
		);
	}
	return value;
}

/** 读取并校验 API key。 */
function getTavilyApiKey(): string {
	const apiKey = process.env.TAVILY_API_KEY?.trim();

	if (!apiKey) {
		throw new TavilyError("TAVILY_API_KEY is not set", {
			param: "TAVILY_API_KEY",
			retryable: false,
		});
	}
	if (!/^[\x20-\x7E]+$/.test(apiKey)) {
		throw new TavilyError("TAVILY_API_KEY contains characters that are not valid in an HTTP header", {
			param: "TAVILY_API_KEY",
			retryable: false,
		});
	}

	return apiKey;
}

/** 从 Tavily 错误体中提取可读的错误信息。 */
function extractErrorMessage(parsed: Record<string, unknown> | undefined, body: string, status: number): string {
	if (parsed) {
		const detail = parsed.detail;

		if (typeof detail === "string" && detail.trim()) return detail.trim();

		if (isRecord(detail)) {
			if (typeof detail.error === "string" && detail.error.trim()) return detail.error.trim();
			if (isRecord(detail.error)) {
				const message = asString(detail.error.message) ?? asString(detail.error.error);
				if (message) return message;
			}
		}

		if (Array.isArray(detail)) {
			const messages = detail.flatMap((item) => {
				if (!isRecord(item)) return [];
				const message = asString(item.msg) ?? asString(item.message);
				if (!message) return [];
				const location = Array.isArray(item.loc)
					? item.loc.filter((part) => typeof part === "string" || typeof part === "number").join(".")
					: undefined;
				return [location ? `${location}: ${message}` : message];
			});
			if (messages.length > 0) return messages.join("; ");
		}

		if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
		if (isRecord(parsed.error)) {
			const message = asString(parsed.error.message) ?? asString(parsed.error.error);
			if (message) return message;
		}
	}

	return body.trim().slice(0, 400) || `HTTP ${status}`;
}

/** 构造表示“响应格式不符合预期”的错误。 */
function invalidResponse(response: Response, reason: string, body?: string): TavilyError {
	let requestId = response.headers.get("x-request-id") ?? undefined;

	if (!requestId && body) {
		try {
			const value: unknown = JSON.parse(body);
			if (isRecord(value)) {
				requestId = asString(value.request_id) ?? asString(value.requestId);
			}
		} catch {
			// body 不是 JSON，忽略。
		}
	}

	const retryable =
		response.status === 200 ||
		response.status === 408 ||
		response.status === 429 ||
		response.status === 434 ||
		response.status >= 500;

	return new TavilyError(`Tavily returned an invalid response (HTTP ${response.status}): ${reason}`, {
		status: response.status,
		requestId,
		retryable,
	});
}

/** 把 Tavily 的错误响应体转换成 `TavilyError`。 */
function toTavilyError(status: number, body: string, headers: Headers, secret?: string): TavilyError {
	let parsed: Record<string, unknown> | undefined;
	try {
		const value: unknown = JSON.parse(body);
		if (isRecord(value)) parsed = value;
	} catch {
		// 非 JSON 错误体按纯文本处理。
	}

	const message = redactSecret(extractErrorMessage(parsed, body, status), secret);
	const retryable = status === 408 || status === 429 || status === 434 || status >= 500;
	const details = parsed?.detail === undefined ? undefined : redactValue(parsed.detail, secret);

	return new TavilyError(`Tavily API error (HTTP ${status}): ${message}`, {
		status,
		requestId:
			asString(parsed?.request_id) ?? asString(parsed?.requestId) ?? headers.get("x-request-id") ?? undefined,
		retryable,
		retryAfterSeconds: retryAfterHeader(headers),
		details,
	});
}

/** 解析并校验 Tavily 的 200 响应。 */
function parseResponseBody(
	body: string,
	response: Response,
	fallbackQuery: string,
): TavilySearchResponse {
	let value: unknown;
	try {
		value = JSON.parse(body);
	} catch {
		throw invalidResponse(response, "body is not valid JSON", body);
	}

	const invalid = (reason: string) => invalidResponse(response, reason, body);

	if (!isRecord(value)) {
		throw invalid("body is not a JSON object");
	}
	if (!Array.isArray(value.results)) {
		throw invalid("results must be an array");
	}

	const results = value.results.map((item): TavilySearchResult => {
		if (!isRecord(item)) {
			throw invalid("each result must be an object");
		}

		const url = asString(item.url);
		if (!url) {
			throw invalid("each result must include a non-empty url");
		}

		const result: TavilySearchResult = {
			title: asString(item.title) ?? url,
			url,
		};

		const id = asString(item.id);
		if (id) result.id = id;

		const snippet = asString(item.content);
		if (snippet) result.snippet = snippet;

		const score = asNumber(item.score);
		if (score !== undefined) result.score = score;

		const rawContent = asString(item.raw_content);
		if (rawContent) result.rawContent = rawContent;

		// 不做 ISO 归一化，保留 Tavily 返回的原始日期字符串。
		const publishedAt = asString(item.published_date);
		if (publishedAt) result.publishedAt = publishedAt;

		return result;
	});

	const credits = isRecord(value.usage) ? asNumberLike(value.usage.credits) : undefined;
	const usage = credits !== undefined ? { credits } : undefined;
	const answer = asString(value.answer);

	return {
		query: asString(value.query) ?? fallbackQuery,
		...(answer ? { answer } : {}),
		results,
		responseTime: asNumberLike(value.response_time),
		requestId: asString(value.request_id) ?? response.headers.get("x-request-id") ?? undefined,
		...(usage ? { usage } : {}),
	};
}

/** 解析并校验 Tavily extract 的 200 响应。 */
function parseExtractResponseBody(body: string, response: Response): TavilyExtractResponse {
	let value: unknown;
	try {
		value = JSON.parse(body);
	} catch {
		throw invalidResponse(response, "body is not valid JSON", body);
	}

	const invalid = (reason: string) => invalidResponse(response, reason, body);

	if (!isRecord(value)) {
		throw invalid("body is not a JSON object");
	}
	if (!Array.isArray(value.results)) {
		throw invalid("results must be an array");
	}
	if (value.failed_results !== undefined && value.failed_results !== null && !Array.isArray(value.failed_results)) {
		throw invalid("failed_results must be an array");
	}

	const results = value.results.map((item): TavilyExtractedPage => {
		if (!isRecord(item)) {
			throw invalid("each result must be an object");
		}

		const url = asString(item.url);
		if (!url) {
			throw invalid("each result must include a non-empty url");
		}

		const page: TavilyExtractedPage = { url };

		const content = asString(item.raw_content);
		if (content) page.content = content;

		// 不做 ISO 归一化，保留 Tavily 返回的原始日期字符串。
		const publishedAt = asString(item.published_date);
		if (publishedAt) page.publishedAt = publishedAt;

		return page;
	});

	const failedResults = (value.failed_results ?? []).map((item): TavilyFailedResult => {
		if (!isRecord(item)) {
			throw invalid("each failed result must be an object");
		}

		const url = asString(item.url);
		if (!url) {
			throw invalid("each failed result must include a non-empty url");
		}

		return {
			url,
			error: asString(item.error) ?? "Unknown error",
		};
	});

	const credits = isRecord(value.usage) ? asNumberLike(value.usage.credits) : undefined;
	const usage = credits !== undefined ? { credits } : undefined;

	return {
		results,
		failedResults,
		responseTime: asNumberLike(value.response_time),
		requestId: asString(value.request_id) ?? response.headers.get("x-request-id") ?? undefined,
		...(usage ? { usage } : {}),
	};
}

/** 向 Tavily 发 POST，统一处理网络失败和响应体读取失败。 */
async function postTavily(
	path: string,
	payload: unknown,
	signal: AbortSignal | undefined,
	apiKey: string,
): Promise<{ body: string; response: Response }> {
	const response = await fetch(`${API_BASE_URL}${path}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify(payload),
		signal,
	}).catch((error: unknown) => {
		if (signal?.aborted) throw error;

		const reason = error instanceof Error ? error.message : String(error);
		const safeReason = redactSecret(reason, apiKey);
		throw new TavilyError(`Tavily request failed: ${safeReason}`, {
			retryable: true,
			cause: safeReason === reason ? error : new Error(safeReason),
		});
	});

	let body: string;
	try {
		body = await response.text();
	} catch (error) {
		if (signal?.aborted) throw error;

		const reason = error instanceof Error ? error.message : String(error);
		const safeReason = redactSecret(reason, apiKey);
		const retryable =
			response.status === 200 ||
			response.status === 408 ||
			response.status === 429 ||
			response.status === 434 ||
			response.status >= 500;

		throw new TavilyError(`Failed to read Tavily response: ${safeReason}`, {
			status: response.status,
			requestId: response.headers.get("x-request-id") ?? undefined,
			retryable,
			cause: safeReason === reason ? error : new Error(safeReason),
		});
	}

	if (body.length > PROVIDER_RESPONSE_MAX_CHARS) {
		throw invalidResponse(response, "response body too large");
	}
	return { body, response };
}

/**
 * 使用 Tavily 搜索网页。
 *
 * 默认请求尽量小：不传 `count` / `searchDepth` / `topic` 时由 Tavily 使用默认值，
 * 不默认开启答案、正文、日期过滤。内部始终发送 `include_usage: true`，
 * 因此返回 `usage.credits`。
 *
 * ## 参数
 *
 * - `query`（必填）：搜索词，不能为空。Tavily 建议控制在 1500 字符以内。
 * - `count`：对应 `max_results`，0–20；不传时使用默认值 10。
 * - `searchDepth`：`basic`（默认）/ `advanced` / `fast` / `ultra-fast`。
 * - `chunksPerSource`：每条结果的片段数，1–3；`ultra-fast` 不支持。
 * - `topic`：`general` / `news` / `finance`。
 * - `includeDomains` / `excludeDomains`：域名过滤。
 * - `timeRange` / `startDate` / `endDate`：发布时间过滤。
 * - `includePublishedDate` / `filterByPublishedDate`：控制是否返回、是否严格过滤日期。
 * - `maxAgeHours`：缓存副本新鲜度，-1 到 720。
 * - `includeAnswer`：是否生成答案。
 * - `includeRawContent`：是否返回整页正文。
 * - `signal`：取消请求。
 *
 * ## 返回
 *
 * `results` 已归一化为 `{ id, title, url, snippet, score, rawContent, publishedAt }`。
 * `snippet` 来自 Tavily 的 `content`；`rawContent` 来自 `raw_content`；
 * `publishedAt` 保留 Tavily 原始字符串，不做 ISO 归一化。
 *
 * ## 错误处理
 *
 * 失败时统一抛出 {@link TavilyError}：
 * - 400/401/422：参数或认证错误，不要重试。
 * - 429：按 `retryAfterSeconds` 等待后重试。
 * - 432/433：key 或套餐限额，不要重试。
 * - 434：Flex tier 容量不足，可稍后重试。
 * - 5xx：可重试。
 *
 * 本函数不自动重试，是否重试由调用方决定。
 *
 * @param options 搜索参数，见 {@link TavilySearchOptions}。
 * @returns 归一化后的搜索结果，见 {@link TavilySearchResponse}。
 * @throws {TavilyError} 参数非法、缺少 key、网络失败、HTTP 非 2xx 或响应格式错误时抛出。
 * @throws {DOMException} 当传入的 `signal` 被中止或超时时，保留原始 `AbortError` / `TimeoutError`。
 *
 * @example 基本调用
 * ```ts
 * const { results } = await searchTavily({
 *   query: "latest TypeScript release notes",
 *   count: 5,
 * });
 *
 * for (const result of results) {
 *   console.log(result.title, result.url, result.score);
 * }
 * ```
 *
 * @example 带答案和正文
 * ```ts
 * const { answer, results } = await searchTavily({
 *   query: "Tavily pricing plans",
 *   searchDepth: "advanced",
 *   includeAnswer: "advanced",
 *   includeRawContent: "markdown",
 *   includeDomains: ["tavily.com"],
 * });
 * ```
 */
export async function searchTavily(options: TavilySearchOptions): Promise<TavilySearchResponse> {
	if (!isRecord(options)) {
		throw new TavilyError("options must be an object", {
			param: "options",
			retryable: false,
		});
	}

	const {
		query,
		count,
		searchDepth,
		chunksPerSource,
		topic,
		includeDomains,
		excludeDomains,
		timeRange,
		startDate,
		endDate,
		includePublishedDate,
		filterByPublishedDate,
		maxAgeHours,
		includeAnswer,
		includeRawContent,
		signal,
	} = options;

	if (typeof query !== "string" || !query.trim()) {
		throw new TavilyError("query must be a non-empty string", {
			param: "query",
			retryable: false,
		});
	}
	const normalizedQuery = query.trim();

	if (count !== undefined && (!Number.isInteger(count) || count < 0 || count > MAX_RESULTS)) {
		throw new TavilyError(`count must be an integer between 0 and ${MAX_RESULTS}`, {
			param: "count",
			retryable: false,
		});
	}
	if (
		searchDepth !== undefined &&
		searchDepth !== "basic" &&
		searchDepth !== "advanced" &&
		searchDepth !== "fast" &&
		searchDepth !== "ultra-fast"
	) {
		throw new TavilyError('searchDepth must be "basic", "advanced", "fast" or "ultra-fast"', {
			param: "searchDepth",
			retryable: false,
		});
	}
	if (
		chunksPerSource !== undefined &&
		(!Number.isInteger(chunksPerSource) ||
			chunksPerSource < MIN_CHUNKS_PER_SOURCE ||
			chunksPerSource > MAX_CHUNKS_PER_SOURCE)
	) {
		throw new TavilyError(`chunksPerSource must be an integer between ${MIN_CHUNKS_PER_SOURCE} and ${MAX_CHUNKS_PER_SOURCE}`, {
			param: "chunksPerSource",
			retryable: false,
		});
	}
	if (searchDepth === "ultra-fast" && chunksPerSource !== undefined) {
		throw new TavilyError("chunksPerSource is not supported by ultra-fast search", {
			param: "chunksPerSource",
			retryable: false,
		});
	}
	if (topic !== undefined && topic !== "general" && topic !== "news" && topic !== "finance") {
		throw new TavilyError('topic must be "general", "news" or "finance"', {
			param: "topic",
			retryable: false,
		});
	}
	if (
		timeRange !== undefined &&
		timeRange !== "day" &&
		timeRange !== "week" &&
		timeRange !== "month" &&
		timeRange !== "year"
	) {
		throw new TavilyError('timeRange must be "day", "week", "month" or "year"', {
			param: "timeRange",
			retryable: false,
		});
	}
	if (includePublishedDate !== undefined && typeof includePublishedDate !== "boolean") {
		throw new TavilyError("includePublishedDate must be a boolean", {
			param: "includePublishedDate",
			retryable: false,
		});
	}
	if (filterByPublishedDate !== undefined && typeof filterByPublishedDate !== "boolean") {
		throw new TavilyError("filterByPublishedDate must be a boolean", {
			param: "filterByPublishedDate",
			retryable: false,
		});
	}
	if (
		maxAgeHours !== undefined &&
		(!Number.isInteger(maxAgeHours) ||
			maxAgeHours < MIN_MAX_AGE_HOURS ||
			maxAgeHours > MAX_MAX_AGE_HOURS)
	) {
		throw new TavilyError(`maxAgeHours must be an integer between ${MIN_MAX_AGE_HOURS} and ${MAX_MAX_AGE_HOURS}`, {
			param: "maxAgeHours",
			retryable: false,
		});
	}
	if (
		includeAnswer !== undefined &&
		typeof includeAnswer !== "boolean" &&
		includeAnswer !== "basic" &&
		includeAnswer !== "advanced"
	) {
		throw new TavilyError('includeAnswer must be a boolean, "basic" or "advanced"', {
			param: "includeAnswer",
			retryable: false,
		});
	}
	if (
		includeRawContent !== undefined &&
		typeof includeRawContent !== "boolean" &&
		includeRawContent !== "markdown" &&
		includeRawContent !== "text"
	) {
		throw new TavilyError('includeRawContent must be a boolean, "markdown" or "text"', {
			param: "includeRawContent",
			retryable: false,
		});
	}

	const normalizedIncludeDomains = normalizeDomains(includeDomains, "includeDomains", MAX_INCLUDE_DOMAINS);
	const normalizedExcludeDomains = normalizeDomains(excludeDomains, "excludeDomains", MAX_EXCLUDE_DOMAINS);
	const normalizedStartDate = normalizeDate(startDate, "startDate");
	const normalizedEndDate = normalizeDate(endDate, "endDate");

	if (normalizedStartDate && normalizedEndDate && normalizedStartDate > normalizedEndDate) {
		throw new TavilyError("startDate must not be after endDate", {
			param: "startDate",
			retryable: false,
		});
	}

	const apiKey = getTavilyApiKey();

	const payload = {
		query: normalizedQuery,
		...(count !== undefined ? { max_results: count } : {}),
		...(searchDepth !== undefined ? { search_depth: searchDepth } : {}),
		...(chunksPerSource !== undefined ? { chunks_per_source: chunksPerSource } : {}),
		...(topic !== undefined ? { topic } : {}),
		...(normalizedIncludeDomains?.length ? { include_domains: normalizedIncludeDomains } : {}),
		...(normalizedExcludeDomains?.length ? { exclude_domains: normalizedExcludeDomains } : {}),
		...(timeRange !== undefined ? { time_range: timeRange } : {}),
		...(normalizedStartDate ? { start_date: normalizedStartDate } : {}),
		...(normalizedEndDate ? { end_date: normalizedEndDate } : {}),
		...(includePublishedDate === true ? { include_published_date: true } : {}),
		...(filterByPublishedDate === true ? { filter_by_published_date: true } : {}),
		...(maxAgeHours !== undefined ? { max_age_hours: maxAgeHours } : {}),
		...(includeAnswer !== undefined ? { include_answer: includeAnswer } : {}),
		...(includeRawContent !== undefined ? { include_raw_content: includeRawContent } : {}),
		// 不额外收费，但能拿到 credits；统一开启，便于成本统计。
		include_usage: true,
	};

	const { body, response } = await postTavily("/search", payload, signal, apiKey);

	if (!response.ok) {
		throw toTavilyError(response.status, body, response.headers, apiKey);
	}

	return parseResponseBody(body, response, normalizedQuery);
}

/**
 * 使用 Tavily Extract 读取已知 URL 的页面内容。
 *
 * 与 `searchTavily()` 的分工：
 * - Search 负责“找页面”，可以顺便带 `includeRawContent`。
 * - Extract 负责“读已知页面”，最多 20 个 URL，适合先筛选 URL 再批量提取。
 *
 * 默认返回完整正文（markdown）；传 `query` 后会对页面内容做 chunk 重排，
 * 只返回与 query 最相关的片段。
 *
 * ## 参数
 *
 * - `urls`（必填）：1–20 个 `http`/`https` URL；重复 URL 先自动去重。
 *   任一 URL 非法会在本地直接拒绝整个调用，不会进入 `failedResults`。
 * - `query`：用于重排 chunks 的查询；不传则返回完整正文。
 * - `chunksPerSource`：每条 URL 返回的 chunk 数，1–5；必须配合 `query`。
 * - `extractDepth`：`basic`（默认）或 `advanced`；advanced 更慢。
 *   计费：basic 每 5 个成功 URL 1 credit；advanced 每 5 个成功 URL 2 credits。
 * - `format`：`markdown`（默认）或 `text`。
 * - `includePublishedDate`：是否返回 `published_date`。
 * - `timeout`：服务端单 URL 提取超时，1–60 秒。
 * - `signal`：取消请求。
 *
 * ## 返回
 *
 * - `results`：成功提取的页面，输出顺序不保证，按 `url` 匹配。
 * - `failedResults`：失败的 URL 和原因；单个 URL 失败不会抛错。
 * - `responseTime`、`requestId`、`usage`：耗时、请求 ID、credits。
 *
 * 内部始终发送 `include_usage: true`。计费按每 5 个成功 URL 计算：
 * basic 1 credit，advanced 2 credits；未达到阈值时 `usage.credits` 可能为 0。
 *
 * ## 错误处理
 *
 * - 整个调用失败时抛 {@link TavilyError}：参数错误、401/429/432/433/5xx、
 *   网络失败、响应格式错误。
 * - 全部 URL 校验失败时返回 400，`TavilyError.details` 里保留
 *   `detail.failed_results`。
 * - Tavily 返回的单个 URL 提取失败不抛错，检查 `failedResults`。
 * - 本地 URL 校验失败是 all-or-nothing：任一非法 URL 会拒绝整个调用，
 *   不会把非法 URL 放进 `failedResults`。
 *
 * @param options 提取参数，见 {@link TavilyExtractOptions}。
 * @returns 成功页面与失败列表，见 {@link TavilyExtractResponse}。
 * @throws {TavilyError} 参数非法、缺少 key、网络失败、HTTP 非 2xx 或响应格式错误时抛出。
 * @throws {DOMException} 当传入的 `signal` 被中止或超时时，保留原始 `AbortError` / `TimeoutError`。
 *
 * @example 读取完整正文
 * ```ts
 * const { results, failedResults } = await extractTavily({
 *   urls: ["https://example.com/article"],
 *   extractDepth: "basic",
 *   format: "markdown",
 * });
 *
 * for (const page of results) {
 *   console.log(page.url, page.content);
 * }
 * for (const failure of failedResults) {
 *   console.error(failure.url, failure.error);
 * }
 * ```
 *
 * @example 只提取相关片段
 * ```ts
 * const { results } = await extractTavily({
 *   urls: ["https://example.com/long-article"],
 *   query: "pricing and refund policy",
 *   chunksPerSource: 3,
 *   extractDepth: "advanced",
 * });
 * ```
 */
export async function extractTavily(options: TavilyExtractOptions): Promise<TavilyExtractResponse> {
	if (!isRecord(options)) {
		throw new TavilyError("options must be an object", {
			param: "options",
			retryable: false,
		});
	}

	const {
		urls,
		query,
		chunksPerSource,
		extractDepth,
		format,
		includePublishedDate,
		timeout,
		signal,
	} = options;

	const normalizedUrls = normalizeExtractUrls(urls);

	if (query !== undefined && (typeof query !== "string" || !query.trim())) {
		throw new TavilyError("query must be a non-empty string", {
			param: "query",
			retryable: false,
		});
	}
	const normalizedQuery = query?.trim();

	if (
		chunksPerSource !== undefined &&
		(!Number.isInteger(chunksPerSource) || chunksPerSource < 1 || chunksPerSource > 5)
	) {
		throw new TavilyError("chunksPerSource must be an integer between 1 and 5", {
			param: "chunksPerSource",
			retryable: false,
		});
	}
	if (chunksPerSource !== undefined && !normalizedQuery) {
		throw new TavilyError("chunksPerSource requires query", {
			param: "chunksPerSource",
			retryable: false,
		});
	}
	if (extractDepth !== undefined && extractDepth !== "basic" && extractDepth !== "advanced") {
		throw new TavilyError('extractDepth must be "basic" or "advanced"', {
			param: "extractDepth",
			retryable: false,
		});
	}
	if (format !== undefined && format !== "markdown" && format !== "text") {
		throw new TavilyError('format must be "markdown" or "text"', {
			param: "format",
			retryable: false,
		});
	}
	if (includePublishedDate !== undefined && typeof includePublishedDate !== "boolean") {
		throw new TavilyError("includePublishedDate must be a boolean", {
			param: "includePublishedDate",
			retryable: false,
		});
	}
	if (
		timeout !== undefined &&
		(typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 1 || timeout > 60)
	) {
		throw new TavilyError("timeout must be a number between 1 and 60 seconds", {
			param: "timeout",
			retryable: false,
		});
	}

	const apiKey = getTavilyApiKey();

	const payload = {
		urls: normalizedUrls,
		...(normalizedQuery ? { query: normalizedQuery } : {}),
		...(chunksPerSource !== undefined ? { chunks_per_source: chunksPerSource } : {}),
		...(extractDepth !== undefined ? { extract_depth: extractDepth } : {}),
		...(format !== undefined ? { format } : {}),
		...(includePublishedDate === true ? { include_published_date: true } : {}),
		...(timeout !== undefined ? { timeout } : {}),
		// 不额外收费，但能拿到 credits；统一开启。
		include_usage: true,
	};

	const { body, response } = await postTavily("/extract", payload, signal, apiKey);

	if (!response.ok) {
		throw toTavilyError(response.status, body, response.headers, apiKey);
	}

	return parseExtractResponseBody(body, response);
}
