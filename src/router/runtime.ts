/**
 * 运行时上下文 —— 把进程级单例集中到一处可注入的对象。
 *
 * 为什么需要：`engineHealth` / `searchCache` / `pageCache` / `configuredProviders()`
 * 都是模块级全局。并行测试、多会话隔离、以及"超时/缓存/并发"这类需要固定时钟的
 * 用例，只能靠 monkey-patch 全局，容易互相污染。
 *
 * 默认实例指向现有单例，因此所有既有调用（`runSearch(input, ctx)`）行为不变；
 * 需要隔离时传第三个参数即可。
 */

import { configuredProviders } from "../contract/capabilities/index.ts";
import type { ProviderId } from "../contract/capabilities/types.ts";
import { type SearchCache, searchCache } from "./cache.ts";
import { type EngineHealth, engineHealth } from "./health.ts";
import { type ProviderLimiter, defaultProviderLimiter } from "./limiter.ts";
import { type PageCache, pageCache } from "./page-cache.ts";
export interface Runtime {
	/** 当前候选池（默认读 process.env；测试可注入固定列表） */
	providers: () => ProviderId[];
	health: EngineHealth;
	searchCache: SearchCache;
	pageCache: PageCache;
	/** 注入时钟：缓存键里的相对时间窗会随它变化 */
	clock: () => Date;
	limiter: ProviderLimiter;
}

export const defaultRuntime: Runtime = {
	providers: () => configuredProviders(),
	health: engineHealth,
	searchCache,
	pageCache,
	clock: () => new Date(),
	limiter: defaultProviderLimiter,
};

/**
 * 抓取侧的运行时上下文。
 *
 * 为什么单独一个而不是复用 {@link Runtime}：抓取不用 `searchCache` / `clock`
 * （时间窗只存在于搜索），而多一个**总 deadline**（超时路径必须可测）。
 *
 * 签名收敛的历史：`runFetch` 曾经是 7 个位置参数（input / ctx / health / cache /
 * deadlineMs / limiter / providers），后 5 个全是可注入依赖 —— 每次加一个就是第 N+1 个
 * 位置参数，调用点读起来像 `runFetch(x, {}, h, c, undefined, undefined, () => [...])`。
 * 现在与 `runSearch` 对称：一个对象。
 */
export interface FetchRuntime {
	health: EngineHealth;
	pageCache: PageCache;
	/** 整次抓取的总 deadline（毫秒）。注入它才能测到超时路径。 */
	deadlineMs: number;
	/** 每 provider 并发限制；默认 4，测试可注入 1 验证背压。 */
	limiter: ProviderLimiter;
	/** 候选池；默认读 process.env。 */
	providers: () => ProviderId[];
}

/** 抓取的总 deadline（毫秒）：比搜索慢（搜索是 8s）。 */
export const DEFAULT_FETCH_DEADLINE_MS = 15_000;

export const defaultFetchRuntime: FetchRuntime = {
	health: engineHealth,
	pageCache,
	deadlineMs: DEFAULT_FETCH_DEADLINE_MS,
	limiter: defaultProviderLimiter,
	providers: () => configuredProviders(),
};