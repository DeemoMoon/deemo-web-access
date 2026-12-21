/**
 * Exa API 封装：搜索与内容读取。
 *
 * 所属层次：**wire 层**（src/engines/）。只负责请求构造、参数校验、响应解析与错误对象；
 * 跨引擎语义在 src/contract/，选择与降级在 src/router/。
 * - `searchExa()`：调用 `POST /search`，按 query 搜索网页。
 * - `fetchExaContents()`：调用 `POST /contents`，读取已知 URL 的正文/片段/摘要。
 *
 * 两者都负责发请求、校验参数，并把 Exa 的原始响应归一化成稳定结构。
 *
 * 认证：读取环境变量 `EXA_API_KEY`，通过 `x-api-key` 头发送。
 *
 * @see https://exa.ai/docs/reference/search
 * @see https://exa.ai/docs/reference/get-contents
 */

import { asNumber, asString, isRecord, redactSecret, retryAfterHeader, PROVIDER_RESPONSE_MAX_CHARS } from "./primitives.ts";
import { isValidCalendarParts } from "./dates.ts";

/** `searchExa()` 的入参。 */
export interface ExaSearchOptions {
	/** 搜索词。Exa 的索引是语义检索，建议用自然语言描述想要的页面。 */
	query: string;
	/** 返回条数，1–100；不传时由 Exa 使用默认值 10。 */
	count?: number;
	/**
	 * 搜索模式。
	 *
	 * - `auto`：默认，平衡质量与速度。
	 * - `lite`：更低成本、更低延迟，但只接受部分参数，且不支持 `maxAgeHours`。
	 *
	 * 不传时使用 Exa 默认的 `auto`。`deep` / `deep-lite` 未暴露。
	 */
	type?: "auto" | "lite";
	/**
	 * 只在这些域名或路径内搜索，最多 1200 个。
	 * 每项可以是 `example.com`、`example.com/docs` 或 `*.example.com`。
	 */
	includeDomains?: string[];
	/**
	 * 排除这些域名或路径，最多 1200 个。格式同 {@link includeDomains}。
	 */
	excludeDomains?: string[];
	/** 发布时间下界，ISO 8601 日期或日期时间，例如 `"2025-01-01"` 或 `"2025-01-01T00:00:00.000Z"`。 */
	startPublishedDate?: string;
	/** 发布时间上界，格式同 {@link startPublishedDate}。 */
	endPublishedDate?: string;
	/**
	 * 缓存内容的最大年龄（小时），-1 只用缓存，0 实时读取，最大 720。
	 * `type: "lite"` 不支持此参数。
	 */
	maxAgeHours?: number;
	/**
	 * 聚焦某类来源。
	 *
	 * 常用值：`company`、`publication`、`news`、`personal site`、
	 * `financial report`、`people`；其他字符串会作为类别提示。
	 * `company` / `people` 不支持发布时间过滤，`people` 还不支持 excludeDomains。
	 */
	category?: string;
	/** 自定义 highlights 的选取查询；不传则使用搜索 query。 */
	highlightsQuery?: string;
	/** 每条结果的 highlights 总字符上限，1–1,000,000。 */
	highlightsMaxCharacters?: number;
	/**
	 * 是否请求 highlights；默认 true。
	 *
	 * 如果只需要 `text` 或 `summary`，可以设为 false，减少 payload 和上下文。
	 * 设置 `highlightsQuery` / `highlightsMaxCharacters` 时不能同时设为 false。
	 */
	highlights?: boolean;
	/**
	 * 是否返回整页正文；默认 false。
	 *
	 * 整页可能非常长，建议同时设置 `textMaxCharacters` 控制上下文和费用。
	 * 显式设为 false 时，不能再传 `textMaxCharacters`。
	 */
	text?: boolean;
	/** 正文最大字符数，1–1,000,000；设置后自动请求正文。 */
	textMaxCharacters?: number;
	/**
	 * 是否让 Exa 为每条结果生成摘要；默认 false。
	 *
	 * 每条结果会增加一次模型调用，带来额外费用和延迟。
	 * `type: "lite"` 不支持摘要；显式设为 false 时，不能再传 `summaryQuery` / `summarySchema`。
	 */
	summary?: boolean;
	/** 自定义摘要指令；设置后自动请求摘要。 */
	summaryQuery?: string;
	/**
	 * 可选的 JSON Schema。设置后摘要会以符合该 schema 的 JSON 字符串返回，
	 * 调用方需要 `JSON.parse` 后再使用。
	 */
	summarySchema?: Record<string, unknown>;
	/** 是否过滤不安全内容；默认 false，开启后结果可能变少。 */
	moderation?: boolean;
	/**
	 * 这次搜索服务的更大目标，例如“比较多个厂商的定价，优先官方页面，
	 * 排除第三方聚合站，提取月费和年费”。
	 *
	 * `query` 说明要检索什么，`objective` 说明这次检索是哪个任务的一步、
	 * 结果要满足什么。Exa 官方建议在把搜索作为模型工具时传入。
	 * 本函数保持可选以兼容直接调用；工具层可以把它设为必填。
	 */
	objective?: string;
	/** 用于取消请求，例如调用方超时或用户中止。 */
	signal?: AbortSignal;
}

/** 单条搜索结果，已从 Exa 的原始字段归一化。 */
export interface ExaSearchResult {
	/** 页面标题；缺失时回退为 URL。 */
	title: string;
	/** 页面地址。 */
	url: string;
	/** 与查询最相关的正文片段；由 `highlights` 拼接而来，可能为空。 */
	snippet?: string;
	/** 整页正文；只有请求了 `text` / `textMaxCharacters` 时才有。 */
	text?: string;
	/**
	 * 模型生成的摘要；只有请求了 `summary` / `summaryQuery` / `summarySchema` 时才有。
	 * 传了 `summarySchema` 时，它是符合 schema 的 JSON 字符串，需要 `JSON.parse`。
	 */
	summary?: string;
	/** 发布时间，ISO 8601 字符串；Exa 未提供时为空。 */
	publishedAt?: string;
}

/** Exa 返回的 notice：写给模型的执行说明，应随结果一起传给模型。 */
export interface ExaNotice {
	/** 机器可读的 notice code，例如 `RESTRICTIONS_RELAXED`。 */
	code?: string;
	/** 相关请求字段的 JSON Pointer，例如 `/query`。 */
	path?: string;
	/** 完整的人类可读说明。 */
	message: string;
	/** 附加的机器可读信息，例如被放宽的操作符。 */
	details?: unknown;
}

