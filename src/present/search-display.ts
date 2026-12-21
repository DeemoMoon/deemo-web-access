/** 默认搜索工具块消费公开数据；不做 IO 或 ANSI 样式，第三方无需依赖此实现。 */
import type { EngineStatusV1, SearchDetailsV1, SearchStatusV1 } from "../contract/search-display.ts";
import { stripControlChars } from "../contract/normalize.ts";

const ENGINE_LABEL: Record<EngineStatusV1, string> = {
	pending: "等待中", running: "运行中", completed: "完成", failed: "失败", skipped: "已跳过", cancelled: "已取消",
};
const SEARCH_LABEL: Record<SearchStatusV1, string> = {
	running: "搜索中…", completed: "搜索完成", failed: "搜索失败", cancelled: "已取消",
};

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

/** 历史/外部数据必须先校验，不能仅靠类型断言驱动渲染。 */
export function isSearchDetailsV1(value: unknown): value is SearchDetailsV1 {
	if (!record(value) || value.version !== 1 || typeof value.query !== "string" || !nonnegative(value.limit)
		|| typeof value.status !== "string" || !Object.hasOwn(SEARCH_LABEL, value.status)
		|| !Number.isInteger(value.resultCount) || !nonnegative(value.resultCount) || !nonnegative(value.elapsedMs)
		|| !Number.isInteger(value.omitted) || !nonnegative(value.omitted)
		|| !strings(value.degraded) || !strings(value.enginesUsed) || !optionalString(value.error)
		|| (value.cached !== undefined && typeof value.cached !== "boolean")) return false;
	if (!Array.isArray(value.engines) || !value.engines.every((engine) => record(engine)
		&& typeof engine.id === "string" && typeof engine.label === "string"
		&& typeof engine.status === "string" && Object.hasOwn(ENGINE_LABEL, engine.status)
		&& (engine.resultCount === undefined || (nonnegative(engine.resultCount) && Number.isInteger(engine.resultCount)))
		&& (engine.elapsedMs === undefined || nonnegative(engine.elapsedMs)) && optionalString(engine.reason))) return false;
	if (!Array.isArray(value.hits) || value.resultCount !== value.hits.length || !value.hits.every((hit) => record(hit)
		&& typeof hit.title === "string" && typeof hit.url === "string" && optionalString(hit.snippet)
		&& optionalString(hit.publishedAt) && strings(hit.engines)
		&& (hit.publishedAtSource === undefined || hit.publishedAtSource === "structured" || hit.publishedAtSource === "estimated"))) return false;
	return Array.isArray(value.partialFailures) && value.partialFailures.every((failure) => record(failure)
		&& typeof failure.engine === "string" && typeof failure.reason === "string"
		&& (failure.kind === undefined || (typeof failure.kind === "string" && ["hard", "rate-limit", "soft", "internal"].includes(failure.kind))));
}

export function searchDisplayText(details: SearchDetailsV1, expanded: boolean): string {
	const lines = [`${SEARCH_LABEL[details.status]} · ${details.resultCount} 条结果 · ${Math.round(details.elapsedMs)}ms${details.cached ? " · 缓存" : ""}`];
	for (const engine of details.engines) {
		lines.push(`${engine.label} · ${ENGINE_LABEL[engine.status]}${engine.resultCount === undefined ? "" : ` · ${engine.resultCount} 条`}${engine.elapsedMs === undefined ? "" : ` · ${Math.round(engine.elapsedMs)}ms`}${engine.reason ? ` · ${engine.reason}` : ""}`);
	}
	if (details.error) lines.push(details.error);
	const hits = expanded ? details.hits : details.hits.slice(0, 3);
	for (const hit of hits) {
		lines.push(hit.title, `  ${hit.url}`);
	}
	if (hits.length < details.hits.length) lines.push(`… 还有 ${details.hits.length - hits.length} 条`);
	if (details.degraded.length) lines.push(`降级：${details.degraded.join("；")}`);
	if (details.partialFailures.length) lines.push(`部分失败：${details.partialFailures.map((failure) => `${failure.engine}: ${failure.reason}`).join("；")}`);
	if (details.omitted > 0) lines.push(`已省略 ${details.omitted} 条（输出上限）`);
	return lines.map(stripControlChars).join("\n");
}
