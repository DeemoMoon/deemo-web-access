/**
 * 抓取编排：**按 URL 的阶梯**（不是搜索的 fan-out + 融合）。
 *
 * 为什么不能照抄搜索：搜索融合的是**排名**（可比较、可加权）；抓取没有"把两段正文
 * 融合"这回事，只有"同一份正文按代价依次试，谁先成功用谁的"。
 *
 * 阶梯是**按级推进（level-major）**：所有未完成的 URL 一次性交给第 1 级，失败且
 * 可重试的再进第 2 级。3 个 URL 走 2 级 = 2 次调用，而不是 6 次。
 *
 * 三条规则：
 *   1. `hard` 失败（404/403/付费墙）**不再往下一级** —— 换家也大概率失败，还多花钱。
 *   2. 每个 URL 在每个 **primary** 级最多试一次（3 个 primary 就最多 3 次），配 15s 总 deadline
 *      （抓取比搜索慢）。backup（DeepSeek）**不计入这个上限**：它的语义就是"前面全失败才轮到"，
 *      与搜索侧的 "primary 全不可用才启用 backup" 一致（docs 02 §4.2）。
 *   3. 健康度闸门打开的引擎直接跳过，但**不阻断**该 URL 继续下一级。
 */

import type { FetchAdapterOutcome } from "../adapters/types.ts";
import { MANIFESTS } from "../contract/capabilities/index.ts";
import type { ProviderId } from "../contract/capabilities/types.ts";
import type { FetchInput } from "../contract/fetch.ts";
import { toFetchRequest } from "../contract/fetch.ts";
import { renderNote } from "../contract/notes.ts";
import { FETCH_LADDER, PROVIDERS } from "../providers.ts";
import { stripControlChars } from "../contract/normalize.ts";
import { recordFetch } from "../usage/session-stats.ts";
import { createDeadline } from "./deadline.ts";
import { formatRemaining } from "./health.ts";
import { ProviderQueueAbortError } from "./limiter.ts";
import { PAGE_CACHE_MAX_CHARS, type PageCache } from "./page-cache.ts";
import { FetchProgress } from "./fetch-progress.ts";
import { DEFAULT_FETCH_DEADLINE_MS, type FetchRuntime, defaultFetchRuntime } from "./runtime.ts";

export {
	PAGE_CACHE_MAX_CHARS,
	PAGE_CACHE_MAX_ENTRIES,
	PAGE_CACHE_MAX_TOTAL_CHARS,
	PAGE_CACHE_TTL_MS,
	PageCache,
	pageCache,
} from "./page-cache.ts";
/** 仍从本模块导出：阶梯的 deadline 默认值历史上住在这里。 */
export { DEFAULT_FETCH_DEADLINE_MS };
import type { FailureKind, FetchExecutionContext } from "./types.ts";

/**
 * 每个 URL 最多试几个 **primary** 级。
 *
 * 旧实现把 backup 也数进上限（每 URL 3 次），于是"三个 primary 都软失败"时第 4 级
 * 永远进不去 —— 而那正是 backup 唯一该出场的场景。现在上限只约束 primary：
 * 阶梯本来就只有 4 级，该上限避免对坏 URL 无限追加重试。
 */
const MAX_PRIMARY_ATTEMPTS_PER_URL = 3;
/** 页面缓存与"缓存回取"的全文上限（设计文档 D3）。 */
/**
 * 单次抓取请求的字符数下限。
 *
 * provider 的抓取成本与字符数无关（按 URL 计价），所以一次多拿点最划算：
 * 缓存里内容越多，后续"带更大 max_chars 再读"越可能直接命中。
 */
export const FETCH_MIN_REQUEST_CHARS = 50_000;
/** 阶梯轨迹里的"引擎"：真实引擎，或命中缓存（缓存不是引擎，所以单独列出来）。 */
export type AttemptEngine = ProviderId | "cache";

export interface FetchAttempt {
	engine: AttemptEngine;
	result: "ok" | "failed" | "skipped";
	reason?: string;
}

export interface FetchedPageResult {
	url: string;
	/** 成功时的正文（已按 provider 返回，可能被 provider 自己截断） */
	content?: string;
	finalUrl?: string;
	title?: string;
	publishedAt?: string;
	truncated?: boolean;
	totalChars?: number;
	/** true = 已经是该 provider 能给的上限，再调更大 max_chars 也不会有更多内容 */
	cappedByProvider?: boolean;
	engine?: ProviderId;
	/** 命中缓存时为 true（不产生上游调用、不计费） */
	cached?: boolean;
	/**
	 * 缓存里到底存了多少字符（= 当年那次抓取的 `fetchedMaxChars`）。
	 * 呈现层靠它判断能不能承诺"用更大 max_chars 再读不重抓"。
	 */
	cachedChars?: number;
	/** 失败原因（成功时缺省） */
	reason?: string;
	/** 完整阶梯轨迹，供排障与"哪家更靠谱"分析 */
	attempts: FetchAttempt[];
}

