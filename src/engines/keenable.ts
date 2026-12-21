/**
 * Keenable 搜索 API 封装。
 *
 * 所属层次：**wire 层**（src/engines/）。只负责请求构造、参数校验、响应解析与错误对象；
 * 跨引擎语义在 src/contract/，选择与降级在 src/router/。
 * 对外提供两个函数：
 * - `searchKeenable()`：搜索网页，返回标题、URL、摘要。
 * - `fetchKeenable()`：读取网页正文，返回 markdown。
 *
 * 两者都负责发请求、校验参数，并把 Keenable 的原始响应转换成稳定的结果结构。
 *
 * 认证方式：
 * - 设置环境变量 `KEENABLE_API_KEY`：走 `/v1/search`，速率限制更高。
 * - 未设置：走 `/v1/search/public`，无需 key，按 IP 限流。
 *
 * @see https://docs.keenable.ai/api-reference/search
 */

import { asNumber, isRecord, redactSecret, PROVIDER_RESPONSE_MAX_CHARS } from "./primitives.ts";

/** `searchKeenable()` 的入参。 */
export interface KeenableSearchOptions {
	/** 搜索词，自然语言或关键词均可。不能为空。 */
	query: string;
	/**
	 * 期望返回的结果数量，取值 1–50。
	 * 这是上限，实际返回可能更少。默认 10。
	 */
	count?: number;
	/**
	 * 只在一个站点内搜索，例如 `"arxiv.org"`，也可以带路径
	 * （如 `"github.com/microsoft"`）。子域名会一并包含。
	 *
	 * Keenable 只接受单个站点；需要限定多个站点时，请在 `query` 里使用
	 * `site:` 操作符（如 `site:a.com OR site:b.com`），不要和这个参数重复。
	 * 传递了 `site` 时，query 里不要再写 `-site:`。
	 */
	site?: string;
	/**
	 * 排除这些域名及其子域名，例如 `["pinterest.com", "quora.com"]`。
	 * 最多 1000 个，空数组等同于不传。
	 * 排除后结果可能少于 `count`，因为不会自动补足。
	 */
	excludeDomains?: string[];
	/**
	 * 只保留发布时间不早于该时间的结果。
	 *
	 * 支持 `YYYY-MM-DD`、ISO 8601 时间戳，或相对时间如 `"7d"`、`"30min"`。
	 * 设置后，没有已知发布日期的页面会被排除。
	 */
	publishedAfter?: string;
	/**
	 * 只保留发布时间不晚于该时间的结果。
	 * 格式与 {@link publishedAfter} 相同，两者可以组合成时间窗。
	 */
	publishedBefore?: string;
	/** 用于取消请求，例如调用方超时或用户中止。 */
	signal?: AbortSignal;
}

/** 单条搜索结果，已从 Keenable 的原始字段归一化。 */
export interface KeenableSearchResult {
	/** 网页标题；缺失时回退为 URL。 */
	title: string;
	/** 网页地址。 */
	url: string;
	/**
	 * 网页摘要/正文片段。
	 * 由 API 的 `snippet` 字段归一化而来；可能为空。
	 */
	snippet?: string;
	/** 网页发布时间，ISO 8601 字符串；API 未提供时为空。 */
	publishedAt?: string;
}

/** `searchKeenable()` 的返回值。 */
export interface KeenableSearchResponse {
	/** 实际执行的搜索词（通常与入参相同）。 */
	query: string;
	/** Keenable 的搜索模式，例如 `"pro"`。 */
	mode?: string;
	/**
	 * 请求没有被当作普通搜索处理时的说明。
	 *
	 * 例如 `query` 是一个 URL，Keenable 直接抓取了该页面；或 `query` 只有
	 * `site:` 操作符，实际搜索的是站点名。调用方应据此判断结果的语义。
	 */
	warning?: string;
	/** 搜索结果，按相关性排序。 */
	results: KeenableSearchResult[];
}

/** `fetchKeenable()` 的入参。目前只支持读取页面 markdown。 */
export interface KeenableFetchOptions {
	/**
	 * 要读取的页面，1–20 个。
	 *
	 * 必须是 `http`/`https` 绝对 URL，单个最多 8192 字符，同一次调用不能重复。
	 * 没有 API key 时只能传 1 个。
	 */
	urls: string[];
	/** 每个页面 `content` 的最大字符数；不传则由 API 使用默认值 50,000。 */
	maxChars?: number;
	/** 索引副本的最大年龄（小时）；0 表示强制实时读取，最大 720。 */
	maxAgeHours?: number;
	/** 用于取消请求。 */
	signal?: AbortSignal;
}

