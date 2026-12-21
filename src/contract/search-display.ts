/** 搜索工具的公开展示数据 v1；仅数据，不依赖 Pi 或内部路由类型。 */
export type SearchStatusV1 = "running" | "completed" | "failed" | "cancelled";
export type EngineStatusV1 = "pending" | "running" | "completed" | "failed" | "skipped" | "cancelled";

export interface SearchEngineV1 {
	id: string;
	label: string;
	status: EngineStatusV1;
	resultCount?: number;
	elapsedMs?: number;
	reason?: string;
}

export interface SearchHitV1 {
	title: string;
	url: string;
	snippet?: string;
	publishedAt?: string;
	publishedAtSource?: "structured" | "estimated";
	engines: string[];
}

export interface SearchDetailsV1 {
	version: 1;
	query: string;
	limit: number;
	status: SearchStatusV1;
	engines: SearchEngineV1[];
	/** 实际交付条数，恒等于 hits.length。运行中为 0。 */
	resultCount: number;
	elapsedMs: number;
	cached?: boolean;
	hits: SearchHitV1[];
	omitted: number;
	degraded: string[];
	partialFailures: Array<{
		engine: string;
		reason: string;
		kind?: "hard" | "rate-limit" | "soft" | "internal";
	}>;
	enginesUsed: string[];
	error?: string;
}
