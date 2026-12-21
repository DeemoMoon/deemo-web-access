/**
 * 每 provider 的并发限制（信号量）。
 *
 * 为什么需要：Pi 允许并行调用工具；多个子任务同时搜索/抓取时，四家引擎会在同一瞬间
 * 被打满 QPS，触发 429 —— 那是"我们自己制造的限流"，健康度却会记到引擎头上。
 *
 * 设计约束：
 *   1. **按 provider 计数**：不同引擎互不阻塞；
 *   2. **等待槽位可取消**：deadline/用户取消时必须立刻离开队列，不能占着槽位泄漏；
 *   3. **槽位转移而不是释放再获取**：避免"刚 release 就被另一个等待者抢走"的排序抖动。
 *
 * 队列等待超时用 {@link ProviderQueueAbortError} 标记：调用方据此区分"引擎没响应"
 * 与"本地背压导致没轮到"——后者不该记引擎健康度。
 */

export class ProviderQueueAbortError extends DOMException {
	constructor() {
		super("aborted while waiting for a provider slot", "AbortError");
	}
}

interface Waiter {
	resolve: () => void;
	reject: (error: unknown) => void;
	settled: boolean;
	signal?: AbortSignal;
	onAbort?: () => void;
}

export class ProviderLimiter {
	private readonly active = new Map<string, number>();
	private readonly queues = new Map<string, Waiter[]>();

	private readonly maxPerProvider: number;

	constructor(maxPerProvider: number = 4) {
		if (!Number.isInteger(maxPerProvider) || maxPerProvider < 1) {
			throw new Error("maxPerProvider must be a positive integer");
		}
		this.maxPerProvider = maxPerProvider;
	}

	/** 在 `id` 的并发额度内执行 `fn`；等待期间 signal 中止则抛 {@link ProviderQueueAbortError}。 */
	async run<T>(id: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
		await this.acquire(id, signal);
		try {
			return await fn();
		} finally {
			this.release(id);
		}
	}

	private acquire(id: string, signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) return Promise.reject(new ProviderQueueAbortError());

		const active = this.active.get(id) ?? 0;
		if (active < this.maxPerProvider) {
			this.active.set(id, active + 1);
			return Promise.resolve();
		}

		return new Promise<void>((resolve, reject) => {
			const waiter: Waiter = { resolve, reject, settled: false, signal };
			if (signal) {
				waiter.onAbort = () => {
					if (waiter.settled) return;
					waiter.settled = true;
					this.removeWaiter(id, waiter);
					reject(new ProviderQueueAbortError());
				};
				signal.addEventListener("abort", waiter.onAbort, { once: true });
			}
			let queue = this.queues.get(id);
			if (!queue) {
				queue = [];
				this.queues.set(id, queue);
			}
			queue.push(waiter);
		});
	}

	private release(id: string): void {
		const queue = this.queues.get(id);
		while (queue && queue.length > 0) {
			const next = queue.shift() as Waiter;
			if (queue.length === 0) this.queues.delete(id);
			if (next.settled) continue; // 等待期间已取消：它的槽位从未占用，继续找下一个
			next.settled = true;
			if (next.onAbort && next.signal) next.signal.removeEventListener("abort", next.onAbort);
			// 槽位直接转移：active 保持在 max，不需要先减再加。
			next.resolve();
			return;
		}

		const active = (this.active.get(id) ?? 1) - 1;
		if (active <= 0) this.active.delete(id);
		else this.active.set(id, active);
	}

	private removeWaiter(id: string, waiter: Waiter): void {
		const queue = this.queues.get(id);
		if (!queue) return;
		const index = queue.indexOf(waiter);
		if (index >= 0) queue.splice(index, 1);
		if (queue.length === 0) this.queues.delete(id);
	}

	/** 仅供测试/诊断：某 provider 当前占用的槽位数。 */
	activeFor(id: string): number {
		return this.active.get(id) ?? 0;
	}
}

/** 进程内默认限制：单家最多 4 个并发请求。 */
export const defaultProviderLimiter = new ProviderLimiter(4);