/** Exa 返回的 warning：写给开发者，不应传给模型。 */
export interface ExaWarning {
	/** 机器可读的 warning code，例如 `IGNORED_FIELD`。 */
	code?: string;
	/** 相关请求字段的 JSON Pointer。 */
	path?: string;
	/** 完整的人类可读说明。 */
	message: string;
}

/** `searchExa()` 的返回值。 */
export interface ExaSearchResponse {
	/** 本次搜索使用的 query（已 trim）。 */
	query: string;
	/** Exa 的请求 ID，反馈问题时使用。 */
	requestId?: string;
	/** 搜索结果，按相关性排序。 */
	results: ExaSearchResult[];
	/** 执行说明，应随结果一起给模型；没有时为空。 */
	notices?: ExaNotice[];
	/** 请求级警告，供开发者记录日志；不要传给模型。 */
	warnings?: ExaWarning[];
	/** Exa 服务端处理耗时（毫秒），用于观察延迟。 */
	searchTime?: number;
	/** Exa 返回的费用明细，结构随 API 版本变化，原样透传。 */
	costDollars?: Record<string, unknown>;
}

/** `fetchExaContents()` 的入参。 */
export interface ExaContentsOptions {
	/**
	 * 要读取的页面，1–100 个。
	 * 每个必须是 `http`/`https` 绝对 URL，最多 2048 字符。
	 * 重复 URL 会自动去重，保持首次出现的顺序。
	 */
	urls: string[];
	/**
	 * 是否请求 highlights；默认 true。
	 *
	 * 只想要 `text` 或 `summary` 时设为 false，避免多请求一种内容视图。
	 * 设置 `highlightsQuery` / `highlightsMaxCharacters` 时不能同时设为 false。
	 */
	highlights?: boolean;
	/** 自定义 highlights 的选取查询；不传则按页面内容自动选择。 */
	highlightsQuery?: string;
	/** 每条结果的 highlights 总字符上限，1–1,000,000。 */
	highlightsMaxCharacters?: number;
	/**
	 * 是否返回整页正文；默认 false。
	 *
	 * 正文可能非常长（API 默认上限 5,000,000 字符），建议设置 `textMaxCharacters`。
	 * 注意 `highlights` 默认仍为 true；只想要正文时请同时传 `highlights: false`。
	 */
	text?: boolean;
	/** 正文最大字符数，1–5,000,000；设置后自动请求正文。 */
	textMaxCharacters?: number;
	/**
	 * 是否让 Exa 为每条结果生成摘要；默认 false。
	 * 注意 `highlights` 默认仍为 true；只想要摘要时请同时传 `highlights: false`。
	 */
	summary?: boolean;
	/** 自定义摘要指令；设置后自动请求摘要。 */
	summaryQuery?: string;
	/** 可选 JSON Schema；摘要会以符合 schema 的 JSON 字符串返回。 */
	summarySchema?: Record<string, unknown>;
	/** 缓存内容最大年龄（小时），-1 只用缓存，0 实时读取，最大 720。 */
	maxAgeHours?: number;
	/**
	 * 实时抓取超时，1–90000 毫秒，默认 10000。
	 * 仅在发生实时抓取时生效；`maxAgeHours: -1` 时不能设置。
	 */
	livecrawlTimeout?: number;
	/** 用于取消请求。 */
	signal?: AbortSignal;
}

/** `fetchExaContents()` 返回的单页内容。 */
export interface ExaContentsResult {
	/** Exa 的文档 ID；API 返回时才有。 */
	id?: string;
	/** 页面地址。 */
	url: string;
	/** 页面标题；缺失时回退为 URL。 */
	title: string;
	/** 与查询最相关的正文片段；由 `highlights` 拼接而来。 */
	snippet?: string;
	/** 整页正文；只有请求了 `text` / `textMaxCharacters` 时才有。 */
	text?: string;
	/** 模型生成的摘要；传了 `summarySchema` 时是 JSON 字符串。 */
	summary?: string;
	/** 发布时间，ISO 8601 字符串。 */
	publishedAt?: string;
}

/** 单个 URL 的读取状态。 */
export interface ExaContentsStatus {
	/** 请求时传入的 URL 或文档 ID。 */
	id: string;
	/** 成功或失败。 */
	status: "success" | "error";
	/** 内容来源：缓存或实时抓取。 */
	source?: "cached" | "crawled";
	/** 失败详情；`status` 为 error 时出现。 */
	error?: {
		/** Exa 的错误 tag，例如 `CRAWL_NOT_FOUND`。 */
		tag?: string;
		/** 目标页面的 HTTP 状态码。 */
		httpStatusCode?: number;
	};
}

/** `fetchExaContents()` 的返回值。 */
export interface ExaContentsResponse {
	/** Exa 请求 ID，反馈问题时使用。 */
	requestId?: string;
	/** 成功读取的页面；失败页面只出现在 `statuses` 里。 */
	results: ExaContentsResult[];
	/**
	 * 每个入参 URL 通常对应一条状态。
	 * API 省略时为 `[]`；建议按 `id` 匹配，不要假设数组顺序或长度。
	 */
	statuses: ExaContentsStatus[];
	/** 服务端处理耗时，单位毫秒。 */
	searchTime?: number;
	/** 费用明细，原样透传。 */
	costDollars?: Record<string, unknown>;
}

/** `ExaError` 携带的结构化错误信息。 */
export interface ExaErrorDetails {
	/** HTTP 状态码；本地校验或网络错误时为空。 */
	status?: number;
	/**
	 * 机器可读的错误标识。
	 *
	 * API 错误使用 Exa 返回的 `tag`，例如 `INVALID_API_KEY`；
	 * 429 没有 `tag` 时使用本地的 `RATE_LIMIT_EXCEEDED`。
	 * 本地错误使用 `MISSING_API_KEY`、`INVALID_API_KEY`、`INVALID_ARGUMENT`、
	 * `NETWORK_ERROR`、`INVALID_RESPONSE`。
	 */
	tag?: string;
	/** 参数校验失败时，出错的参数名。 */
	param?: string;
	/** Exa 请求 ID，反馈问题时使用。 */
	requestId?: string;
	/** 原样重试是否可能成功。 */
	retryable?: boolean;
	/** 建议等待的秒数，来自 `Retry-After` 头。 */
	retryAfterSeconds?: number;
	/** 底层原始错误，例如 fetch 抛出的网络错误；仅用于排障。 */
	cause?: unknown;
}

/**
 * Exa 调用失败的统一错误类型。
 *
 * 保留 Exa 错误体里的 `requestId` 和 `tag`，方便调用方按 `tag` 分支处理，
 * 而不是解析错误文本。
 */
