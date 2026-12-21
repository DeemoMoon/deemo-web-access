/**
 * DeepSeek 网页搜索与抓取 API 封装。
 *
 * 所属层次：**wire 层**（src/engines/）。只负责请求构造、参数校验、响应解析与错误对象；
 * 跨引擎语义（URL/日期归一、融合）在 src/contract/，选择与降级在 src/router/。
 * - `searchDeepSeek()`：调用 `POST /v1/tools/search`，按 query 搜索网页。
 * - `fetchDeepSeek()`：调用 `POST /v1/tools/fetch`，抓取单个网页的 Markdown。
 *
 * 两者都负责发请求、校验参数，并把 DeepSeek 的原始响应归一化成稳定结构。
 *
 * 认证：读取环境变量 `DEEPSEEK_API_KEY`，通过 `Authorization: Bearer` 发送。
 *
 * @see https://api-docs.deepseek.com/zh-cn/guides/search/
 * @see https://api-docs.deepseek.com/zh-cn/api/search/
 * @see https://api-docs.deepseek.com/zh-cn/api/fetch/
 */

import { asNumber, asString, isRecord, redactSecret, retryAfterHeader, PROVIDER_RESPONSE_MAX_CHARS } from "./primitives.ts";

/** `searchDeepSeek()` 的入参。 */
export interface DeepSeekSearchOptions {
	/**
	 * 搜索词，1–128 个 Unicode 字符。
	 *
	 * 支持 DeepSeek 的搜索语法：`site:`、`-site:`、`-关键词`、`-"短语"`、
	 * `"精确短语"`、`lang:zh,en`、`after:2025`、`before:2026-06-01`。
	 */
	query: string;
	/** 返回条数，1–50；不传时由 DeepSeek 使用默认值 10。 */
	count?: number;
	/** 触发搜索的用户原始问题，1–128 个字符，有助于理解搜索意图。 */
	oriQuestion?: string;
	/** 用于优先返回本地化结果的 IP 地址；不传则使用默认行为。 */
	localization?: string;
	/** 是否在 `content` 中返回网页正文；默认 false，此时 `content` 字段缺失。 */
	needContent?: boolean;
	/** 用于取消请求。 */
	signal?: AbortSignal;
}

/** 单条搜索结果，已从 DeepSeek 的原始字段归一化。 */
export interface DeepSeekSearchResult {
	/** 排序分数，0–3；大于等于 1.5 通常表示优质结果。 */
	rerankScore?: number;
	/** 页面标题；缺失时回退为 URL。 */
	title: string;
	/** 页面地址；只保留 http/https，其他协议的结果会被丢弃。 */
	url: string;
	/** 短摘要，通常 100–200 字符，适合前端展示。 */
	snippet?: string;
	/** 长摘要，通常 600–800 字符，适合给模型阅读。 */
	summary?: string;
	/** 网页正文；只有 `needContent: true` 且正文存在时才有。保留原始 Markdown 空白。 */
	content?: string;
	/** 站点名称；API 返回 null 或空字符串时省略。 */
	siteName?: string;
	/** 站点图标 URL；API 返回 null 或空字符串时省略。 */
	siteIcon?: string;
	/** 发布时间，RFC 3339 字符串；API 返回 null 或空字符串时省略，本地不做格式校验。 */
	publishedAt?: string;
	/** 网页权威性，0–4；-1 表示未知，大于等于 3 表示极权威。 */
	authority?: number;
}

/** `searchDeepSeek()` 的返回值。 */
export interface DeepSeekSearchResponse {
	/** 本次搜索使用的 query（已 trim）。 */
	query: string;
	/** 搜索结果；没有匹配结果时为空数组。 */
	results: DeepSeekSearchResult[];
}

/** `fetchDeepSeek()` 的入参。 */
export interface DeepSeekFetchOptions {
	/**
	 * 要抓取的网页地址。
	 * 必须是含 host 的 HTTP/HTTPS URL，最多 8192 字符，不能携带用户名或密码。
	 */
	url: string;
	/** 用于取消请求。 */
	signal?: AbortSignal;
}

