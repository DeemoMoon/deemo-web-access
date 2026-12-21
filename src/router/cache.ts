/**
 * 进程内搜索缓存。
 *
 * 为什么需要：agent 在同一轮或相邻轮会重复同一个 query（换措辞失败后重试、
 * 多个子任务问同一件事）。没有缓存时每次都要付上游延迟与配额。
 *
 * 三条设计约束：
 *
 * 1. **缓存键必须包含解析后的时间窗**。`published_after: "7d"` 是相对的，如果按
 *    原始字符串做键，第二天会命中前一天的陈旧结果。这里把它解析成**天**粒度参与
 *    键运算 —— 天粒度既避免"每分钟换键导致缓存全失效"，又保证跨天必然失效。
 * 2. **TTL 受新鲜度意图收缩**：带时间窗的请求本来就是在问"最近的东西"，
 *    缓存 5 分钟就可能给错答案；默认 5 分钟，带时间窗时降到 60 秒。
 * 3. **只缓存有结果且没有 partialFailures 的调用**。空结果与失败不缓存：它们更可能是瞬时的（限流、上游抖动），
 *    缓存下来会把一次偶发失败放大成 TTL 内的持续失败。
 *
 * 记忆体（不落盘）：单人、单会话，Pi 重启即失效是可接受的语义。
 */

import { resolveDateBound } from "../contract/timeWindow.ts";
import type { CanonicalQuery } from "../contract/canonical.ts";
import type { SearchOutcome } from "./types.ts";

const DEFAULT_TTL_MS = 5 * 60_000;
const FRESH_TTL_MS = 60_000;
const MAX_ENTRIES = 100;

interface Entry {
	outcome: SearchOutcome;
	expiresAt: number;
}

export class SearchCache {
	private readonly entries = new Map<string, Entry>();
	/** 相同 key 的在飞请求：并行 agent 问同一件事时只打一次上游（不是"已完成的缓存"）。 */
	private readonly inFlight = new Map<string, Promise<SearchOutcome>>();

	/** 时钟注入：TTL 逻辑必须可测。 */
	private readonly now: () => number;

	constructor(now: () => number = () => Date.now()) {
		this.now = now;
	}

	get(key: string): SearchOutcome | undefined {
		const entry = this.entries.get(key);
		if (!entry) return undefined;
		if (entry.expiresAt <= this.now()) {
			this.entries.delete(key);
			return undefined;
		}
		// LRU：命中即刷新位置（Map 的插入顺序 = 淘汰顺序），
		// 否则热 key 会被一堆只查一次的冷 key 挤掉。
		this.entries.delete(key);
		this.entries.set(key, entry);
		return entry.outcome;
	}

	/** `ttlMs` 由调用方按 `cacheTtlMs(canonical)` 给出（新鲜度意图决定）。 */
	set(key: string, outcome: SearchOutcome, ttlMs: number = DEFAULT_TTL_MS): void {
		// 只缓存"完全成功"的调用：
		//   - 空结果不缓存（更可能是瞬时的）；
		//   - **有结果但存在失败/超时的引擎也不缓存** —— 否则一次 429 会被放大成
		//     TTL 内的持续失败，那家引擎整段时间都得不到重试，健康度也永远不会
		//     被 recordSuccess 清零（这一条是审计时发现与文件头声明相反的实现）。
		if (outcome.hits.length === 0 || outcome.partialFailures.length > 0) return;

		if (this.entries.size >= MAX_ENTRIES) {
			const oldest = this.entries.keys().next();
			if (!oldest.done) this.entries.delete(oldest.value);
		}

		this.entries.set(key, { outcome: freezeOutcome(outcome), expiresAt: this.now() + ttlMs });
	}