/** 单页读取失败的信息，来自 `results[i].error`。 */
export interface KeenableFetchPageError {
	/** 该页面错误的 HTTP 状态码。 */
	status?: number;
	/** 简短错误标题。 */
	error?: string;
	/** 具体错误说明。 */
	message?: string;
	/** 稳定的机器码，例如 `page_not_found`。 */
	code?: string;
	/** 错误大类，例如 `target_error`。 */
	type?: string;
	/** 修复建议。 */
	fix?: string;
	/** 该页面是否可重试。 */
	retryable?: boolean;
	/** 建议等待的秒数。 */
	retryAfterSeconds?: number;
}

/** `fetchKeenable()` 返回的单页结果。 */
export interface KeenableFetchedPage {
	/** 成功页为重定向后的最终地址；失败条目为入参原 URL。 */
	url: string;
	/** 页面 markdown；失败时为空。 */
	content?: string;
	/** 页面标题。 */
	title?: string;
	/** 页面声明的作者。 */
	author?: string;
	/** 发布时间，ISO 8601 字符串。 */
	publishedAt?: string;
	/** `content` 是否被 `maxChars` 截断。 */
	truncated?: boolean;
	/** 截断前的完整字符数。 */
	totalChars?: number;
	/** 是否使用了超过 `maxAgeHours` 的索引副本。 */
	stale?: boolean;
	/** 单页失败信息；成功时为空。 */
	error?: KeenableFetchPageError;
}

/** `fetchKeenable()` 的返回值。 */
export interface KeenableFetchResponse {
	/** 与入参 `urls` 顺序一致。 */
	results: KeenableFetchedPage[];
}

/** `KeenableError` 携带的结构化错误信息。 */
export interface KeenableErrorDetails {
	/** HTTP 状态码；本地校验或网络错误时为空。 */
	status?: number;
	/** 稳定的机器码，例如 `rate_limit_per_second`、`insufficient_credits`。 */
	code?: string;
	/** 错误大类，例如 `rate_limit_error`、`billing_error`。 */
	type?: string;
	/** 参数校验失败时，出错的参数名。 */
	param?: string;
	/** 原样重试是否可能成功。 */
	retryable?: boolean;
	/** 建议等待的秒数，来自 `retry_after_seconds` 或 `Retry-After` 头。 */
	retryAfterSeconds?: number;
	/** 请求 ID，反馈问题时使用。 */
	requestId?: string;
	/** API 给出的修复建议。 */
	fix?: string;
	/** 该错误码对应的文档地址。 */
	docsUrl?: string;
	/** 底层原始错误，例如 fetch 抛出的网络错误；仅用于排障。 */
	cause?: unknown;
}

/**
 * Keenable 调用失败的统一错误类型。
 *
 * 保留 API 错误体里的结构化字段，方便调用方按 `code` / `type` / `retryable`
 * 分支处理，而不是解析错误文本。
 *
 * `code` 为 `network_error` / `invalid_response` 时，表示失败发生在本地网络层
 * 或响应解析阶段，不是 Keenable 返回的错误码。
 */
export class KeenableError extends Error {
	/** HTTP 状态码；本地校验或网络错误时为空。 */
	readonly status?: number;
	/** 稳定的机器码，例如 `invalid_parameter`、`insufficient_credits`。 */
	readonly code?: string;
	/** 错误大类，例如 `authentication_error`、`rate_limit_error`。 */
	readonly type?: string;
	/** 参数校验失败时，出错的参数名。 */
	readonly param?: string;
	/** 原样重试是否可能成功。 */
	readonly retryable?: boolean;
	/** 建议等待的秒数，来自 `retry_after_seconds` 或 `Retry-After` 头。 */
	readonly retryAfterSeconds?: number;
	/** 请求 ID，反馈问题时使用。 */
	readonly requestId?: string;
	/** API 给出的修复建议。 */
	readonly fix?: string;
	/** 该错误码对应的文档地址。 */
	readonly docsUrl?: string;
	/** 底层原始错误，例如 fetch 抛出的网络错误；仅用于排障。 */
	readonly cause?: unknown;

