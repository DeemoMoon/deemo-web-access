/**
 * 路由层的契约与域模型。
 *
 * 这里刻意把"一次多引擎搜索"建成**类型**而不是若干字面量（借 free-search-mcp 的
 * `Seat`/`Lane`/`Outcome` 思路），因为我们的输出契约里本来就要区分：
 *
 *   answered  —— 有结果
 *   empty     —— 引擎正常，但确实没有命中（**不等于失败**，见 [C4]）
 *   failed    —— 这一家失败了（原因必须给模型看）
 *   timed-out —— 被总 deadline 砍掉（与"失败"不同：换一次可能就好）
 *   benched   —— 被健康度闸门提前跳过（限流冷却/熔断）：**没有花掉一次调用**
 *
 * 少了这层建模，`status: "ok" | "failed"` 会把 empty / timed-out / benched 全挤进
 * "failed"，于是模型把"确实没有"当成"引擎坏了"而重试。
 */

import type { CompiledRequest } from "../contract/compile.ts";
import type { ProviderId } from "../contract/capabilities/types.ts";
import type { DegradeNote } from "../contract/notes.ts";
import type { FailureKind, Hit, PartialFailure } from "../contract/types.ts";
import type { FetchPageV1 } from "../contract/fetch-display.ts";
import type { SearchEngineV1 } from "../contract/search-display.ts";

/** 归一化之后的搜索入参（与冻结的 6 字段 schema 一一对应）。 */
export interface SearchInput {
	/** 已 trim；操作符的剥离与合并发生在 `toCanonical()` 里（contract/canonical.ts）。 */
	query: string;
	/** 已 clamp 到 [1, 50]，默认 10。 */
	limit: number;
	include_domains?: string[];
	exclude_domains?: string[];
	/** 原始字符串，可能是 ISO 日期或相对简写（如 "7d"）。 */
	published_after?: string;
	published_before?: string;
}

// 失败语义定义在 contract 层（适配器也要用，不能反向依赖 router）
export type { FailureKind, PartialFailure };

/** 计划阶段的一个座位：调谁、给它什么原生参数、需要哪些桶内过滤。 */
export interface Plan {
	id: ProviderId;
	request: CompiledRequest;
}

/** 一条 lane 的结局。 */
export type LaneOutcome =
	| { kind: "answered"; hits: Hit[] }
	| { kind: "empty" }
	| { kind: "failed"; reason: string; failureKind: FailureKind; retryAfterMs?: number }
	/** `queued` = 还没轮到就因本地并发限制被 deadline 砍掉（不记引擎健康度） */
	| { kind: "timed-out"; queued?: boolean }
	| { kind: "benched"; reason: string };

/**
 * 一家引擎本次运行的完整记录。
 *
 * `notes` 与 outcome 放在一起而不是分开收集（借 SearXNG 的 `ResultContainer`：
 * 失败与结果是同一种一等数据），这样"某家被 clamp / 被降级 / 被闸"不会在传递中丢失。
 *
 * 注意 `notes` 是**结构化事实**（借 free-search-mcp 的 `notes.rs`），文案在
 * `contract/notes.ts::renderNote` 里统一生成 —— 避免四个生产点各自演化措辞。
 */
export interface Lane {
	id: ProviderId;
	outcome: LaneOutcome;
	notes: DegradeNote[];
	/** 本次调用的估算花费（USD）；会上报成本的引擎才有（用于本地成本账本）。 */
	costUsd?: number;
}

/** 路由层对外的结果（呈现层只认这个）。 */
export interface SearchOutcome {
	/** 当前调用的引擎执行记录；缓存读取不继承历史记录。 */
	engines?: SearchEngineV1[];
	cached?: boolean;
	hits: Hit[];
	/** 降级说明（limit 收敛、能力不支持、软过滤、被熔断跳过等）；无降级时为空。 */
	degraded: string[];
	/** 失败/被跳过的引擎；空数组表示全部成功。 */
	partialFailures: PartialFailure[];
	/** 实际产出结果的引擎 id（成功但 0 结果也算参与，见不变量 R2）。 */
	enginesUsed: string[];
	elapsedMs: number;
}

/** 搜索观察接口；可选且不会影响路由策略，抓取不使用该回调。 */
export interface SearchExecutionContext extends SearchContext {
	onProgress?: (engines: SearchEngineV1[]) => void;
}

/** 抓取观察接口；可选且不会影响路由策略，搜索不使用该回调。 */
export interface FetchExecutionContext extends SearchContext {
	onProgress?: (pages: FetchPageV1[]) => void;
}

/** 执行上下文。 */
export interface SearchContext {
	/** Pi 透传的取消信号，必须一路传到每个上游请求。 */
	signal?: AbortSignal;
}