/** `fetchDeepSeek()` 的返回值。 */
export interface DeepSeekFetchResponse {
	/** 规范化后的 URL（`parsed.href`），也是实际发送给 DeepSeek 的值。 */
	url: string;
	/** 页面标题；缺失时为空字符串。 */
	title: string;
	/** 抓取后的 Markdown 正文。 */
	content: string;
}

/** `DeepSeekError` 携带的结构化错误信息。 */
export interface DeepSeekErrorDetails {
	/** HTTP 状态码；本地校验或网络错误时为空。 */
	status?: number;
	/** OpenAI 兼容错误类型，例如 `invalid_request_error`。 */
	type?: string;
	/** 机器可读错误码，例如 `invalid_api_key`、`insufficient_balance`。 */
	code?: string;
	/** 参数校验失败时，出错的参数名；DeepSeek 返回的 `param` 可能为 null。 */
	param?: string;
	/** DeepSeek 请求 ID，反馈问题时使用。 */
	requestId?: string;
	/** 原样重试是否可能成功。 */
	retryable?: boolean;
	/** 建议等待的秒数，来自 `Retry-After` 头。 */
	retryAfterSeconds?: number;
	/** 底层原始错误，例如 fetch 抛出的网络错误；仅用于排障。 */
	cause?: unknown;
}

/**
 * DeepSeek 调用失败的统一错误类型。
 *
 * DeepSeek 使用 OpenAI 兼容的错误格式：
 * `{ error: { message, type, param, code } }`。
 */
export class DeepSeekError extends Error {
	/** HTTP 状态码；本地校验或网络错误时为空。 */
	readonly status?: number;
	/** OpenAI 兼容错误类型。 */
	readonly type?: string;
	/** 机器可读错误码。 */
	readonly code?: string;
	/** 参数校验失败时，出错的参数名。 */
	readonly param?: string;
	/** DeepSeek 请求 ID，反馈问题时使用。 */
	readonly requestId?: string;
	/** 原样重试是否可能成功。 */
	readonly retryable?: boolean;
	/** 建议等待的秒数，来自 `Retry-After` 头。 */
	readonly retryAfterSeconds?: number;
	/** 底层原始错误，例如 fetch 抛出的网络错误；仅用于排障。 */
	readonly cause?: unknown;

	constructor(message: string, details: DeepSeekErrorDetails = {}) {
		super(message);
		this.name = "DeepSeekError";
		this.status = details.status;
		this.type = details.type;
		this.code = details.code;
		this.param = details.param;
		this.requestId = details.requestId;
		this.retryable = details.retryable;
		this.retryAfterSeconds = details.retryAfterSeconds;
		this.cause = details.cause;
	}
}

const API_BASE_URL = "https://api.deepseek.com";
const MAX_SEARCH_RESULTS = 50;
const MIN_SEARCH_RESULTS = 1;
const MAX_QUERY_CHARS = 128;

/** 引擎侧硬上限（校验用），导出仅为与 manifest 的 `limits.maxQueryChars` 建立约束。 */
export const DEEPSEEK_LIMITS = { queryChars: MAX_QUERY_CHARS } as const;
const MAX_URL_LENGTH = 8192;

/** 保留原始字符串（含首尾空白），但纯空白视为空。用于正文。 */
function asContent(value: unknown): string | undefined {
	if (typeof value !== "string" || !value.trim()) return undefined;
	return value;
}

/** 计算 Unicode 码点数量，用于 DeepSeek 的 1–128 字符限制。 */
function charCount(value: string): number {
	return Array.from(value).length;
}