	constructor(message: string, details: KeenableErrorDetails = {}) {
		super(message);
		this.name = "KeenableError";
		this.status = details.status;
		this.code = details.code;
		this.type = details.type;
		this.param = details.param;
		this.retryable = details.retryable;
		this.retryAfterSeconds = details.retryAfterSeconds;
		this.requestId = details.requestId;
		this.fix = details.fix;
		this.docsUrl = details.docsUrl;
		this.cause = details.cause;
	}
}

/** Keenable 原始响应中的单条结果（仅内部使用）。 */
interface KeenableApiResult {
	title?: string;
	url?: string;
	snippet?: string;
	published_at?: string;
}

/** Keenable 原始响应结构（仅内部使用）。 */
interface KeenableApiResponse {
	query?: string;
	mode?: string;
	warning?: string;
	results?: KeenableApiResult[];
}

/** Keenable 错误响应中的字段（仅内部使用）。 */
interface KeenableApiErrorBody {
	error?: unknown;
	type?: unknown;
	code?: unknown;
	message?: unknown;
	fix?: unknown;
	docs_url?: unknown;
	request_id?: unknown;
	retryable?: unknown;
	retry_after_seconds?: unknown;
	retryAfter?: unknown;
	param?: unknown;
}

/** 安全地把 unknown 转成非空字符串。 */
function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