export class ExaError extends Error {
	/** HTTP 状态码；本地校验或网络错误时为空。 */
	readonly status?: number;
	/** 机器可读的错误标识，例如 `INVALID_API_KEY`、`RATE_LIMIT_EXCEEDED`。 */
	readonly tag?: string;
	/** 参数校验失败时，出错的参数名。 */
	readonly param?: string;
	/** Exa 请求 ID，反馈问题时使用。 */
	readonly requestId?: string;
	/** 原样重试是否可能成功。 */
	readonly retryable?: boolean;
	/** 建议等待的秒数，来自 `Retry-After` 头。 */
	readonly retryAfterSeconds?: number;
	/** 底层原始错误，例如 fetch 抛出的网络错误；仅用于排障。 */
	readonly cause?: unknown;

	constructor(message: string, details: ExaErrorDetails = {}) {
		super(message);
		this.name = "ExaError";
		this.status = details.status;
		this.tag = details.tag;
		this.param = details.param;
		this.requestId = details.requestId;
		this.retryable = details.retryable;
		this.retryAfterSeconds = details.retryAfterSeconds;
		this.cause = details.cause;
	}
}

const API_BASE_URL = "https://api.exa.ai";
const MIN_COUNT = 1;
const MAX_COUNT = 100;
const MAX_CONTENTS_URLS = 100;
const MAX_URL_LENGTH = 2048;
const MAX_DOMAINS = 1200;
const MIN_MAX_AGE_HOURS = -1;
const MAX_MAX_AGE_HOURS = 720;
const MAX_CONTENT_CHARS = 1_000_000;
const MAX_CONTENTS_TEXT_CHARS = 5_000_000;
const MAX_LIVECRAWL_TIMEOUT_MS = 90_000;
const MAX_OBJECTIVE_CHARS = 4096;
/**
 * 引擎侧硬上限（校验用），导出仅为让 `test/contract/limits.test.ts` 把
 * `contract/capabilities/exa.ts` 的 `cap` / `fetch.maxBatch` 钉在一起。
 */
export const EXA_LIMITS = {
	count: MAX_COUNT,
	contentsUrls: MAX_CONTENTS_URLS,
	domains: MAX_DOMAINS,
} as const;

const ISO_8601_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_8601_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const KNOWN_CATEGORIES = new Set([
	"company",
	"publication",
	"news",
	"personal site",
	"financial report",
	"people",
]);

/** 校验并清理域名/路径过滤列表；先去重，再检查上限。 */
function normalizeDomains(value: unknown, param: string): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) {
		throw new ExaError(`${param} must be an array of up to ${MAX_DOMAINS} strings`, {
			tag: "INVALID_ARGUMENT",
			param,
			retryable: false,
		});
	}

	const domains = value.map((item, index) => {
		if (typeof item !== "string" || !item.trim()) {
			throw new ExaError(`${param}[${index}] must be a non-empty string`, {
				tag: "INVALID_ARGUMENT",
				param: `${param}[${index}]`,
				retryable: false,
			});
		}
		return item.trim();
	});

	const unique = [...new Set(domains)];
	if (unique.length > MAX_DOMAINS) {
		throw new ExaError(`${param} must contain at most ${MAX_DOMAINS} unique strings`, {
			tag: "INVALID_ARGUMENT",
			param,
			retryable: false,
		});
	}

	return unique;
}

/** 校验并清理 contents 的 URL 列表。 */
function normalizeContentsUrls(value: unknown): string[] {
	if (!Array.isArray(value) || value.length < 1 || value.length > MAX_CONTENTS_URLS) {
		throw new ExaError(`urls must be an array of 1 to ${MAX_CONTENTS_URLS} URLs`, {
			tag: "INVALID_ARGUMENT",
			param: "urls",
			retryable: false,
		});
	}

	const urls = value.map((item, index) => {
		const param = `urls[${index}]`;

		if (typeof item !== "string" || !item.trim()) {
			throw new ExaError(`${param} must be a non-empty string`, {
				tag: "INVALID_ARGUMENT",
				param,
				retryable: false,
			});
		}

		const url = item.trim();
		if (url.length > MAX_URL_LENGTH) {
			throw new ExaError(`${param} must not be longer than ${MAX_URL_LENGTH} characters`, {
				tag: "INVALID_ARGUMENT",
				param,
				retryable: false,
			});
		}

		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			throw new ExaError(`${param} must be an absolute URL`, {
				tag: "INVALID_ARGUMENT",
				param,
				retryable: false,
			});
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new ExaError(`${param} must use http or https`, {
				tag: "INVALID_ARGUMENT",
				param,
				retryable: false,
			});
		}

		return url;
	});

	return [...new Set(urls)];
}

/** 检查 `YYYY-MM-DD` 是否是真实存在的日历日期。 */
function isValidCalendarDate(value: string): boolean {
	const [yearText, monthText, dayText] = value.slice(0, 10).split("-");
	return isValidCalendarParts(Number(yearText), Number(monthText), Number(dayText));
}

/** 校验日期字符串；只接受 ISO 8601 日期或带时区的日期时间。 */
function normalizeDate(value: unknown, param: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !value.trim()) {
		throw new ExaError(`${param} must be a non-empty ISO 8601 string`, {
			tag: "INVALID_ARGUMENT",
			param,
			retryable: false,
		});
	}

	const date = value.trim();
	if (
		(!ISO_8601_DATE.test(date) && !ISO_8601_DATE_TIME.test(date)) ||
		!isValidCalendarDate(date) ||
		Number.isNaN(Date.parse(date))
	) {
		throw new ExaError(
			`${param} must be an ISO 8601 date or date-time, e.g. "2025-01-01" or "2025-01-01T00:00:00.000Z"`,
			{
				tag: "INVALID_ARGUMENT",
				param,
				retryable: false,
			},
		);
	}

	return date;
}

/**
 * 读取并校验 API key。
 *
 * Exa 的 key 会放进 HTTP header；含换行、控制字符或非 ASCII 时，
 * fetch 的报错可能回显 header 值，导致 key 泄露到错误信息里。
 */
function getExaApiKey(): string {
	const apiKey = process.env.EXA_API_KEY?.trim();

	if (!apiKey) {
		throw new ExaError("EXA_API_KEY is not set", {
			tag: "MISSING_API_KEY",
			retryable: false,
		});
	}
	if (!/^[\x20-\x7E]+$/.test(apiKey)) {
		throw new ExaError("EXA_API_KEY contains characters that are not valid in an HTTP header", {
			tag: "INVALID_API_KEY",
			param: "EXA_API_KEY",
			retryable: false,
		});
	}

	return apiKey;
}