/** 判断错误是否是中止/超时错误；只有这类错误需要原样透传。 */
function isAbortError(error: unknown): boolean {
	return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

/** 从响应头或 JSON body 中读取 requestId。 */
function requestIdFrom(headers: Headers, parsed?: Record<string, unknown>): string | undefined {
	return (
		asString(parsed?.request_id) ??
		asString(parsed?.requestId) ??
		headers.get("x-ds-request-id") ??
		headers.get("x-request-id") ??
		undefined
	);
}

/** 校验 1–128 个 Unicode 字符的文本字段。 */
function normalizeShortText(value: unknown, param: string, maxChars: number): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !value.trim()) {
		throw new DeepSeekError(`${param} must be a non-empty string`, {
			param,
			retryable: false,
		});
	}

	const text = value.trim();
	if (charCount(text) > maxChars) {
		throw new DeepSeekError(`${param} must be at most ${maxChars} Unicode characters`, {
			param,
			retryable: false,
		});
	}

	return text;
}

/** 读取并校验 API key。 */
function getDeepSeekApiKey(): string {
	const apiKey = process.env.DEEPSEEK_API_KEY?.trim();

	if (!apiKey) {
		throw new DeepSeekError("DEEPSEEK_API_KEY is not set", {
			param: "DEEPSEEK_API_KEY",
			retryable: false,
		});
	}
	if (!/^[\x20-\x7E]+$/.test(apiKey)) {
		throw new DeepSeekError("DEEPSEEK_API_KEY contains characters that are not valid in an HTTP header", {
			param: "DEEPSEEK_API_KEY",
			retryable: false,
		});
	}

	return apiKey;
}

/** 构造表示“响应格式不符合预期”的错误。 */
function invalidResponse(response: Response, reason: string, body?: string): DeepSeekError {
	let parsed: Record<string, unknown> | undefined;

	if (body) {
		try {
			const value: unknown = JSON.parse(body);
			if (isRecord(value)) parsed = value;
		} catch {
			// body 不是 JSON，忽略。
		}
	}

	return new DeepSeekError(`DeepSeek returned an invalid response (HTTP ${response.status}): ${reason}`, {
		status: response.status,
		requestId: requestIdFrom(response.headers, parsed),
		// 明确的契约漂移标记：200 + 脏结构不是凭据问题，不能按 hard 熔断 10 分钟。
		code: "INVALID_RESPONSE",
		retryable: false,
	});
}

/** 把 DeepSeek 的 OpenAI 兼容错误体转换成 `DeepSeekError`。 */
function toDeepSeekError(status: number, body: string, headers: Headers, secret?: string): DeepSeekError {
	let parsed: Record<string, unknown> | undefined;
	try {
		const value: unknown = JSON.parse(body);
		if (isRecord(value)) parsed = value;
	} catch {
		// 非 JSON 错误体按纯文本处理。
	}

	const rawError = parsed?.error;
	let message: string | undefined;
	let type: string | undefined;
	let code: string | undefined;
	let param: string | undefined;

	if (isRecord(rawError)) {
		message = asString(rawError.message);
		type = asString(rawError.type);
		code = asString(rawError.code);
		param = asString(rawError.param);
	} else if (typeof rawError === "string") {
		message = asString(rawError);
	}

	const finalMessage = redactSecret(message ?? (body.trim().slice(0, 400) || `HTTP ${status}`), secret);
	const retryable = status === 408 || status === 429 || status >= 500;

	return new DeepSeekError(`DeepSeek API error (HTTP ${status}): ${finalMessage}`, {
		status,
		type,
		code,
		param,
		requestId: requestIdFrom(headers, parsed),
		retryable,
		retryAfterSeconds: retryAfterHeader(headers),
	});
}