/** 读取 `Retry-After` 头，支持秒数和 HTTP-date 两种格式。 */
function retryAfterHeader(headers: Headers): number | undefined {
	const raw = headers.get("retry-after");
	if (!raw) return undefined;

	const seconds = Number(raw);
	if (Number.isFinite(seconds)) return Math.max(0, seconds);

	const date = Date.parse(raw);
	if (Number.isNaN(date)) return undefined;
	return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

/** 构造表示“响应格式不符合预期”的错误。 */
function invalidResponse(response: Response, reason: string): KeenableError {
	return new KeenableError(
		`Keenable returned an invalid response (HTTP ${response.status}): ${reason}`,
		{
			status: response.status,
			code: "invalid_response",
			retryable: false,
			requestId: response.headers.get("x-request-id") ?? undefined,
		},
	);
}

/** 解析并校验成功响应的 JSON 形状。 */
function parseResponseBody(body: string, response: Response): KeenableApiResponse {
	let value: unknown;
	try {
		value = JSON.parse(body);
	} catch {
		throw invalidResponse(response, "body is not valid JSON");
	}

	if (!isRecord(value)) {
		throw invalidResponse(response, "body is not a JSON object");
	}

	const rawResults = value.results;
	if (rawResults !== undefined && rawResults !== null && !Array.isArray(rawResults)) {
		throw invalidResponse(response, "results must be an array");
	}

	// 跳过数组里的非对象条目，避免单条脏数据让整个搜索失败。
	const results = (Array.isArray(rawResults) ? rawResults : []).filter(isRecord) as KeenableApiResult[];

	return {
		query: asString(value.query),
		mode: asString(value.mode),
		warning: asString(value.warning),
		results,
	};
}

/** 解析并归一化单页错误。 */
function parseFetchPageError(value: Record<string, unknown>): KeenableFetchPageError {
	const status = asNumber(value.status);
	const retryable =
		typeof value.retryable === "boolean"
			? value.retryable
			: status === 408 || status === 429 || (status !== undefined && status >= 500)
				? true
				: undefined;

	return {
		status,
		error: asString(value.error),
		message: asString(value.message),
		code: asString(value.code),
		type: asString(value.type),
		fix: asString(value.fix),
		retryable,
		retryAfterSeconds: asNumber(value.retry_after_seconds),
	};
}

/** 解析并校验 fetch 的 200 响应。 */
function parseFetchResponseBody(
	body: string,
	response: Response,
	expectedCount: number,
): KeenableFetchResponse {
	let value: unknown;
	try {
		value = JSON.parse(body);
	} catch {
		throw invalidResponse(response, "body is not valid JSON");
	}

	if (!isRecord(value)) {
		throw invalidResponse(response, "body is not a JSON object");
	}
	if (!Array.isArray(value.results)) {
		throw invalidResponse(response, "results must be an array");
	}

	const results = value.results.map((item): KeenableFetchedPage => {
		if (!isRecord(item)) {
			throw invalidResponse(response, "each result must be an object");
		}

		const url = asString(item.url);
		if (!url) {
			throw invalidResponse(response, "each result must include a non-empty url");
		}

		if (item.error !== undefined) {
			if (!isRecord(item.error)) {
				throw invalidResponse(response, "result error must be an object");
			}
			return { url, error: parseFetchPageError(item.error) };
		}

		if (typeof item.content !== "string") {
			throw invalidResponse(response, "result has neither content nor error object");
		}

		return {
			url,
			// content 允许为空字符串，因此不能用 asString（它会过滤空串）。
			content: item.content,
			title: asString(item.title),
			author: asString(item.author),
			publishedAt: asString(item.published_at),
			truncated: typeof item.truncated === "boolean" ? item.truncated : undefined,
			totalChars: asNumber(item.total_chars),
			stale: typeof item.stale === "boolean" ? item.stale : undefined,
		};
	});

	if (results.length !== expectedCount) {
		throw invalidResponse(response, `expected ${expectedCount} results, got ${results.length}`);
	}

	return { results };
}

/** 把 Keenable 的错误响应体转换成 `KeenableError`。 */
function toKeenableError(status: number, body: string, headers: Headers): KeenableError {
	let parsed: KeenableApiErrorBody | undefined;
	try {
		const value: unknown = JSON.parse(body);
		if (value && typeof value === "object") {
			parsed = value as KeenableApiErrorBody;
		}
	} catch {
		// 非 JSON 错误体（例如网关返回的 HTML）按纯文本处理。
	}

	const message =
		asString(parsed?.message) ??
		asString(parsed?.error) ??
		(body.trim().slice(0, 400) || `HTTP ${status}`);

	return new KeenableError(`Keenable API error (HTTP ${status}): ${message}`, {
		status,
		code: asString(parsed?.code),
		type: asString(parsed?.type),
		param: asString(parsed?.param),
		// API 未提供 retryable 时，按 HTTP 语义兜底：408/429/5xx 可重试。
		retryable:
			typeof parsed?.retryable === "boolean"
				? parsed.retryable
				: status === 408 || status === 429 || status >= 500
					? true
					: undefined,
		retryAfterSeconds:
			asNumber(parsed?.retry_after_seconds) ??
			asNumber(parsed?.retryAfter) ??
			retryAfterHeader(headers),
		requestId: asString(parsed?.request_id) ?? headers.get("x-request-id") ?? undefined,
		fix: asString(parsed?.fix),
		docsUrl: asString(parsed?.docs_url),
	});
}

/** 读取并清理 API key；空值按未设置处理。 */
function getKeenableApiKey(): string | undefined {
	const apiKey = process.env.KEENABLE_API_KEY?.trim() || undefined;

	// API key 会被放进 HTTP header。含换行、控制字符或非 ASCII 时，
	// fetch 报错会回显 header 值，导致 key 泄露到错误信息里。
	if (apiKey && !/^[\x20-\x7E]+$/.test(apiKey)) {
		throw new KeenableError(
			"KEENABLE_API_KEY contains characters that are not valid in an HTTP header",
			{
				code: "invalid_parameter",
				param: "KEENABLE_API_KEY",
				retryable: false,
			},
		);
	}

	return apiKey;
}

/** 向 Keenable 发 POST，统一处理网络失败和响应体读取失败。 */
async function postKeenable(
	path: string,
	payload: unknown,
	signal: AbortSignal | undefined,
	apiKey: string | undefined,
): Promise<{ body: string; response: Response }> {
	const url = `${API_BASE_URL}${path}${apiKey ? "" : "/public"}`;

	const response = await fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(apiKey ? { "x-api-key": apiKey } : { "x-keenable-title": APP_TITLE }),
		},
		body: JSON.stringify(payload),
		signal,
	}).catch((error: unknown) => {
		// 用户/调用方主动中止时保留原始 AbortError，方便上层区分“取消”和“失败”。
		if (signal?.aborted) throw error;
		const reason = error instanceof Error ? error.message : String(error);
		const safeReason = redactSecret(reason, apiKey);
		throw new KeenableError(`Keenable request failed: ${safeReason}`, {
			code: "network_error",
			retryable: true,
			// 如果错误文本里出现了 key，不要保留原始 cause，避免二次泄露。
			cause: safeReason === reason ? error : new Error(safeReason),
		});
	});

	// 先读取文本，便于在非 2xx 时解析结构化错误体。
	let body: string;
	try {
		body = await response.text();
	} catch (error) {
		if (signal?.aborted) throw error;
		const reason = error instanceof Error ? error.message : String(error);
		const safeReason = redactSecret(reason, apiKey);
		throw new KeenableError(`Failed to read Keenable response: ${safeReason}`, {
			status: response.status,
			code: "network_error",
			retryable: true,
			requestId: response.headers.get("x-request-id") ?? undefined,
			cause: safeReason === reason ? error : new Error(safeReason),
		});
	}

	if (body.length > PROVIDER_RESPONSE_MAX_CHARS) {
		throw invalidResponse(response, "response body too large");
	}
	return { body, response };
}