/** 构造表示“响应格式不符合预期”的错误。 */
function invalidResponse(response: Response, reason: string, body?: string): ExaError {
	let requestId = response.headers.get("x-request-id") ?? undefined;

	if (!requestId && body) {
		try {
			const value: unknown = JSON.parse(body);
			if (isRecord(value)) requestId = asString(value.requestId);
		} catch {
			// body 不是 JSON，忽略；错误仍会带上状态码和原因。
		}
	}

	return new ExaError(`Exa returned an invalid response (HTTP ${response.status}): ${reason}`, {
		status: response.status,
		tag: "INVALID_RESPONSE",
		requestId,
		retryable: false,
	});
}

/**
 * 把 Exa 的错误响应体转换成 `ExaError`。
 *
 * Exa 的标准错误体是 `{ requestId, error, tag }`；429 可能只有 `{ error }`，
 * 因此所有字段都按可选处理。
 */
function toExaError(status: number, body: string, headers: Headers, secret?: string): ExaError {
	let parsed: Record<string, unknown> | undefined;
	try {
		const value: unknown = JSON.parse(body);
		if (isRecord(value)) parsed = value;
	} catch {
		// 非 JSON 错误体（例如网关返回的 HTML）按纯文本处理。
	}

	const rawMessage =
		asString(parsed?.error) ?? asString(parsed?.message) ?? (body.trim().slice(0, 400) || `HTTP ${status}`);
	const message = redactSecret(rawMessage, secret);

	const retryable = status === 408 || status === 429 || status >= 500;

	return new ExaError(`Exa API error (HTTP ${status}): ${message}`, {
		status,
		tag:
			asString(parsed?.tag) ??
			asString(parsed?.code) ??
			(status === 429 ? "RATE_LIMIT_EXCEEDED" : undefined),
		requestId: asString(parsed?.requestId) ?? headers.get("x-request-id") ?? undefined,
		retryable,
		retryAfterSeconds: retryAfterHeader(headers),
	});
}

