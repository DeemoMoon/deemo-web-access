/** 搜索内部的进度收集与只读观察；每次通知都复制，观察者不能影响执行。 */
import { MANIFESTS } from "../contract/capabilities/index.ts";
import type { ProviderId } from "../contract/capabilities/types.ts";
import type { SearchEngineV1 } from "../contract/search-display.ts";
import type { Lane } from "./types.ts";

export type SearchObserver = (engines: SearchEngineV1[]) => void;

export class SearchProgress {
	private readonly rows = new Map<string, { value: SearchEngineV1; startedAt?: number }>();
	private readonly observers = new Set<SearchObserver>();

	snapshot(): SearchEngineV1[] {
		return [...this.rows.values()].map(({ value, startedAt }) => ({
			...value,
			...(value.status === "running" && startedAt !== undefined
				? { elapsedMs: Math.max(0, performance.now() - startedAt) }
				: {}),
		}));
	}

	subscribe(observer?: SearchObserver): () => void {
		if (!observer) return () => {};
		this.observers.add(observer);
		this.notify(observer);
		return () => { this.observers.delete(observer); };
	}

	private notify(observer: SearchObserver): void {
		try {
			// void 回调也可能由 async 函数实现；同步/异步失败都不干扰搜索。
			Promise.resolve(observer(this.snapshot())).catch(() => {});
		} catch {
			// 展示不可影响搜索结果或引擎健康度。
		}
	}

	private publish(): void {
		for (const observer of this.observers) this.notify(observer);
	}

	plan(ids: readonly ProviderId[], skipped: readonly Lane[]): void {
		for (const id of ids) {
			this.rows.set(id, { value: { id, label: MANIFESTS[id].label ?? id, status: "pending" } });
		}
		for (const lane of skipped) {
			this.rows.set(lane.id, { value: {
				id: lane.id,
				label: MANIFESTS[lane.id].label ?? lane.id,
				status: "skipped",
				reason: lane.outcome.kind === "benched" ? lane.outcome.reason : "not available for this request",
			} });
		}
		this.publish();
	}

	start(id: ProviderId): void {
		const row = this.rows.get(id);
		if (!row) return;
		row.startedAt = performance.now();
		row.value = { ...row.value, status: "running", elapsedMs: 0 };
		this.publish();
	}

	end(lane: Lane, cancelled: boolean): void {
		const row = this.rows.get(lane.id);
		if (!row) return;
		const outcome = lane.outcome;
		const elapsed = row.startedAt === undefined ? {} : { elapsedMs: Math.max(0, performance.now() - row.startedAt) };
		const terminal = outcome.kind === "answered" || outcome.kind === "empty"
			? { status: "completed" as const, resultCount: outcome.kind === "answered" ? outcome.hits.length : 0 }
			: cancelled && outcome.kind === "timed-out"
				? { status: "cancelled" as const, reason: "Cancelled." }
				: { status: "failed" as const, reason: outcome.kind === "failed" || outcome.kind === "benched"
					? outcome.reason : outcome.queued ? "not started before deadline (provider concurrency limit)" : "timed out" };
		row.value = { ...row.value, ...elapsed, ...terminal };
		this.publish();
	}

	/** 未预期异常发生时也不把已计划工作永远留在运行态。 */
	finish(status: "failed" | "cancelled", reason: string): void {
		for (const row of this.rows.values()) {
			if (row.value.status !== "running" && row.value.status !== "pending") continue;
			row.value = {
				...row.value, status, reason,
				...(row.startedAt === undefined ? {} : { elapsedMs: Math.max(0, performance.now() - row.startedAt) }),
			};
		}
		this.publish();
	}
}
