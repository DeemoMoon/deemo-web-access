/**
 * 分块抓取的共享骨架（exa / keenable / tavily 三个适配器共用）。
 *
 * 为什么抽：三个适配器的循环骨架与 catch 块逐字相同 —— 只有三处不同：
 *   1. 批量上限（各自的 `*_FETCH_MAX_BATCH`）；
 *   2. 错误怎么归类（各自的 `classifyXxxError`）；
 *   3. 跨块的结果怎么累积（exa 按 URL 去重失败并收集批次 notes，另两家是数组）。
 * 差异全部用参数表达，**不引入 provider 分支**（与 `engines/primitives.ts` 同一原则）。
 *
 * **DeepSeek 故意不用它**：它是逐 URL 调用、遇错继续（只有限流才提前返回并带
 * engineFailure），与"整块失败即收尾"的语义不同；套进来只会把它的分支藏进回调。
 *
 * 关键不变量（保持与迁移前一致）：
 *   - `AbortError` 必须原样抛出：路由层靠它区分"用户取消"与"抓取失败"；
 *   - 上游抛错时必须**整包返回且带 `engineFailure`**：否则路由层无法记账健康度，
 *     429/5xx 的引擎永远不会被熔断（审计实测的死分支）。
 */

import type { FailureKind } from "../contract/types.ts";
import { failAll } from "./types.ts";
import type { FetchAdapterOutcome, FetchedFailure, FetchedRaw } from "./types.ts";

/** 跨块累积的结果容器（各家只在"失败去重 / 有没有 notes"上不同）。 */
export interface ChunkAccumulator {
	/** 成功页（各家都直接往里 push）。 */
	pages: FetchedRaw[];
	addFailure(failure: FetchedFailure): void;
	addNote(note: string): void;
	/** 该 URL 是否已被判为失败（exa 用它避免"既报没正文又报 statuses 错误"）。 */
	hasFailure(url: string): boolean;
	/** 该 URL 是否已有结论（成功页或失败），供"上游压根没回这个 URL"的兜底判断。 */
	covered(url: string): boolean;
	/** 汇总成"还没有引擎级失败"的 outcome。 */
	snapshot(): FetchAdapterOutcome;
}

/** 失败按数组累积（keenable / tavily）。 */
export function listAccumulator(): ChunkAccumulator {
	const pages: FetchedRaw[] = [];
	const failures: FetchedFailure[] = [];
	return {
		pages,
		addFailure: (failure) => {
			failures.push(failure);
		},
		addNote: () => {
			// 这两家没有批次级 note 的概念；给了也不会丢（调用方不会调）。
		},
		hasFailure: (url) => failures.some((failure) => failure.url === url),
		covered: (url) => pages.some((page) => page.url === url) || failures.some((failure) => failure.url === url),
		snapshot: () => ({ pages, failures }),
	};
}

/** 失败按 URL 去重 + 收集批次级 notes（exa）。 */
export function keyedAccumulator(): ChunkAccumulator {
	const pages: FetchedRaw[] = [];
	const failuresByUrl = new Map<string, FetchedFailure>();
	const notes: string[] = [];
	return {
		pages,
		addFailure: (failure) => {
			// 按 URL 去重：同一个 URL 不能既报"没正文"又报 statuses 错误。
			failuresByUrl.set(failure.url, failure);
		},
		addNote: (note) => {
			notes.push(note);
		},
		hasFailure: (url) => failuresByUrl.has(url),
		covered: (url) => pages.some((page) => page.url === url) || failuresByUrl.has(url),
		snapshot: () => ({
			pages,
			failures: [...failuresByUrl.values()],
			...(notes.length > 0 ? { notes } : {}),
		}),
	};
}

/** 把一次上游调用的错误归一成 `{ reason, kind }`；不是该家的错误类型就返回 undefined。 */
export type ChunkErrorClassifier = (error: unknown) => { reason: string; kind: FailureKind } | undefined;

export interface FetchInChunksOptions {
	urls: readonly string[];
	/** 单次上游调用能接受的 URL 数（各家自己的上限）。 */
	batchSize: number;
	state: ChunkAccumulator;
	/** 发一次上游调用并把结果写进 `state`；抛错即视为整块失败。 */
	call: (chunk: readonly string[]) => Promise<void>;
	classify: ChunkErrorClassifier;
}

/**
 * 按 `batchSize` 切块依次调用；任一块抛错就整包收尾（带 `engineFailure`）。
 *
 * 返回的 `pages` / `failures` 包含**已成功的前几块**的结果 —— 迁移前就是这个语义，
 * 路由层也依赖它（"pages 非空 + engineFailure"正是审计 B1 修的那条路径）。
 */
export async function fetchInChunks(options: FetchInChunksOptions): Promise<FetchAdapterOutcome> {
	const { urls, batchSize, state, call, classify } = options;
	for (let index = 0; index < urls.length; index += batchSize) {
		const chunk = urls.slice(index, index + batchSize);
		try {
			await call(chunk);
		} catch (error) {
			// 取消必须原样抛出：路由层靠 AbortError 区分"用户不要了"与"抓取失败"。
			if (error instanceof Error && error.name === "AbortError") throw error;
			const classified = classify(error);
			const reason = classified?.reason ?? (error instanceof Error ? error.message : String(error));
			// 必须整包返回（含 engineFailure）：否则路由层无法记账健康度，
			// 429/5xx 的引擎永远不会被熔断（审计实测的死分支）
			const failed = failAll(chunk, reason, classified?.kind ?? "soft");
			const base = state.snapshot();
			return {
				...base,
				failures: [...base.failures, ...failed.failures],
				engineFailure: failed.engineFailure,
			};
		}
	}
	return state.snapshot();
}