/** 向 DeepSeek 发 POST，统一处理网络失败和响应体读取失败。 */
async function postDeepSeek(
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
		if (signal?.aborted && isAbortError(error)) throw error;

		const reason = error instanceof Error ? error.message : String(error);
		const safeReason = redactSecret(reason, apiKey);
		throw new DeepSeekError(`DeepSeek request failed: ${safeReason}`, {
			retryable: true,
			cause: safeReason === reason ? error : new Error(safeReason),
		});
	});

	let body: string;
	try {
		body = await response.text();
	} catch (error) {
		if (signal?.aborted && isAbortError(error)) throw error;

		const reason = error instanceof Error ? error.message : String(error);
		const safeReason = redactSecret(reason, apiKey);
		const retryable =
			response.status === 200 ||
			response.status === 408 ||
			response.status === 429 ||
			response.status >= 500;

		throw new DeepSeekError(`Failed to read DeepSeek response: ${safeReason}`, {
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

/** 解析并校验 DeepSeek Search 的 200 响应。 */
function parseSearchResponseBody(
	body: string,
	response: Response,
	fallbackQuery: string,
): DeepSeekSearchResponse {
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

	const results = value.results.flatMap((item): DeepSeekSearchResult[] => {
		if (!isRecord(item)) {
			throw invalid("each result must be an object");
		}

		const url = asString(item.url);
		if (!url) {
			throw invalid("each result must include a non-empty url");
		}

		let parsedUrl: URL;
		try {
			parsedUrl = new URL(url);
		} catch {
			return [];
		}
		if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
			return [];
		}

		const result: DeepSeekSearchResult = {
			title: asString(item.title) ?? url,
			url,
		};

		const rerankScore = asNumber(item.rerank_score);
		if (rerankScore !== undefined) result.rerankScore = rerankScore;

		const snippet = asString(item.snippet);
		if (snippet) result.snippet = snippet;

		const summary = asString(item.summary);
		if (summary) result.summary = summary;

		const content = asContent(item.content);
		if (content) result.content = content;

		const siteName = asString(item.site_name);
		if (siteName) result.siteName = siteName;

		const siteIcon = asString(item.site_icon);
		if (siteIcon) result.siteIcon = siteIcon;

		// date 已经是 RFC 3339，原样保留。
		const publishedAt = asString(item.date);
		if (publishedAt) result.publishedAt = publishedAt;

		const authority = asNumber(item.authority);
		if (authority !== undefined) result.authority = authority;

		return [result];
	});

	return {
		query: fallbackQuery,
		results,
	};
}

/** 解析并校验 DeepSeek Fetch 的 200 响应。 */
function parseFetchResponseBody(bodyText: string, response: Response, url: string): DeepSeekFetchResponse {
	let value: unknown;
	try {
		value = JSON.parse(bodyText);
	} catch {
		throw invalidResponse(response, "body is not valid JSON", bodyText);
	}

	if (!isRecord(value)) {
		throw invalidResponse(response, "body is not a JSON object", bodyText);
	}
	if (typeof value.content !== "string") {
		throw invalidResponse(response, "content must be a string", bodyText);
	}

	return {
		url,
		title: asString(value.title) ?? "",
		content: value.content,
	};
}

/**
 * 使用 DeepSeek 搜索网页。
 *
 * 默认请求尽量小：不传 `count` / `oriQuestion` / `localization` / `needContent`
 * 时由 DeepSeek 使用默认行为。
 *
 * ## 参数
 *
 * - `query`（必填）：1–128 个 Unicode 字符，支持 `site:`、`-site:`、引号、
 *   `lang:`、`after:`、`before:` 等语法。
 * - `count`：返回条数，1–50；不传时默认 10。
 * - `oriQuestion`：触发搜索的原始问题，帮助理解搜索意图。
 * - `localization`：用于优先返回本地化结果的 IP 地址。
 * - `needContent`：是否返回网页正文，默认 false；为 false 时 `content` 字段缺失。
 * - `signal`：取消请求。
 *
 * ## 返回
 *
 * `results` 已归一化为 `{ rerankScore, title, url, snippet, summary, content,
 * siteName, siteIcon, publishedAt, authority }`。
 * `content` 只在请求正文且正文存在时出现。
 *
 * ## 错误处理
 *
 * 失败时统一抛出 {@link DeepSeekError}：
 * - 400/401/402/403/404/413：不要原样重试。
 * - 408/429/5xx：可按 `retryAfterSeconds` 等待后重试。
 * - `param` 指出本地校验失败的字段。
 *
 * Search 的账号级 QPS 限制是 100；`count: 50` + `needContent: true` 会显著
 * 增加上下文体积，批量调用需要由调用方控制并发和截断。
 *
 * 本函数不自动重试，是否重试由调用方决定。
 *
 * @param options 搜索参数，见 {@link DeepSeekSearchOptions}。
 * @returns 搜索结果，见 {@link DeepSeekSearchResponse}。
 * @throws {DeepSeekError} 参数非法、缺少 key、网络失败、HTTP 非 2xx 或响应格式错误时抛出。
 * @throws {DOMException} 当传入的 `signal` 被中止或超时时，保留原始 `AbortError` / `TimeoutError`。
 *
 * @example 基本调用
 * ```ts
 * const { results } = await searchDeepSeek({
 *   query: "DeepSeek V4 模型 发布",
 *   count: 5,
 * });
 *
 * for (const result of results) {
 *   console.log(result.title, result.url, result.rerankScore);
 * }
 * ```
 *
 * @example 带正文和搜索语法
 * ```ts
 * const { results } = await searchDeepSeek({
 *   query: "DeepSeek site:github.com lang:zh after:2025",
 *   count: 3,
 *   needContent: true,
 * });
 * ```
 */
export async function searchDeepSeek(options: DeepSeekSearchOptions): Promise<DeepSeekSearchResponse> {
	if (!isRecord(options)) {
		throw new DeepSeekError("options must be an object", {
			param: "options",
			retryable: false,
		});
	}

	const {
		query,
		count: rawCount,
		oriQuestion: rawOriQuestion,
		localization: rawLocalization,
		needContent: rawNeedContent,
		signal: rawSignal,
	} = options;

	// 可选字段传 null 时按未传处理，方便 JSON/扩展层透传。
	const count = rawCount ?? undefined;
	const oriQuestion = rawOriQuestion ?? undefined;
	const localization = rawLocalization ?? undefined;
	const needContent = rawNeedContent ?? undefined;
	const signal = rawSignal ?? undefined;

	if (typeof query !== "string" || !query.trim()) {
		throw new DeepSeekError("query must be a non-empty string", {
			param: "query",
			retryable: false,
		});
	}
	const normalizedQuery = query.trim();
	if (charCount(normalizedQuery) > MAX_QUERY_CHARS) {
		throw new DeepSeekError(`query must be at most ${MAX_QUERY_CHARS} Unicode characters`, {
			param: "query",
			retryable: false,
		});
	}

	if (
		count !== undefined &&
		(!Number.isInteger(count) || count < MIN_SEARCH_RESULTS || count > MAX_SEARCH_RESULTS)
	) {
		throw new DeepSeekError(`count must be an integer between ${MIN_SEARCH_RESULTS} and ${MAX_SEARCH_RESULTS}`, {
			param: "count",
			retryable: false,
		});
	}
	if (needContent !== undefined && typeof needContent !== "boolean") {
		throw new DeepSeekError("needContent must be a boolean", {
			param: "needContent",
			retryable: false,
		});
	}
	if (localization !== undefined && typeof localization !== "string") {
		throw new DeepSeekError("localization must be a string", {
			param: "localization",
			retryable: false,
		});
	}

	const normalizedOriQuestion = normalizeShortText(oriQuestion, "oriQuestion", MAX_QUERY_CHARS);
	const normalizedLocalization = localization?.trim();

	const apiKey = getDeepSeekApiKey();

	const payload = {
		query: normalizedQuery,
		...(count !== undefined ? { count } : {}),
		...(normalizedOriQuestion ? { ori_question: normalizedOriQuestion } : {}),
		...(normalizedLocalization ? { localization: normalizedLocalization } : {}),
		...(needContent === true ? { need_content: true } : {}),
	};

	const { body, response } = await postDeepSeek("/v1/tools/search", payload, signal, apiKey);

	if (!response.ok) {
		throw toDeepSeekError(response.status, body, response.headers, apiKey);
	}

	return parseSearchResponseBody(body, response, normalizedQuery);
}

/**
 * 使用 DeepSeek Fetch 抓取单个网页，返回 Markdown 正文。
 *
 * DeepSeek Fetch 只支持单个 URL；需要批量读取时，请由调用方控制并发。
 * Fetch 的账号级 QPS 限制是 25，并且还有目标域名级 QPS 限制。
 *
 * ## 参数
 *
 * - `url`（必填）：含 host 的 HTTP/HTTPS URL，最多 8192 字符，不能带用户名或密码。
 * - `signal`：取消请求。
 *
 * ## 返回
 *
 * `{ url, title, content }`。`title` 缺失时为空字符串；`content` 是 Markdown。
 *
 * ## 错误处理
 *
 * - 400：请求头或请求体不合法。
 * - 401：key 缺失或无效。
 * - 402：余额不足。
 * - 403：被安全策略拒绝。
 * - 404：未能获取可用网页内容。
 * - 413：请求体超过大小限制。
 * - 408/429/5xx：可等待后重试。
 *
 * 本函数不自动重试，是否重试由调用方决定。
 *
 * @param options 抓取参数，见 {@link DeepSeekFetchOptions}。
 * @returns 页面标题与 Markdown 正文，见 {@link DeepSeekFetchResponse}。
 * @throws {DeepSeekError} 参数非法、缺少 key、网络失败、HTTP 非 2xx 或响应格式错误时抛出。
 * @throws {DOMException} 当传入的 `signal` 被中止或超时时，保留原始 `AbortError` / `TimeoutError`。
 *
 * @example
 * ```ts
 * const page = await fetchDeepSeek({ url: "https://example.com/article" });
 * console.log(page.title);
 * console.log(page.content);
 * ```
 */
export async function fetchDeepSeek(options: DeepSeekFetchOptions): Promise<DeepSeekFetchResponse> {
	if (!isRecord(options)) {
		throw new DeepSeekError("options must be an object", {
			param: "options",
			retryable: false,
		});
	}

	const { url, signal: rawSignal } = options;
	const signal = rawSignal ?? undefined;

	if (typeof url !== "string" || !url.trim()) {
		throw new DeepSeekError("url must be a non-empty string", {
			param: "url",
			retryable: false,
		});
	}

	const normalizedUrl = url.trim();
	if (normalizedUrl.length > MAX_URL_LENGTH) {
		throw new DeepSeekError(`url must not be longer than ${MAX_URL_LENGTH} characters`, {
			param: "url",
			retryable: false,
		});
	}

	let parsed: URL;
	try {
		parsed = new URL(normalizedUrl);
	} catch {
		throw new DeepSeekError("url must be an absolute URL with a host", {
			param: "url",
			retryable: false,
		});
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new DeepSeekError("url must use http or https", {
			param: "url",
			retryable: false,
		});
	}

	// 也拒绝空 userinfo，例如 https://@example.com/x。
	const hasAuthorityUserInfo = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(normalizedUrl);
	if (parsed.username || parsed.password || hasAuthorityUserInfo) {
		throw new DeepSeekError("url must not include username or password", {
			param: "url",
			retryable: false,
		});
	}

	const href = parsed.href;
	if (href.length > MAX_URL_LENGTH) {
		throw new DeepSeekError(`url must not be longer than ${MAX_URL_LENGTH} characters`, {
			param: "url",
			retryable: false,
		});
	}

	const apiKey = getDeepSeekApiKey();
	const { body, response } = await postDeepSeek("/v1/tools/fetch", { url: href }, signal, apiKey);

	if (!response.ok) {
		throw toDeepSeekError(response.status, body, response.headers, apiKey);
	}

	return parseFetchResponseBody(body, response, href);
}
