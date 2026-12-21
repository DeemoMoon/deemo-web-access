/**
 * 会话计数：每个引擎在**本次会话**真正发起的 search / fetch 次数（纯内存）。
 *
 * 只统计真正调用引擎的请求；被健康度闸门挡住、编译跳过、缓存命中都不算。
 * 进程 / 会话结束即清零（不做持久化）。
 */

export interface SessionStat {
	search: number;
	fetch: number;
}

const state = new Map<string, SessionStat>();

function slot(id: string): SessionStat {
	let s = state.get(id);
	if (!s) {
		s = { search: 0, fetch: 0 };
		state.set(id, s);
	}
	return s;
}

export function recordSearch(id: string): void {
	slot(id).search += 1;
}

export function recordFetch(id: string, count = 1): void {
	slot(id).fetch += count;
}

export function readSessionStat(id: string): SessionStat {
	const s = state.get(id);
	return s ? { search: s.search, fetch: s.fetch } : { search: 0, fetch: 0 };
}

/** 仅供测试 / 会话重置。 */
export function resetSessionStats(): void {
	state.clear();
}