	/**
	 * 在飞合并：同一个 key 只执行一次 loader，其它并发调用共享同一个 Promise。
	 *
	 * 为什么必须放在这里而不是 tool 层：Pi 明确允许并行调用工具，两个子任务同时问
	 * 同一个 query 是真实场景；只缓存"已完成结果"意味着两次都 cache miss，付双倍钱。
	 *
	 * 已知限制：共享工作跑在**首个调用者**的 signal/deadline 下；它被取消时所有
	 * 等待者一起收到 AbortError。当前没有 per-caller 取消。
	 */
	async share(key: string, loader: () => Promise<SearchOutcome>): Promise<SearchOutcome> {
		const pending = this.inFlight.get(key);
		if (pending) return pending;
		const promise = loader();
		this.inFlight.set(key, promise);
		try {
			return await promise;
		} finally {
			this.inFlight.delete(key);
		}
	}

	clear(): void {
		this.entries.clear();
		this.inFlight.clear();
	}
}

/**
 * 缓存键：查询语义 + 候选池 + 时间窗（天粒度）。
 *
 * 键必须覆盖**所有影响结果集的输入**：
 *   - `pool`：哪些引擎配了 key；
 *   - `gated`：哪些引擎此刻被健康度闸门挡住（熔断/限流冷却）。这一项曾经缺失，
 *     导致"熔断期间算出的降级结果"按完整 TTL 被继续命中（审计实测）；
 *   - `lang`：`lang:zh` 与 `lang:en` 曾撞同一个键。
 */
export function cacheKey(
	canonical: CanonicalQuery,
	pool: readonly string[],
	now: Date = new Date(),
	/** 当前被健康度闸门挡住的引擎：它们参与不了，结果集不同，不能复用 */
	gated: readonly string[] = [],
): string {
	const window = [canonical.publishedAfter, canonical.publishedBefore]
		.map((value) => (value ? (resolveDateBound(value, now)?.date ?? value) : ""))
		.join("..");

	return JSON.stringify({
		q: canonical.query,
		limit: canonical.limit,
		include: canonical.includeDomains.map((d) => `${d.host}${d.path ?? ""}`).sort(),
		exclude: canonical.excludeDomains.map((d) => `${d.host}${d.path ?? ""}`).sort(),
		window,
		lang: [...canonical.lang].sort(),
		pool: [...pool].sort(),
		gated: [...gated].sort(),
	});
}

/** 带时间窗的请求用短 TTL（见文件头第 2 条）。 */
export function cacheTtlMs(canonical: CanonicalQuery): number {
	return canonical.publishedAfter || canonical.publishedBefore ? FRESH_TTL_MS : DEFAULT_TTL_MS;
}


/**
 * 冻结一份浅副本后入库。
 *
 * 为什么需要：`SearchOutcome` 是跨层契约里**唯一会被多处共享的可变结构** ——
 * 缓存命中时返回的是同一个 hits 数组。`present` 目前只读（`slice` 不改原数组），
 * 但 `details` 会进 session 文件 / `--mode json` / TUI 三条外部路径，
 * 任何下游一次 `details.hits.sort()` 或 `degraded.push()` 都会污染 TTL 内所有命中。
 *
 * 只做一层拷贝（hits / hit.engines / 三个字符串数组），成本与结果条数同阶，
 * 比 `structuredClone` 便宜得多。
 */
function freezeOutcome(outcome: SearchOutcome): SearchOutcome {
	const hits = outcome.hits.map((hit) =>
		Object.freeze({ ...hit, engines: Object.freeze([...hit.engines]) as string[] }),
	);
	return Object.freeze({
		...outcome,
		hits: Object.freeze(hits) as SearchOutcome["hits"],
		degraded: Object.freeze([...outcome.degraded]) as string[],
		partialFailures: Object.freeze(outcome.partialFailures.map((f) => Object.freeze({ ...f }))) as SearchOutcome["partialFailures"],
		enginesUsed: Object.freeze([...outcome.enginesUsed]) as string[],
	});
}

/** 进程内单例。 */
export const searchCache = new SearchCache();
