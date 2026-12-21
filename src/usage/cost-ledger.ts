/**
 * 成本账本（**纯内存**，不碰 fs）：按 provider + UTC 自然月累计「估算花费（USD）」。
 *
 * 用途：有些引擎（如 Exa）没有可用的余额 API，但每次响应带 `costDollars`。
 * 适配器只上报 `costUsd` 这个事实，由这里累计；落盘/读取由 `cost-persist.ts` 负责。
 * 不依赖 fs/pi，可单测；`now` 可注入以测跨月重置。
 */

export interface CostRecord {
	/** `YYYY-MM`（UTC）。 */
	month: string;
	/** 该月累计花费（USD）。 */
	usd: number;
}

export type CostMap = Record<string, CostRecord>;

const state = new Map<string, CostRecord>();

export function monthKey(ms: number): string {
	const d = new Date(ms);
	return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** 记一笔花费；跨月自动从 0 起算。非正数忽略。 */
export function recordCost(provider: string, usd: number, nowMs: number = Date.now()): void {
	if (!(usd > 0)) return;
	const month = monthKey(nowMs);
	const current = state.get(provider);
	if (!current || current.month !== month) {
		state.set(provider, { month, usd });
		return;
	}
	current.usd += usd;
}

/** 本月（UTC）累计花费；跨月旧值视为 0。 */
export function spentThisMonth(provider: string, nowMs: number = Date.now()): number {
	const current = state.get(provider);
	return current && current.month === monthKey(nowMs) ? current.usd : 0;
}

export function toCostMap(): CostMap {
	return Object.fromEntries(state);
}

/** 从持久化快照恢复账本（启动时调用）。 */
export function hydrate(map: CostMap | undefined): void {
	state.clear();
	if (!map) return;
	for (const [provider, record] of Object.entries(map)) {
		if (record && typeof record.month === "string" && typeof record.usd === "number") {
			state.set(provider, { month: record.month, usd: record.usd });
		}
	}
}

/** 仅供测试。 */
export function resetCostLedger(): void {
	state.clear();
}