const API_BASE_URL = "https://api.keenable.ai";
const APP_TITLE = "pi-web-access";
const DEFAULT_COUNT = 10;
const MIN_COUNT = 1;
const MAX_COUNT = 50;

/** 引擎侧硬上限（校验用），导出仅为与 manifest 的 `cap` 建立可执行约束。 */
export const KEENABLE_LIMITS = { count: MAX_COUNT } as const;
/**
 * 每条 snippet 的字符上限（API 允许 180–10000）。
 * Keenable 默认会返回几千字符的片段，这里限制长度以控制上下文体积。
 */
const SNIPPET_MAX_LENGTH = 1000;

/**
 * 使用 Keenable 搜索网页。
 *
 * ## 参数
 *
 * 完整字段见 {@link KeenableSearchOptions}，常用参数：
 * - `query`（必填）：搜索词，不能为空。
 * - `count`：返回条数，1–50，默认 10。
 * - `site`：只搜单个站点，如 `"arxiv.org"`。
 * - `excludeDomains`：排除域名，如 `["pinterest.com"]`。
 * - `publishedAfter` / `publishedBefore`：发布时间范围，支持 `"2025-01-01"` 或 `"7d"`。
 * - `signal`：取消请求。
 *
 * ## 返回
 *
 * 返回 {@link KeenableSearchResponse}，其中 `results` 已归一化为
 * `{ title, url, snippet?, publishedAt? }`；`warning` 表示请求被特殊处理
 * （例如 query 是 URL，结果来自直接抓取而非搜索）。
 *
 * ## 错误处理
 *
 * 失败时统一抛出 {@link KeenableError}，不返回错误对象：
 * - `code === "invalid_parameter"`：参数错误，`param` 指出字段，修正后重试。
 * - `code === "insufficient_credits"`：余额不足，不要重试。
 * - `type === "authentication_error"` 或 `"permission_error"`：key 无效/被吊销，不要重试。
 * - `retryable === true`：可等待 `retryAfterSeconds` 秒后原样重试。API 未返回该字段时，
 *   408/429/5xx 会按 HTTP 语义视为可重试。
 * - `code === "network_error"`：网络失败，底层错误保存在 `cause`；
 *   `code === "invalid_response"`：响应格式不符合预期。
 * - 本地参数校验抛出的 `invalid_parameter` 没有 `status`，且 `retryable` 为 `false`。
 *
 * 本函数不自动重试，是否重试由调用方决定。完整错误码见
 * {@link https://docs.keenable.ai/errors}。
 *
 * @param options 搜索参数，见 {@link KeenableSearchOptions}。
 * @returns 归一化后的搜索结果，见 {@link KeenableSearchResponse}。
 * @throws {KeenableError} 参数非法、网络失败、HTTP 非 2xx 或响应不是合法 JSON 时抛出。
 * @throws {DOMException} 当传入的 `signal` 被中止时，保留原始的 `AbortError`。
 *
 * @example 基本调用
 * ```ts
 * const { results } = await searchKeenable({
 *   query: "typescript tutorial",
 *   count: 3,
 *   site: "dev.to",
 *   excludeDomains: ["pinterest.com"],
 *   publishedAfter: "2025-01-01",
 * });
 *
 * for (const result of results) {
 *   console.log(result.title, result.url);
 * }
 * ```
 *
 * @example 错误处理
 * ```ts
 * import { searchKeenable, KeenableError } from "./src/engines/keenable.ts";
 *
 * try {
 *   const { results } = await searchKeenable({ query: "typescript" });
 *   console.log(results);
 * } catch (error) {
 *   if (error instanceof KeenableError) {
 *     if (error.code === "insufficient_credits") {
 *       console.error("Keenable 余额不足，请充值");
 *     } else if (error.retryable) {
 *       console.warn(`可重试，建议 ${error.retryAfterSeconds ?? 1} 秒后再试`);
 *     } else {
 *       console.error(error.message, error.fix ?? "");
 *     }
 *   } else {
 *     throw error; // 例如 AbortError
 *   }
 * }
 * ```
 */
