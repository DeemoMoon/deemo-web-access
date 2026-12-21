/** 抓取内部的逐 URL 进度收集与只读观察；每次通知都复制，观察者不能影响执行。 */
import type { FetchPageV1 } from "../contract/fetch-display.ts";

export type FetchObserver = (pages: FetchPageV1[]) => void;

export class FetchProgress {
	private readonly rows = new Map<string, FetchPageV1>();
	private readonly observers = new Set<FetchObserver>();

	constructor(urls: readonly string[]) {
		for (const url of urls) {
			this.rows.set(url, { url, status: "pending", attempts: [] });
		}
	}

	snapshot(): FetchPageV1[] {
		return [...this.rows.values()].map((row) => ({ ...row, attempts: [] }));
	}

	subscribe(observer?: FetchObserver): () => void {
		if (!observer) return () => {};
		this.observers.add(observer);
		this.notify(observer);
		return () => { this.observers.delete(observer); };
	}

	private notify(observer: FetchObserver): void {
		try {
			// void 回调也可能由 async 函数实现；同步/异步失败都不干扰抓取。
			Promise.resolve(observer(this.snapshot())).catch(() => {});
		} catch {
			// 展示不可影响抓取结果、健康度或缓存。
		}
	}

	private publish(): void {
		for (const observer of this.observers) this.notify(observer);
	}

	cacheHit(urls: readonly string[]): void {
		for (const url of urls) {
			if (!this.rows.has(url)) continue;
			this.rows.set(url, { url, status: "completed", cached: true, attempts: [] });
		}
		this.publish();
	}

	start(urls: readonly string[], engine: string): void {
		for (const url of urls) {
			if (!this.rows.has(url)) continue;
			this.rows.set(url, { url, status: "running", activeEngine: engine, attempts: [] });
		}
		this.publish();
	}

	/** 一批适配器返回后一次性更新成功/最终失败/等待下一级，避免暴露中间运行态。 */
	settle(
		completed: readonly string[],
		failed: ReadonlyArray<{ url: string; reason: string }>,
		waiting: readonly string[],
		engine?: string,
	): void {
		for (const url of completed) {
			const row = this.rows.get(url);
			if (!row) continue;
			this.rows.set(url, {
				url,
				status: "completed",
				...(engine ? { engine } : {}),
				...(row.cached ? { cached: true } : {}),
				attempts: [],
			});
		}
		for (const failure of failed) {
			const row = this.rows.get(failure.url);
			if (!row || row.status === "completed") continue;
			this.rows.set(failure.url, { url: failure.url, status: "failed", reason: failure.reason, attempts: [] });
		}
		for (const url of waiting) {
			const row = this.rows.get(url);
			if (!row || (row.status !== "pending" && row.status !== "running")) continue;
			this.rows.set(url, { url, status: "pending", attempts: [] });
		}
		this.publish();
	}

	fail(urls: readonly string[], reason: string): void {
		for (const url of urls) {
			const row = this.rows.get(url);
			if (!row || row.status === "completed") continue;
			this.rows.set(url, { url, status: "failed", reason, attempts: [] });
		}
		this.publish();
	}

	/** 未预期异常或用户取消时收尾；已完成/已失败的行保持不变。 */
	finish(status: "failed" | "cancelled", reason: string): void {
		for (const [url, row] of this.rows) {
			if (row.status !== "running" && row.status !== "pending") continue;
			this.rows.set(url, { url, status, reason, attempts: [] });
		}
		this.publish();
	}
}
