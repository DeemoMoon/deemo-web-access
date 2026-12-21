/** 抓取工具的公开展示数据 v1；仅数据，不依赖 Pi 或内部路由类型。 */
export type FetchStatusV1 = "running" | "completed" | "failed" | "cancelled";
export type FetchPageStatusV1 = "pending" | "running" | "completed" | "failed" | "cancelled";

export interface FetchAttemptV1 {
	engine: string;
	result: string;
	reason?: string;
}

export interface FetchPageV1 {
	url: string;
	status: FetchPageStatusV1;
	/** 正在处理该页所在批次的引擎；仅 running 时提供。 */
	activeEngine?: string;
	finalUrl?: string;
	title?: string;
	content?: string;
	truncated?: boolean;
	totalChars?: number;
	cappedByProvider?: boolean;
	engine?: string;
	cached?: boolean;
	omitted?: true;
	cachedChars?: number;
	reason?: string;
	attempts: FetchAttemptV1[];
}

export interface FetchDetailsV1 {
	version: 1;
	maxChars: number;
	status: FetchStatusV1;
	pages: FetchPageV1[];
	degraded: string[];
	elapsedMs: number;
	omitted: number;
	invalid?: { reason: string; fix: string };
}