export interface FetchOutcome {
	/** 与归一化后的请求顺序一致 */
	pages: FetchedPageResult[];
	degraded: string[];
	elapsedMs: number;
	/** 参数问题：整次调用没有执行 */
	invalid?: { reason: string; fix: string };
}


/**
 * 在飞合并的键：URL 顺序 + maxChars + **候选池** + **被闸引擎**。
 *
 * 键必须覆盖所有影响结果集的输入，与 `cacheKey()`（搜索）同一原则：
 *   - URL 顺序：返回的 pages 与请求顺序一一对齐，`[A,B]` 与 `[B,A]` 不是同一个结果；
 *   - maxChars：不同字符上限的请求结果不同；
 *   - pool：哪些引擎配了 key（并发期间写入了新 key 时，两边不该共享同一份工作）；
 *   - gated：此刻被健康度闸门挡住的引擎参与不了，结果集不同。
 * 后两项是补上的：旧实现只有 urls + maxChars，两个候选池不同的并发请求会被错误合并
 * （审计疑点 1）。
 */
export function fetchShareKey(
	request: { urls: readonly string[]; maxChars: number },
	pool: readonly ProviderId[],
	gated: readonly string[],
): string {
	return JSON.stringify({
		urls: request.urls,
		maxChars: request.maxChars,
		pool: [...pool].sort(),
		gated: [...gated].sort(),
	});
}

/**
 * 抓取的在飞合并（按请求键）。
 *
 * 为什么按请求而不是按 URL：`runFetch` 的阶梯是"整批按级推进"，单个 URL 的完成
 * 时刻分散在各批里；按 URL 合并需要把整条阶梯改造成 per-URL Promise。请求级合并
 * 覆盖了真实的高频场景（并行 agent 抓同一批页面），且天然避免"不同 maxChars
 * 被错误合并"——键里包含 maxChars（键的完整构成见 {@link fetchShareKey}）。
 *
 * 已知限制：共享工作跑在**首个调用者**的 signal/deadline 下；它被取消时所有
 * 等待者一起收到 AbortError。当前没有 per-caller 取消。
 */
const fetchInFlight = new WeakMap<PageCache, Map<string, Promise<FetchOutcome>>>();
/** 仅跟随现有缓存的在飞工作，不改变合并键、取消或缓存策略。 */
const fetchProgressByCache = new WeakMap<PageCache, Map<string, FetchProgress>>();
function shareFetch(cache: PageCache, key: string, loader: () => Promise<FetchOutcome>): Promise<FetchOutcome> {
	let pending = fetchInFlight.get(cache);
	if (!pending) {
		pending = new Map();
		fetchInFlight.set(cache, pending);
	}
	const existing = pending.get(key);
	if (existing) return existing;
	// 先登记在飞 Promise，再让 loader 执行；观察者同步重入时仍能共享这次工作。
	const promise = Promise.resolve().then(loader);
	let shared: Promise<FetchOutcome> | undefined;
	shared = (async () => {
		try {
			return await promise;
		} finally {
			if (pending.get(key) === shared) pending.delete(key);
		}
	})();
	pending.set(key, shared);
	return shared;
}

/**
 * 是否需要继续下一级。
 *
 * `primaryAttempts` 只数**非 backup** 的失败次数；`nextRole` 是下一级的角色：
 *   - 没有下一级 → 停；
 *   - 下一级是 backup → 放行（backup 不计入 primary 上限，它的语义就是"前面全失败才轮到"）；
 *   - 下一级还是 primary → 受上限约束（避免对坏 URL 无限追加重试）。
 *
 * 404 / 403 / 付费墙（hard）一律不再升级：换家大概率一样，继续只会多花钱。
 */
function shouldEscalate(
	failureKind: FailureKind,
	primaryAttempts: number,
	nextRole: "primary" | "backup" | "none",
): boolean {
	if (failureKind === "hard") return false;
	if (nextRole === "none") return false;
	if (nextRole === "backup") return true;
	return primaryAttempts < MAX_PRIMARY_ATTEMPTS_PER_URL;
}