/** 向 Exa 发 POST，统一处理网络失败和响应体读取失败。 */
async function postExa(
	path: string,
	payload: unknown,
	signal: AbortSignal | undefined,
	apiKey: string,
): Promise<{ body: string; response: Response }> {
	const response = await fetch(`${API_BASE_URL}${path}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-api-key": apiKey,
		},
		body: JSON.stringify(payload),
		signal,
	}).catch((error: unknown) => {
		// 用户/调用方主动中止时保留原始 AbortError，方便上层区分“取消”和“失败”。
		if (signal?.aborted) throw error;

		const reason = error instanceof Error ? error.message : String(error);
		const safeReason = redactSecret(reason, apiKey);
		throw new ExaError(`Exa request failed: ${safeReason}`, {
			tag: "NETWORK_ERROR",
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
			response.status >= 500;

		throw new ExaError(`Failed to read Exa response: ${safeReason}`, {
			status: response.status,
			tag: "NETWORK_ERROR",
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

/** 解析 notices 数组；格式不对的条目直接跳过。 */
function parseNotices(value: unknown): ExaNotice[] | undefined {
	if (!Array.isArray(value)) return undefined;

	const notices = value.flatMap((item): ExaNotice[] => {
		if (!isRecord(item)) return [];
		const message = asString(item.message);
		if (!message) return [];
		return [{
			code: asString(item.code),
			path: asString(item.path),
			message,
			details: item.details,
		}];
	});

	return notices.length > 0 ? notices : undefined;
}

/** 解析 warnings 数组；格式不对的条目直接跳过。 */
function parseWarnings(value: unknown): ExaWarning[] | undefined {
	if (!Array.isArray(value)) return undefined;

	const warnings = value.flatMap((item): ExaWarning[] => {
		if (!isRecord(item)) return [];
		const message = asString(item.message);
		if (!message) return [];
		return [{
			code: asString(item.code),
			path: asString(item.path),
			message,
		}];
	});

	return warnings.length > 0 ? warnings : undefined;
}

/** 解析并校验 Exa 的 200 响应。 */
function parseResponseBody(
	body: string,
	response: Response,
): {
	requestId?: string;
	results: ExaSearchResult[];
	notices?: ExaNotice[];
	warnings?: ExaWarning[];
	searchTime?: number;
	costDollars?: Record<string, unknown>;
} {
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

	const results = value.results.map((item): ExaSearchResult => {
		if (!isRecord(item)) {
			throw invalid("each result must be an object");
		}

		const url = asString(item.url);
		if (!url) {
			throw invalid("each result must include a non-empty url");
		}

		// Exa 只有在请求了 contents.highlights 时才返回 highlights；没有就是空。
		const highlights = Array.isArray(item.highlights)
			? item.highlights.filter((highlight): highlight is string => typeof highlight === "string" && !!highlight)
			: [];

		const result: ExaSearchResult = {
			title: asString(item.title) ?? url,
			url,
		};

		const snippet = highlights.length > 0 ? highlights.join("\n") : undefined;
		if (snippet) result.snippet = snippet;

		const text = asString(item.text);
		if (text) result.text = text;

		const summary = asString(item.summary);
		if (summary) result.summary = summary;

		const publishedAt = asString(item.publishedDate);
		if (publishedAt) result.publishedAt = publishedAt;

		return result;
	});

	return {
		requestId: asString(value.requestId) ?? response.headers.get("x-request-id") ?? undefined,
		results,
		notices: parseNotices(value.notices),
		warnings: parseWarnings(value.warnings),
		searchTime: asNumber(value.searchTime),
		costDollars: isRecord(value.costDollars) ? value.costDollars : undefined,
	};
}

/** 解析并校验 Exa contents 的 200 响应。 */
function parseContentsResponseBody(body: string, response: Response): ExaContentsResponse {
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
	if (value.statuses !== undefined && value.statuses !== null && !Array.isArray(value.statuses)) {
		throw invalid("statuses must be an array");
	}

	const results = value.results.map((item): ExaContentsResult => {
		if (!isRecord(item)) {
			throw invalid("each result must be an object");
		}

		const url = asString(item.url);
		if (!url) {
			throw invalid("each result must include a non-empty url");
		}

		const result: ExaContentsResult = {
			title: asString(item.title) ?? url,
			url,
		};

		const id = asString(item.id);
		if (id) result.id = id;

		const highlights = Array.isArray(item.highlights)
			? item.highlights
					.filter((highlight): highlight is string => typeof highlight === "string" && !!highlight.trim())
					.map((highlight) => highlight.trim())
			: [];
		const snippet = highlights.length > 0 ? highlights.join("\n") : undefined;
		if (snippet) result.snippet = snippet;

		const text = asString(item.text);
		if (text) result.text = text;

		const summary = asString(item.summary);
		if (summary) result.summary = summary;

		const publishedAt = asString(item.publishedDate);
		if (publishedAt) result.publishedAt = publishedAt;

		return result;
	});

	const statuses = (value.statuses ?? []).map((item): ExaContentsStatus => {
		if (!isRecord(item)) {
			throw invalid("each status must be an object");
		}

		const id = asString(item.id);
		if (!id) {
			throw invalid("each status must include a non-empty id");
		}
		if (item.status !== "success" && item.status !== "error") {
			throw invalid("each status must be \"success\" or \"error\"");
		}

		const status: ExaContentsStatus = { id, status: item.status };

		if (item.source === "cached" || item.source === "crawled") {
			status.source = item.source;
		}

		if (isRecord(item.error)) {
			const error = {
				tag: asString(item.error.tag),
				httpStatusCode: asNumber(item.error.httpStatusCode),
			};
			if (error.tag !== undefined || error.httpStatusCode !== undefined) {
				status.error = error;
			}
		}

		return status;
	});

	return {
		requestId: asString(value.requestId) ?? response.headers.get("x-request-id") ?? undefined,
		results,
		statuses,
		searchTime: asNumber(value.searchTime),
		costDollars: isRecord(value.costDollars) ? value.costDollars : undefined,
	};
}

/**
 * 使用 Exa 搜索网页。
 *
 * 默认请求 `contents.highlights: true`，每条结果包含与查询最相关的
 * 正文片段；传 `text` / `textMaxCharacters` 时才会额外返回整页正文。
 *
 * ## 参数
 *
 * - `query`（必填）：搜索词，不能为空。
 * - `count`：返回条数，1–100；不传时由 Exa 使用默认值 10。
 * - `type`：`auto`（默认）或 `lite`；`lite` 更快更便宜，但不支持 `maxAgeHours`。
 * - `includeDomains` / `excludeDomains`：域名或路径过滤，最多 1200 个。
 * - `startPublishedDate` / `endPublishedDate`：发布时间范围，ISO 8601 日期或日期时间。
 * - `maxAgeHours`：缓存内容最大年龄，-1 到 720；`lite` 不支持。
 * - `category`：聚焦来源类型，例如 `publication`、`news`、`company`；
 *   `company` / `people` 不支持发布时间过滤，`people` 不支持 `excludeDomains`。
 * - `highlights`：是否请求 highlights，默认 true；只取 text/summary 时可设为 false。
 * - `highlightsQuery` / `highlightsMaxCharacters`：控制 highlights 的选取和长度。
 * - `text` / `textMaxCharacters`：请求整页正文；`text: true` 可能很长，建议配合上限。
 * - `summary` / `summaryQuery` / `summarySchema`：为每条结果生成摘要；增加模型调用。
 * - `moderation`：过滤不安全内容。
 * - `objective`：这次搜索服务的更大目标，适合由模型提供。
 * - `signal`：取消请求。
 *
 * ## 返回
 *
 * `results` 已归一化为 `{ title, url, snippet?, text?, summary?, publishedAt? }`。
 * `text` 只在请求了正文时出现，`summary` 只在请求了摘要时出现。
 *
 * 另外还可能返回：
 * - `notices`：执行说明，应随结果一起给模型，例如站点限制被放宽。
 * - `warnings`：请求级警告，供开发者记录日志，**不要传给模型**。
 * - `searchTime`：服务端处理耗时，单位毫秒。
 * - `costDollars`：费用明细，原样透传。
 * - `requestId`：请求 ID，排查问题时使用。
 *
 * ## 错误处理
 *
 * 失败时统一抛出 {@link ExaError}：
 * - `tag === "MISSING_API_KEY"` / `"INVALID_API_KEY"`：环境变量未设置或格式非法。
 * - `tag === "INVALID_ARGUMENT"`：参数错误，`param` 指出字段。
 * - `tag === "NETWORK_ERROR"`：网络失败，底层错误保存在 `cause`。
 * - `tag === "INVALID_RESPONSE"`：响应格式不符合预期。
 * - 其他 `tag`：来自 Exa，例如 `INVALID_REQUEST_BODY`、`RATE_LIMIT_EXCEEDED`；
 *   `retryable` 为 true 时可按 `retryAfterSeconds` 等待后重试。
 *
 * 本函数不自动重试，是否重试由调用方决定。Exa 错误码见
 * {@link https://exa.ai/docs/reference/error-codes}。
 *
 * @param options 搜索参数，见 {@link ExaSearchOptions}。
 * @returns 归一化后的搜索结果，见 {@link ExaSearchResponse}。
 * @throws {ExaError} 参数非法、缺少 key、网络失败、HTTP 非 2xx 或响应格式错误时抛出。
 * @throws {DOMException} 当传入的 `signal` 被中止或超时时，保留原始 `AbortError` / `TimeoutError`。
 *
 * @example 基本调用
 * ```ts
 * const { results } = await searchExa({
 *   query: "post-training quantization LLM",
 *   count: 5,
 *   objective: "比较不同量化方法的精度与显存占用，优先论文和官方文档",
 * });
 *
 * for (const result of results) {
 *   console.log(result.title, result.url);
 * }
 * ```
 *
 * @example 错误处理
 * ```ts
 * try {
 *   await searchExa({ query: "typescript tutorial" });
 * } catch (error) {
 *   if (error instanceof ExaError) {
 *     if (error.tag === "RATE_LIMIT_EXCEEDED") {
 *       console.warn(`等待 ${error.retryAfterSeconds ?? 1} 秒后重试`);
 *     } else if (error.tag === "MISSING_API_KEY") {
 *       console.error("请设置 EXA_API_KEY");
 *     }
 *   }
 * }
 * ```
 */
export async function searchExa(options: ExaSearchOptions): Promise<ExaSearchResponse> {
	if (!isRecord(options)) {
		throw new ExaError("options must be an object", {
			tag: "INVALID_ARGUMENT",
			param: "options",
			retryable: false,
		});
	}

	const {
		query,
		count,
		type,
		includeDomains,
		excludeDomains,
		startPublishedDate,
		endPublishedDate,
		maxAgeHours,
		category,
		highlights,
		highlightsQuery,
		highlightsMaxCharacters,
		text,
		textMaxCharacters,
		summary,
		summaryQuery,
		summarySchema,
		moderation,
		objective,
		signal,
	} = options;

	if (typeof query !== "string" || !query.trim()) {
		throw new ExaError("query must be a non-empty string", {
			tag: "INVALID_ARGUMENT",
			param: "query",
			retryable: false,
		});
	}
	const normalizedQuery = query.trim();
	if (count !== undefined && (!Number.isInteger(count) || count < MIN_COUNT || count > MAX_COUNT)) {
		throw new ExaError(`count must be an integer between ${MIN_COUNT} and ${MAX_COUNT}`, {
			tag: "INVALID_ARGUMENT",
			param: "count",
			retryable: false,
		});
	}
	if (type !== undefined && type !== "auto" && type !== "lite") {
		throw new ExaError("type must be \"auto\" or \"lite\"", {
			tag: "INVALID_ARGUMENT",
			param: "type",
			retryable: false,
		});
	}
	if (objective !== undefined && typeof objective !== "string") {
		throw new ExaError("objective must be a string", {
			tag: "INVALID_ARGUMENT",
			param: "objective",
			retryable: false,
		});
	}
	if (
		maxAgeHours !== undefined &&
		(!Number.isInteger(maxAgeHours) ||
			maxAgeHours < MIN_MAX_AGE_HOURS ||
			maxAgeHours > MAX_MAX_AGE_HOURS)
	) {
		throw new ExaError(
			`maxAgeHours must be an integer between ${MIN_MAX_AGE_HOURS} and ${MAX_MAX_AGE_HOURS}`,
			{
				tag: "INVALID_ARGUMENT",
				param: "maxAgeHours",
				retryable: false,
			},
		);
	}
	if (type === "lite" && maxAgeHours !== undefined) {
		throw new ExaError("maxAgeHours is not supported by lite search", {
			tag: "INVALID_ARGUMENT",
			param: "maxAgeHours",
			retryable: false,
		});
	}
	if (category !== undefined && (typeof category !== "string" || !category.trim())) {
		throw new ExaError("category must be a non-empty string", {
			tag: "INVALID_ARGUMENT",
			param: "category",
			retryable: false,
		});
	}
	if (highlightsQuery !== undefined && (typeof highlightsQuery !== "string" || !highlightsQuery.trim())) {
		throw new ExaError("highlightsQuery must be a non-empty string", {
			tag: "INVALID_ARGUMENT",
			param: "highlightsQuery",
			retryable: false,
		});
	}
	if (
		highlightsMaxCharacters !== undefined &&
		(!Number.isInteger(highlightsMaxCharacters) ||
			highlightsMaxCharacters < 1 ||
			highlightsMaxCharacters > MAX_CONTENT_CHARS)
	) {
		throw new ExaError(
			`highlightsMaxCharacters must be an integer between 1 and ${MAX_CONTENT_CHARS}`,
			{
				tag: "INVALID_ARGUMENT",
				param: "highlightsMaxCharacters",
				retryable: false,
			},
		);
	}
	if (highlights !== undefined && typeof highlights !== "boolean") {
		throw new ExaError("highlights must be a boolean", {
			tag: "INVALID_ARGUMENT",
			param: "highlights",
			retryable: false,
		});
	}
	if (highlights === false && (highlightsQuery !== undefined || highlightsMaxCharacters !== undefined)) {
		throw new ExaError("highlights cannot be false when highlightsQuery or highlightsMaxCharacters is set", {
			tag: "INVALID_ARGUMENT",
			param: "highlights",
			retryable: false,
		});
	}
	if (text !== undefined && typeof text !== "boolean") {
		throw new ExaError("text must be a boolean", {
			tag: "INVALID_ARGUMENT",
			param: "text",
			retryable: false,
		});
	}
	if (text === false && textMaxCharacters !== undefined) {
		throw new ExaError("text cannot be false when textMaxCharacters is set", {
			tag: "INVALID_ARGUMENT",
			param: "text",
			retryable: false,
		});
	}
	if (summary !== undefined && typeof summary !== "boolean") {
		throw new ExaError("summary must be a boolean", {
			tag: "INVALID_ARGUMENT",
			param: "summary",
			retryable: false,
		});
	}
	if (summaryQuery !== undefined && (typeof summaryQuery !== "string" || !summaryQuery.trim())) {
		throw new ExaError("summaryQuery must be a non-empty string", {
			tag: "INVALID_ARGUMENT",
			param: "summaryQuery",
			retryable: false,
		});
	}
	if (summarySchema !== undefined && !isRecord(summarySchema)) {
		throw new ExaError("summarySchema must be a JSON object", {
			tag: "INVALID_ARGUMENT",
			param: "summarySchema",
			retryable: false,
		});
	}
	if (summary === false && (summaryQuery !== undefined || summarySchema !== undefined)) {
		throw new ExaError("summary cannot be false when summaryQuery or summarySchema is set", {
			tag: "INVALID_ARGUMENT",
			param: "summary",
			retryable: false,
		});
	}
	if (
		textMaxCharacters !== undefined &&
		(!Number.isInteger(textMaxCharacters) ||
			textMaxCharacters < 1 ||
			textMaxCharacters > MAX_CONTENT_CHARS)
	) {
		throw new ExaError(`textMaxCharacters must be an integer between 1 and ${MAX_CONTENT_CHARS}`, {
			tag: "INVALID_ARGUMENT",
			param: "textMaxCharacters",
			retryable: false,
		});
	}
	if (moderation !== undefined && typeof moderation !== "boolean") {
		throw new ExaError("moderation must be a boolean", {
			tag: "INVALID_ARGUMENT",
			param: "moderation",
			retryable: false,
		});
	}

	const normalizedObjective = objective?.trim();
	if (normalizedObjective && normalizedObjective.length > MAX_OBJECTIVE_CHARS) {
		throw new ExaError(`objective must not be longer than ${MAX_OBJECTIVE_CHARS} characters`, {
			tag: "INVALID_ARGUMENT",
			param: "objective",
			retryable: false,
		});
	}

	const normalizedIncludeDomains = normalizeDomains(includeDomains, "includeDomains");
	const normalizedExcludeDomains = normalizeDomains(excludeDomains, "excludeDomains");
	const normalizedStartDate = normalizeDate(startPublishedDate, "startPublishedDate");
	const normalizedEndDate = normalizeDate(endPublishedDate, "endPublishedDate");
	const normalizedCategory = (() => {
		const trimmed = category?.trim();
		if (!trimmed) return undefined;
		const lower = trimmed.toLowerCase();
		return KNOWN_CATEGORIES.has(lower) ? lower : trimmed;
	})();
	const normalizedHighlightsQuery = highlightsQuery?.trim();

	// Exa 明确限制：company / people 不支持发布时间过滤，people 不支持 excludeDomains。
	if ((normalizedCategory === "company" || normalizedCategory === "people") && (normalizedStartDate || normalizedEndDate)) {
		throw new ExaError(`category "${normalizedCategory}" does not support published-date filters`, {
			tag: "INVALID_ARGUMENT",
			param: normalizedStartDate ? "startPublishedDate" : "endPublishedDate",
			retryable: false,
		});
	}
	if (normalizedCategory === "people" && normalizedExcludeDomains?.length) {
		throw new ExaError('category "people" does not support excludeDomains', {
			tag: "INVALID_ARGUMENT",
			param: "excludeDomains",
			retryable: false,
		});
	}

	const highlightsOption =
		highlights === false
			? false
			: normalizedHighlightsQuery || highlightsMaxCharacters !== undefined
				? {
						...(normalizedHighlightsQuery ? { query: normalizedHighlightsQuery } : {}),
						...(highlightsMaxCharacters !== undefined ? { maxCharacters: highlightsMaxCharacters } : {}),
					}
				: true;
	const textOption =
		textMaxCharacters !== undefined
			? { maxCharacters: textMaxCharacters }
			: text === true
				? true
				: undefined;

	const normalizedSummaryQuery = summaryQuery?.trim();
	const summaryRequested =
		summary === true || normalizedSummaryQuery !== undefined || summarySchema !== undefined;

	if (type === "lite" && summaryRequested) {
		throw new ExaError("summary is not supported by lite search", {
			tag: "INVALID_ARGUMENT",
			param: "summary",
			retryable: false,
		});
	}

	const summaryOption = summaryRequested
		? {
				...(normalizedSummaryQuery ? { query: normalizedSummaryQuery } : {}),
				...(summarySchema !== undefined ? { schema: summarySchema } : {}),
			}
		: undefined;

	const contents = {
		...(highlightsOption !== undefined ? { highlights: highlightsOption } : {}),
		...(textOption !== undefined ? { text: textOption } : {}),
		...(summaryOption !== undefined ? { summary: summaryOption } : {}),
		...(maxAgeHours !== undefined ? { maxAgeHours } : {}),
	};

	const apiKey = getExaApiKey();

	const { body, response } = await postExa(
		"/search",
		{
			query: normalizedQuery,
			...(normalizedObjective ? { objective: normalizedObjective } : {}),
			// 只在显式传入 count 时发送，否则让 Exa 使用默认值 10。
			...(count !== undefined ? { numResults: count } : {}),
			...(type ? { type } : {}),
			...(normalizedIncludeDomains?.length ? { includeDomains: normalizedIncludeDomains } : {}),
			...(normalizedExcludeDomains?.length ? { excludeDomains: normalizedExcludeDomains } : {}),
			...(normalizedStartDate ? { startPublishedDate: normalizedStartDate } : {}),
			...(normalizedEndDate ? { endPublishedDate: normalizedEndDate } : {}),
			...(normalizedCategory ? { category: normalizedCategory } : {}),
			...(moderation === true ? { moderation: true } : {}),
			// Exa 默认只返回标题/URL 等元数据；highlights 是官方推荐的
			// 低成本正文片段，不拉整页。
			...(Object.keys(contents).length > 0 ? { contents } : {}),
		},
		signal,
		apiKey,
	);

	if (!response.ok) {
		throw toExaError(response.status, body, response.headers, apiKey);
	}

	const data = parseResponseBody(body, response);

	return {
		query: normalizedQuery,
		requestId: data.requestId,
		results: data.results,
		...(data.notices ? { notices: data.notices } : {}),
		...(data.warnings ? { warnings: data.warnings } : {}),
		...(data.searchTime !== undefined ? { searchTime: data.searchTime } : {}),
		...(data.costDollars ? { costDollars: data.costDollars } : {}),
	};
}

/**
 * 使用 Exa Contents 读取已知 URL 的页面内容。
 *
 * 与 `searchExa()` 的区别：
 * - 输入是已知 URL，不是 query。
 * - 请求参数是顶层字段，没有 `contents` 包装。
 * - 单个 URL 失败不会让整个调用失败，错误放在 `statuses` 里。
 *
 * 默认请求 `highlights: true`，只传 `urls` 也能拿到正文片段。只想要全文时
 * 传 `highlights: false, text: true`，避免同时请求多种内容视图。
 *
 * ## 参数
 *
 * - `urls`（必填）：1–100 个 `http`/`https` URL，每个最多 2048 字符。
 * - `highlights` / `highlightsQuery` / `highlightsMaxCharacters`：控制相关片段。
 * - `text` / `textMaxCharacters`：请求整页正文；正文可能很长，建议设置上限。
 * - `summary` / `summaryQuery` / `summarySchema`：为每条结果生成摘要。
 * - `maxAgeHours`：缓存内容最大年龄，-1 只用缓存，0 实时读取，最大 720。
 * - `livecrawlTimeout`：实时抓取超时，1–90000 毫秒。
 * - `signal`：取消请求。
 *
 * ## 返回
 *
 * - `results`：成功读取的页面，包含 `url`、`title`、`snippet`、`text`、`summary`、
 *   `publishedAt` 等字段。
 * - `statuses`：每个入参 URL 通常对应一条状态；失败页面只出现在这里。
 *   如果 API 省略该数组，则返回 `[]`，应按 `id` 对齐。
 * - `requestId`、`searchTime`、`costDollars`：排查和成本信息。
 *
 * ## 错误处理
 *
 * - 整个调用失败时抛 {@link ExaError}：参数错误、任意非 2xx（400/401/402/403/429/5xx）、
 *   网络失败或响应格式错误。
 * - 单个 URL 的失败（404、抓取超时等）不抛错，检查 `statuses[i].error`。
 *
 * 同时请求 `highlights`、`text`、`summary` 会分别计费，建议只请求一种视图。
 *
 * @param options 读取参数，见 {@link ExaContentsOptions}。
 * @returns 每页的内容与状态，见 {@link ExaContentsResponse}。
 * @throws {ExaError} 参数非法、缺少 key、网络失败、HTTP 非 2xx 或响应格式错误时抛出。
 * @throws {DOMException} 当传入的 `signal` 被中止或超时时，保留原始 `AbortError` / `TimeoutError`。
 *
 * @example 读取正文
 * ```ts
 * const { results, statuses } = await fetchExaContents({
 *   urls: ["https://example.com/article"],
 *   highlights: false,
 *   text: true,
 *   textMaxCharacters: 20000,
 * });
 *
 * for (const status of statuses) {
 *   if (status.status === "error") {
 *     console.error(status.id, status.error?.tag);
 *   }
 * }
 *
 * for (const page of results) {
 *   console.log(page.title, page.text);
 * }
 * ```
 */
export async function fetchExaContents(options: ExaContentsOptions): Promise<ExaContentsResponse> {
	if (!isRecord(options)) {
		throw new ExaError("options must be an object", {
			tag: "INVALID_ARGUMENT",
			param: "options",
			retryable: false,
		});
	}

	const {
		urls,
		highlights,
		highlightsQuery,
		highlightsMaxCharacters,
		text,
		textMaxCharacters,
		summary,
		summaryQuery,
		summarySchema,
		maxAgeHours,
		livecrawlTimeout,
		signal,
	} = options;

	const normalizedUrls = normalizeContentsUrls(urls);

	if (highlights !== undefined && typeof highlights !== "boolean") {
		throw new ExaError("highlights must be a boolean", {
			tag: "INVALID_ARGUMENT",
			param: "highlights",
			retryable: false,
		});
	}
	if (highlightsQuery !== undefined && (typeof highlightsQuery !== "string" || !highlightsQuery.trim())) {
		throw new ExaError("highlightsQuery must be a non-empty string", {
			tag: "INVALID_ARGUMENT",
			param: "highlightsQuery",
			retryable: false,
		});
	}
	if (
		highlightsMaxCharacters !== undefined &&
		(!Number.isInteger(highlightsMaxCharacters) ||
			highlightsMaxCharacters < 1 ||
			highlightsMaxCharacters > MAX_CONTENT_CHARS)
	) {
		throw new ExaError(
			`highlightsMaxCharacters must be an integer between 1 and ${MAX_CONTENT_CHARS}`,
			{
				tag: "INVALID_ARGUMENT",
				param: "highlightsMaxCharacters",
				retryable: false,
			},
		);
	}
	if (highlights === false && (highlightsQuery !== undefined || highlightsMaxCharacters !== undefined)) {
		throw new ExaError("highlights cannot be false when highlightsQuery or highlightsMaxCharacters is set", {
			tag: "INVALID_ARGUMENT",
			param: "highlights",
			retryable: false,
		});
	}

	if (text !== undefined && typeof text !== "boolean") {
		throw new ExaError("text must be a boolean", {
			tag: "INVALID_ARGUMENT",
			param: "text",
			retryable: false,
		});
	}
	if (
		textMaxCharacters !== undefined &&
		(!Number.isInteger(textMaxCharacters) ||
			textMaxCharacters < 1 ||
			textMaxCharacters > MAX_CONTENTS_TEXT_CHARS)
	) {
		throw new ExaError(`textMaxCharacters must be an integer between 1 and ${MAX_CONTENTS_TEXT_CHARS}`, {
			tag: "INVALID_ARGUMENT",
			param: "textMaxCharacters",
			retryable: false,
		});
	}
	if (text === false && textMaxCharacters !== undefined) {
		throw new ExaError("text cannot be false when textMaxCharacters is set", {
			tag: "INVALID_ARGUMENT",
			param: "text",
			retryable: false,
		});
	}

	if (summary !== undefined && typeof summary !== "boolean") {
		throw new ExaError("summary must be a boolean", {
			tag: "INVALID_ARGUMENT",
			param: "summary",
			retryable: false,
		});
	}
	if (summaryQuery !== undefined && (typeof summaryQuery !== "string" || !summaryQuery.trim())) {
		throw new ExaError("summaryQuery must be a non-empty string", {
			tag: "INVALID_ARGUMENT",
			param: "summaryQuery",
			retryable: false,
		});
	}
	if (summarySchema !== undefined && !isRecord(summarySchema)) {
		throw new ExaError("summarySchema must be a JSON object", {
			tag: "INVALID_ARGUMENT",
			param: "summarySchema",
			retryable: false,
		});
	}
	if (summary === false && (summaryQuery !== undefined || summarySchema !== undefined)) {
		throw new ExaError("summary cannot be false when summaryQuery or summarySchema is set", {
			tag: "INVALID_ARGUMENT",
			param: "summary",
			retryable: false,
		});
	}

	if (
		maxAgeHours !== undefined &&
		(!Number.isInteger(maxAgeHours) ||
			maxAgeHours < MIN_MAX_AGE_HOURS ||
			maxAgeHours > MAX_MAX_AGE_HOURS)
	) {
		throw new ExaError(
			`maxAgeHours must be an integer between ${MIN_MAX_AGE_HOURS} and ${MAX_MAX_AGE_HOURS}`,
			{
				tag: "INVALID_ARGUMENT",
				param: "maxAgeHours",
				retryable: false,
			},
		);
	}
	if (
		livecrawlTimeout !== undefined &&
		(!Number.isInteger(livecrawlTimeout) ||
			livecrawlTimeout < 1 ||
			livecrawlTimeout > MAX_LIVECRAWL_TIMEOUT_MS)
	) {
		throw new ExaError(
			`livecrawlTimeout must be an integer between 1 and ${MAX_LIVECRAWL_TIMEOUT_MS} milliseconds`,
			{
				tag: "INVALID_ARGUMENT",
				param: "livecrawlTimeout",
				retryable: false,
			},
		);
	}
	if (maxAgeHours === -1 && livecrawlTimeout !== undefined) {
		throw new ExaError("livecrawlTimeout cannot be used when maxAgeHours is -1", {
			tag: "INVALID_ARGUMENT",
			param: "livecrawlTimeout",
			retryable: false,
		});
	}

	const normalizedHighlightsQuery = highlightsQuery?.trim();
	const highlightsOption =
		highlights === false
			? false
			: normalizedHighlightsQuery || highlightsMaxCharacters !== undefined
				? {
						...(normalizedHighlightsQuery ? { query: normalizedHighlightsQuery } : {}),
						...(highlightsMaxCharacters !== undefined ? { maxCharacters: highlightsMaxCharacters } : {}),
					}
				: true;

	const textOption =
		textMaxCharacters !== undefined
			? { maxCharacters: textMaxCharacters }
			: text === true
				? true
				: undefined;

	const normalizedSummaryQuery = summaryQuery?.trim();
	const summaryRequested =
		summary === true || normalizedSummaryQuery !== undefined || summarySchema !== undefined;
	const summaryOption = summaryRequested
		? {
				...(normalizedSummaryQuery ? { query: normalizedSummaryQuery } : {}),
				...(summarySchema !== undefined ? { schema: summarySchema } : {}),
			}
		: undefined;

	const payload = {
		urls: normalizedUrls,
		...(highlightsOption !== undefined ? { highlights: highlightsOption } : {}),
		...(textOption !== undefined ? { text: textOption } : {}),
		...(summaryOption !== undefined ? { summary: summaryOption } : {}),
		...(maxAgeHours !== undefined ? { maxAgeHours } : {}),
		...(livecrawlTimeout !== undefined ? { livecrawlTimeout } : {}),
	};

	const apiKey = getExaApiKey();
	const { body, response } = await postExa("/contents", payload, signal, apiKey);

	if (!response.ok) {
		throw toExaError(response.status, body, response.headers, apiKey);
	}

	return parseContentsResponseBody(body, response);
}