export async function searchKeenable(options: KeenableSearchOptions): Promise<KeenableSearchResponse> {
	if (!isRecord(options)) {
		throw new KeenableError("options must be an object", {
			code: "invalid_parameter",
			param: "options",
			retryable: false,
		});
	}

	const {
		query,
		count = DEFAULT_COUNT,
		site,
		excludeDomains,
		publishedAfter,
		publishedBefore,
		signal,
	} = options;

	if (typeof query !== "string" || !query.trim()) {
		throw new KeenableError("query must be a non-empty string", {
			code: "invalid_parameter",
			param: "query",
			retryable: false,
		});
	}
	if (!Number.isInteger(count) || count < MIN_COUNT || count > MAX_COUNT) {
		throw new KeenableError(`count must be an integer between ${MIN_COUNT} and ${MAX_COUNT}`, {
			code: "invalid_parameter",
			param: "count",
			retryable: false,
		});
	}
	if (site !== undefined && typeof site !== "string") {
		throw new KeenableError("site must be a string", {
			code: "invalid_parameter",
			param: "site",
			retryable: false,
		});
	}
	if (
		excludeDomains !== undefined &&
		(!Array.isArray(excludeDomains) || !excludeDomains.every((domain) => typeof domain === "string"))
	) {
		throw new KeenableError("excludeDomains must be an array of strings", {
			code: "invalid_parameter",
			param: "excludeDomains",
			retryable: false,
		});
	}
	if (publishedAfter !== undefined && typeof publishedAfter !== "string") {
		throw new KeenableError("publishedAfter must be a string", {
			code: "invalid_parameter",
			param: "publishedAfter",
			retryable: false,
		});
	}
	if (publishedBefore !== undefined && typeof publishedBefore !== "string") {
		throw new KeenableError("publishedBefore must be a string", {
			code: "invalid_parameter",
			param: "publishedBefore",
			retryable: false,
		});
	}

	// 去掉首尾空白；空的站点/域名列表按“未设置”处理，避免发空参数被 API 拒绝。
	const normalizedSite = site?.trim();
	const normalizedExcludeDomains = excludeDomains?.map((domain) => domain.trim()).filter(Boolean);
	const normalizedPublishedAfter = publishedAfter?.trim();
	const normalizedPublishedBefore = publishedBefore?.trim();

	const apiKey = getKeenableApiKey();
	const { body, response } = await postKeenable(
		"/v1/search",
		{
			query,
			max_results: count,
			snippet_max_length: SNIPPET_MAX_LENGTH,
			...(normalizedSite ? { site: normalizedSite } : {}),
			...(normalizedExcludeDomains?.length ? { exclude_domains: normalizedExcludeDomains } : {}),
			...(normalizedPublishedAfter ? { published_after: normalizedPublishedAfter } : {}),
			...(normalizedPublishedBefore ? { published_before: normalizedPublishedBefore } : {}),
		},
		signal,
		apiKey,
	);

	if (!response.ok) {
		throw toKeenableError(response.status, body, response.headers);
	}

	const data = parseResponseBody(body, response);

	// 把 API 字段（snake_case、字段可能缺失）转换成稳定的对外结构。
	const results = (data.results ?? []).map((result) => {
		const url = asString(result.url);
		return {
			title: asString(result.title) ?? url ?? "",
			url: url ?? "",
			snippet: asString(result.snippet),
			publishedAt: asString(result.published_at),
		};
	});

	return {
		query: asString(data.query) ?? query,
		mode: asString(data.mode),
		warning: asString(data.warning),
		results,
	};
}