export async function runFetch(
	input: FetchInput,
	ctx: FetchExecutionContext = {},
	/** 可注入依赖（健康度 / 页面缓存 / deadline / 并发限制 / 候选池）；与 runSearch 的 Runtime 对称。 */
	runtime: FetchRuntime = defaultFetchRuntime,
): Promise<FetchOutcome> {
	const { health, pageCache: cache, deadlineMs, limiter } = runtime;
	const startedAt = Date.now();
	const normalized = toFetchRequest(input);
	if (!normalized.ok) {
		return { pages: [], degraded: [], elapsedMs: 0, invalid: { reason: normalized.reason, fix: normalized.fix } };
	}
	const request = normalized.request;
	// 候选池在**请求开始时快照一次**（旧实现每级重读 env）：在飞合并的键必须与
	// 实际执行的那份工作一致，否则“中途写入新 key”的两个并发请求会被错误合并。
	// 代价是本次请求内不再感知中途新增的 key —— 它本来就该由下一次调用生效。
	const pool = runtime.providers();
	const gated = pool.filter((id) => health.gateFor(id) !== undefined);
	// 相同请求（URL 顺序 + max_chars + 候选池 + 被闸引擎）的并发调用共享这一份工作，
	// 避免并行 agent 重复付费。顺序必须参与键：返回的 pages 与请求顺序一一对齐。
	const shareKey = fetchShareKey(request, pool, gated);
	let active = fetchProgressByCache.get(cache);
	if (!active) {
		active = new Map();
		fetchProgressByCache.set(cache, active);
	}
	const existing = active.get(shareKey);
	const progress = existing ?? new FetchProgress(request.urls);
	if (!existing) active.set(shareKey, progress);

	const execute = async (): Promise<FetchOutcome> => {
	// provider 按 URL 计价，与字符数无关 → 一次多拿点，让"缓存回取"真正可用
	const fetchMaxChars = Math.min(PAGE_CACHE_MAX_CHARS, Math.max(request.maxChars, FETCH_MIN_REQUEST_CHARS));

	const degraded: string[] = [];
	if (request.dropped.length > 0) {
		degraded.push(
			renderNote({
				code: "fetch-dropped-urls",
				count: request.dropped.length,
				sample: request.dropped.slice(0, 3).join(", "),
			}),
		);
	}
	const results = new Map<string, FetchedPageResult>();
	const pending = new Set<string>();

	// ── 0. 缓存优先（命中即视为完成，不产生上游调用）────────────────────────
	const cachedUrls: string[] = [];
	for (const url of request.urls) {
		const hit = cache.get(url, request.maxChars);
		if (hit) {
			cachedUrls.push(url);
			const cached = hit.page;
			results.set(url, {
				url,
				content: cached.content,
				finalUrl: cached.finalUrl,
				...(cached.title ? { title: cached.title } : {}),
				...(cached.publishedAt ? { publishedAt: cached.publishedAt } : {}),
				// 关键：截断标记必须一起带出来，否则呈现层会把残页当全文
				...(cached.truncated !== undefined ? { truncated: cached.truncated } : {}),
				...(cached.totalChars !== undefined ? { totalChars: cached.totalChars } : {}),
				...(hit.exhausted && cached.truncated === true ? { cappedByProvider: true } : {}),
				cached: true,
				// 缓存里实际存了多少字符：呈现层的"再读不重抓"承诺靠它
				cachedChars: hit.fetchedMaxChars,
				engine: undefined,
				attempts: [{ engine: "cache", result: "ok" }],
			});
			continue;
		}
		pending.add(url);
	}
	if (cachedUrls.length > 0) progress.cacheHit(cachedUrls);

	const deadline = createDeadline(ctx.signal, deadlineMs);
	try {
		// ── 1..N 按级推进 ────────────────────────────────────────────────────
		// 阶梯顺序来自 registry（primary 按 fetchPriority → backup），不在这里写第二份。
		for (const engine of FETCH_LADDER) {
			if (pending.size === 0) break;
			if (deadline.expired()) break;

			const spec = PROVIDERS[engine];
			const manifest = spec.manifest;
			if (!manifest.fetch || !spec.fetchAdapter) continue;
			const fetchAdapter = spec.fetchAdapter;
			if (!pool.includes(engine)) continue;

			const gate = health.gateFor(engine);
			if (gate) {
				degraded.push(
					renderNote({
						code: "benched",
						engine,
						reason: gate.reason,
						retryIn: formatRemaining(gate.remainingMs),
					}),
				);
				for (const url of pending) recordAttempt(results, url, engine, "skipped", gate.reason);
				continue;
			}

			// 一级内**反复取块**直到该级没有待处理 URL：`maxBatch` 小的引擎（DeepSeek 是 1）
			// 否则只能处理第一个 URL，其余会被静默漏到"没有引擎能抓"。
			//
			// `attemptedHere` 防止同一级重复打同一个 URL：软失败的 URL 会留在 pending 里
			// 等待下一级，但旧循环会把它重新组进本级的下一批（审计实测：混合成功/失败
			// 批次里每个软失败 URL 会被同一家多打一次，多付一次钱）。
			const attemptedHere = new Set<string>();
			while (pending.size > 0 && !deadline.expired()) {
				const candidates = [...pending].filter((url) => !attemptedHere.has(url));
				const batch = candidates.slice(0, manifest.fetch.maxBatch);
				if (batch.length === 0) break;
				for (const url of batch) attemptedHere.add(url);

				const pendingBefore = pending.size;
				// 每家自己的字符上限（manifest.fetch.maxChars）也要尊重
				const requestChars = Math.min(fetchMaxChars, manifest.fetch.maxChars ?? Number.POSITIVE_INFINITY);
				let outcome: FetchAdapterOutcome;
				try {
					// 抓取的 native 只有 `maxChars` 一项，所以就地拼，不复用 `contract/compile`
					// （搜索的字段映射复杂得多，那份抽象在抓取侧不产生价值）。代价是批量上限
					// 有三处声明：`manifest.fetch.maxBatch`、各 adapter 的 `*_FETCH_MAX_BATCH`、
					// 引擎的 MAX_EXTRACT_URLS / MAX_CONTENTS_URLS。它们的一致性由
					// test/contract/limits.test.ts 钉住（改一处漏改另一处会红）。
					outcome = await limiter.run(engine, deadline.signal, () => {
						progress.start(batch, engine);
						// 会话计数：按本批实际 URL 数累加（排队被砍的不算）
						recordFetch(engine, batch.length);
						return fetchAdapter({ maxChars: requestChars }, batch, { signal: deadline.signal });
					});
				} catch (error) {
					if (error instanceof Error && error.name === "AbortError") {
						// 用户取消 → 整体抛（呈现层说"已取消"）；deadline → 本批逐 URL 记超时后收尾
						if (deadline.cancelledByUser()) throw error;
						// 只有"当时在飞的那一级"该记 soft：逐页超时若算到引擎头上会误伤正常引擎。
						// 因为本地并发背压（还没轮到这家）而超时，不是引擎的错，不记健康度。
						if (!(error instanceof ProviderQueueAbortError)) {
							health.recordFailure(engine, "soft", `timed out after ${deadlineMs}ms`);
						}
						for (const url of batch) {
							recordAttempt(results, url, engine, "failed", `timed out after ${deadlineMs}ms`);
							finishFailed(results, url, `timed out after ${deadlineMs}ms`);
							pending.delete(url);
						}
						progress.fail(batch, `timed out after ${deadlineMs}ms`);
						break;
					}
					throw error;
				}

				// 整批失败（429/5xx/凭据）才记健康度；逐页失败是那一页的问题。
				//
				// **必须与下面的 recordSuccess 互斥**：一次适配器调用可能同时带回 `pages`
				// 与 `engineFailure`（适配器内部还会再分块 —— Keenable 无 key 时按 1 切块，
				// 于是"前几个 URL 成功、后面撞 429"就是这种形状）。旧实现无条件
				// `recordSuccess` 会把刚记下的限流闸门整个删掉，公共档被限流后永远不冷却
				// （审计 B1 复现）。
				if (outcome.engineFailure) {
					health.recordFailure(engine, outcome.engineFailure.failureKind, outcome.engineFailure.reason);
				} else if (outcome.pages.length > 0) {
					health.recordSuccess(engine);
				}
				// 批次级无法归因的信息（例如 Exa 的文档 ID status）必须让模型看到，
				// 不能因为"没有具体 URL"就丢掉。
				for (const note of outcome.notes ?? []) degraded.push(note);

				const completedUrls: string[] = [];
				for (const page of outcome.pages) {
					// provider 已经到顶（请求数 ≥ 它的上限）或本来就给了全文 → 之后都算命中
					const exhausted =
						requestChars >= (manifest.fetch.maxChars ?? Number.POSITIVE_INFINITY) || page.truncated !== true;
					// 网页可控的字段必须先剥控制字符再入库：这些值会进 TUI（直接写终端）
					// 也可能进会话文件。归一化层只覆盖搜索，抓取这边在这里收口。
					const title = page.title ? stripControlChars(page.title) : undefined;
					const finalUrl = page.finalUrl ? stripControlChars(page.finalUrl) : undefined;
					const safePage = {
						...page,
						...(title ? { title } : {}),
						...(finalUrl ? { finalUrl } : {}),
					};
					results.set(page.url, {
						url: page.url,
						content: page.content,
						finalUrl,
						...(title ? { title } : {}),
						...(page.publishedAt ? { publishedAt: page.publishedAt } : {}),
						...(page.truncated !== undefined ? { truncated: page.truncated } : {}),
						...(page.totalChars !== undefined ? { totalChars: page.totalChars } : {}),
						...(exhausted && page.truncated === true ? { cappedByProvider: true } : {}),
						cachedChars: requestChars,
						engine,
						attempts: (results.get(page.url)?.attempts ?? []).concat({ engine, result: "ok" }),
					});
					cache.set(page.url, safePage, requestChars, exhausted);
					pending.delete(page.url);
					completedUrls.push(page.url);
				}
				const failedUrls: Array<{ url: string; reason: string }> = [];
				for (const failure of outcome.failures) {
					if (!pending.has(failure.url)) continue;
					recordAttempt(results, failure.url, engine, "failed", failure.reason);
					const tried =
						results.get(failure.url)?.attempts.filter(
							(a) => a.result === "failed" && a.engine !== "cache" && MANIFESTS[a.engine].role !== "backup",
						).length ?? 1;
					// 下一级的角色决定"上限"是否适用（见 shouldEscalate）
					const nextEngine = FETCH_LADDER[FETCH_LADDER.indexOf(engine) + 1];
					const nextRole: "primary" | "backup" | "none" =
						nextEngine === undefined ? "none" : MANIFESTS[nextEngine].role === "backup" ? "backup" : "primary";
					if (!shouldEscalate(failure.failureKind, tried, nextRole)) {
						finishFailed(results, failure.url, failure.reason);
						pending.delete(failure.url);
						failedUrls.push({ url: failure.url, reason: failure.reason });
					}
				}
				const waiting = batch.filter((url) => pending.has(url));
				progress.settle(completedUrls, failedUrls, waiting, engine);

				// 没有进展就跳出（适配器什么都没回时避免死循环）
				if (pending.size === pendingBefore) break;
			}
		}
	} finally {
		deadline.dispose();
	}

	// ── 收尾：还没结论的（deadline 到点 / 尝试次数用尽）───────────────────────
	const cancelled = deadline.cancelledByUser();
	for (const url of pending) {
		const attempts = results.get(url)?.attempts.filter((a) => a.result === "failed") ?? [];
		const last = attempts.at(-1)?.reason;
		const reason = deadline.expired()
			? `timed out after ${deadlineMs}ms`
			: (last ?? "no engine could fetch this page");
		finishFailed(results, url, reason);
		if (!cancelled) progress.fail([url], reason);
	}

	if (cancelled) {
		throw new DOMException("fetch aborted by user", "AbortError");
	}

	const pages = request.urls.map(
		(url) => results.get(url) ?? { url, reason: "not attempted", attempts: [] as FetchAttempt[] },
	);

	return { pages, degraded, elapsedMs: Date.now() - startedAt };
	};

	// 先登记在飞 Promise，再订阅和启动执行，避免观察者同步重入时重复联网。
	let shared: Promise<FetchOutcome>;
	let unsubscribe = () => {};
	try {
		shared = shareFetch(cache, shareKey, execute);
		unsubscribe = progress.subscribe(ctx.onProgress);
		const outcome = await shared;
		return structuredClone(outcome);
	} catch (error) {
		const cancelled = error instanceof Error && error.name === "AbortError";
		progress.finish(cancelled ? "cancelled" : "failed", cancelled ? "Cancelled." : "Fetch interrupted.");
		throw error;
	} finally {
		unsubscribe();
		if (active.get(shareKey) === progress) active.delete(shareKey);
	}
}

function recordAttempt(
	results: Map<string, FetchedPageResult>,
	url: string,
	engine: ProviderId,
	result: FetchAttempt["result"],
	reason?: string,
): void {
	const existing = results.get(url);
	const attempts = existing?.attempts ?? [];
	results.set(url, { ...(existing ?? { url }), attempts: attempts.concat({ engine, result, ...(reason ? { reason } : {}) }) });
}

function finishFailed(results: Map<string, FetchedPageResult>, url: string, reason: string): void {
	const existing = results.get(url);
	results.set(url, { ...(existing ?? { url }), reason, attempts: existing?.attempts ?? [] });
}