/**
 * 使用 Keenable 读取网页正文，返回 markdown。
 *
 * 当前只支持 URL → markdown；未提供 `prompt`、`schema`、`links`、`images`。
 *
 * ## 参数
 *
 * - `urls`（必填）：1–20 个 `http`/`https` 绝对 URL；没有 API key 时只能 1 个。
 * - `maxChars`：每个页面 `content` 的最大字符数；不传则由 API 使用默认值 50,000。
 * - `maxAgeHours`：索引副本的最大年龄，0 表示强制实时读取，最大 720。
 * - `signal`：取消请求。
 *
 * ## 返回
 *
 * `results` 与 `urls` 顺序一致。**单页失败不会抛错**，而是放在
 * `results[i].error`；成功页的 `results[i].url` 是重定向后的最终地址，
 * 失败条目则是入参原 URL。
 *
 * ## 错误处理
 *
 * 整个调用失败时抛 {@link KeenableError}，例如参数非法、401/402/403/429、
 * 网络失败或响应格式不符合预期。
 *
 * 单页 404 等错误仍然返回 `200`，需要检查 `results[i].error`，不要只依赖
 * `try/catch`。
 *
 * @param options 读取参数，见 {@link KeenableFetchOptions}。
 * @returns 每页的读取结果，见 {@link KeenableFetchResponse}。
 * @throws {KeenableError} 参数非法、网络失败、HTTP 非 2xx 或响应格式错误时抛出。
 * @throws {DOMException} 当传入的 `signal` 被中止时，保留原始的 `AbortError`。
 *
 * @example
 * ```ts
 * const { results } = await fetchKeenable({
 *   urls: ["https://example.com/article"],
 *   maxChars: 20000,
 * });
 *
 * for (const page of results) {
 *   if (page.error) {
 *     console.error(page.url, page.error.code);
 *     continue;
 *   }
 *   console.log(page.title, page.url);
 *   console.log(page.content);
 * }
 * ```
 */
export async function fetchKeenable(options: KeenableFetchOptions): Promise<KeenableFetchResponse> {
	if (!isRecord(options)) {
		throw new KeenableError("options must be an object", {
			code: "invalid_parameter",
			param: "options",
			retryable: false,
		});
	}

	const { urls, maxChars, maxAgeHours, signal } = options;

	if (!Array.isArray(urls) || urls.length < 1 || urls.length > 20) {
		throw new KeenableError("urls must be an array of 1 to 20 URLs", {
			code: "invalid_parameter",
			param: "urls",
			retryable: false,
		});
	}

	const seen = new Set<string>();
	const normalizedUrls = urls.map((value, index) => {
		const param = `urls[${index}]`;

		if (typeof value !== "string" || !value.trim()) {
			throw new KeenableError(`${param} must be a non-empty string`, {
				code: "invalid_parameter",
				param,
				retryable: false,
			});
		}

		const url = value.trim();
		if (url.length > 8192) {
			throw new KeenableError(`${param} must not be longer than 8192 characters`, {
				code: "invalid_parameter",
				param,
				retryable: false,
			});
		}
		if (seen.has(url)) {
			throw new KeenableError(`${param} duplicates an earlier URL`, {
				code: "invalid_parameter",
				param,
				retryable: false,
			});
		}
		seen.add(url);

		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			throw new KeenableError(`${param} must be an absolute URL`, {
				code: "invalid_parameter",
				param,
				retryable: false,
			});
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new KeenableError(`${param} must use http or https`, {
				code: "invalid_parameter",
				param,
				retryable: false,
			});
		}

		return url;
	});

	if (maxChars !== undefined && (!Number.isInteger(maxChars) || maxChars < 1)) {
		throw new KeenableError("maxChars must be an integer greater than or equal to 1", {
			code: "invalid_parameter",
			param: "maxChars",
			retryable: false,
		});
	}
	if (
		maxAgeHours !== undefined &&
		(typeof maxAgeHours !== "number" ||
			!Number.isFinite(maxAgeHours) ||
			maxAgeHours < 0 ||
			maxAgeHours > 720)
	) {
		throw new KeenableError("maxAgeHours must be a number between 0 and 720", {
			code: "invalid_parameter",
			param: "maxAgeHours",
			retryable: false,
		});
	}

	// 公共端点一次只能读一个 URL；批量读取必须带 key。
	const apiKey = getKeenableApiKey();
	if (!apiKey && normalizedUrls.length > 1) {
		throw new KeenableError(
			"The keyless fetch endpoint supports only one URL; set KEENABLE_API_KEY for batch fetches",
			{
				code: "invalid_parameter",
				param: "urls",
				retryable: false,
			},
		);
	}

	const payload = {
		urls: normalizedUrls,
		...(maxChars !== undefined ? { content: { max_chars: maxChars } } : {}),
		...(maxAgeHours !== undefined ? { retrieval: { max_age_hours: maxAgeHours } } : {}),
	};

	const { body, response } = await postKeenable("/v1/fetch", payload, signal, apiKey);
	if (!response.ok) {
		throw toKeenableError(response.status, body, response.headers);
	}

	return parseFetchResponseBody(body, response, normalizedUrls.length);
}
