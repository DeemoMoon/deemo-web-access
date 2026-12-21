/**
 * 路由层入口 —— 一次搜索的编排。
 *
 * 只有五个具名函数（六个动作；借 SearXNG 的 `Search.search()` / free-search-mcp 的
 * `kernel.rs`：编排里不放业务细节）：
 *
 *   canonical → 缓存查询 → buildPlans（选池+编译+健康度闸门）→ runAll（并发）
 *             → assembleOutcome（聚合）→ 写缓存
 *
 * 依赖方向：router 只 import contract 与 adapters；不 import present、不 import Pi。
 * 语言边界（见 tools/web-search.ts 文件头 [C6]）：本层产出的模型可见字符串必须是英文。
 */

import { ADAPTERS } from "../adapters/index.ts";
import { toCanonical } from "../contract/canonical.ts";
import { MANIFESTS } from "../contract/capabilities/index.ts";
import { type CompilePolicy, compile } from "../contract/compile.ts";
import { normalizeHits } from "../contract/normalize.ts";
import { urlIdentityKey } from "../contract/fusion.ts";
import { recordCost } from "../usage/cost-ledger.ts";
import { recordSearch } from "../usage/session-stats.ts";
import { PreflightError, preflightSearch } from "../contract/preflight.ts";
import { createDeadline, type Deadline } from "./deadline.ts";
import { cacheKey, cacheTtlMs } from "./cache.ts";
import { type EngineHealth, engineHealth, formatRemaining } from "./health.ts";
import { ProviderQueueAbortError, type ProviderLimiter, defaultProviderLimiter } from "./limiter.ts";
import { type Runtime, defaultRuntime } from "./runtime.ts";
import { assembleOutcome } from "./outcome.ts";
import { SearchProgress } from "./search-progress.ts";
import type { SearchCache } from "./cache.ts";
import type { DegradeNote } from "../contract/notes.ts";
import type { Lane, LaneOutcome, PartialFailure, Plan, SearchExecutionContext, SearchInput, SearchOutcome } from "./types.ts";

/** 仅跟随现有缓存的在飞工作，不改变合并键、取消或缓存策略。 */
const progressByCache = new WeakMap<SearchCache, Map<string, SearchProgress>>();

/**
 * 整体截止时间。
 *
 * 模型等的是"这次搜索"的答案，不是某一家的答案；慢引擎不该拖住已经够用的结果。
 * 实测单家 p50 ≈ 0.4–0.8s，8s 是 10 倍余量。当前不做对冲。
 */
const DEADLINE_MS = 8_000;

/**
 * 自适应 fan-out：首批只并行**这几家** primary（按 `cost.tier` 升序挑选），
 * 结果不足时再扩展其余 primary。选 2 是为了先用最便宜的两家试探，够用即止。
 */
const FIRST_BATCH_SIZE = 2;
/** "结果足够"的判据：去重命中数下限、产出结果的引擎数下限。 */
const MIN_HITS = 5;
const MIN_ENGINES = 2;

/**
 * 首批结果是否"足够"（决定要不要扩展其余 primary）。
 *
 * 用去重后的 URL 数与"有命中的引擎数"作启发式——这是"是否值得再花一次调用"的
 * 成本判断，不是最终去重（最终去重在 assembleOutcome 里做，且更严格）。
 * **刻意不延伸到 backup**：给便宜引擎没凑够条数就付昂贵的按量引擎，是糟糕的成本纪律。
 */
function resultsSufficient(lanes: readonly Lane[]): boolean {
	const urls = new Set<string>();
	let enginesWithHits = 0;
	for (const lane of lanes) {
		if (lane.outcome.kind !== "answered" || lane.outcome.hits.length === 0) continue;
		enginesWithHits++;
		for (const hit of lane.outcome.hits) urls.add(urlIdentityKey(hit.url) ?? hit.url);
	}
	return urls.size >= MIN_HITS && enginesWithHits >= MIN_ENGINES;
}

export async function runSearch(
	input: SearchInput,
	ctx: SearchExecutionContext = {},
	runtime: Runtime = defaultRuntime,
): Promise<SearchOutcome> {
	const startedAt = performance.now();
	const elapsed = () => Math.max(0, performance.now() - startedAt);

	// [assertion] 不是校验：边界层（tools/web-search.ts）已给出面向模型的提示。
	// 这里拦住绕过工具层的违约调用，错误信息面向开发者。
	if (!input.query.trim()) {
		throw new Error("runSearch: query must not be blank (callers must validate first)");
	}

	const canonical = toCanonical(input);

	// 跨字段矛盾必须在花钱之前拦下：倒置时间窗会让 Tavily 抛错并伪装成"引擎故障"，
	// include/exclude 同域则必然返回空结果。工具层有同样的检查（给出模型可见文案），
	// 这里是防御性的 —— 任何绕过工具层的调用方都受同一道闸保护。
	// 剥离操作符后为空（例如 query 只有 `site:a.com`）：这不是"空查询"，但上游一定
	// 返回 0 条，且 Keenable 会抛 invalid_parameter（被归为 hard → 熔断 10 分钟）。
	if (!canonical.query) {
		throw new PreflightError([
			{
				field: "query",
				reason: "query contains only operators, so there is nothing to search for",
				fix: 'add keywords, e.g. "react 19 release notes site:react.dev"',
			},
		]);
	}

	// 用 runtime.clock() 解析相对时间窗，与下面 cacheKey(canonical, pool, runtime.clock(), …)
	// 保持同一时钟——否则注入固定时钟的测试/场景里，预检与缓存键会各用一份 now。
	const issues = preflightSearch(canonical, { now: runtime.clock() });
	if (issues.length > 0) throw new PreflightError(issues);

	const pool = runtime.providers();

	// ── 缓存：键含候选池、被闸引擎与（天粒度的）解析后时间窗 ────────────────
	// 被闸引擎必须先算进键里：否则"熔断期间的降级结果"会被缓存并按完整 TTL 命中，
	// 等引擎恢复后仍拿不到它的结果（审计实测的放大效应）。
	const gatedIds = pool.filter((id) => runtime.health.gateFor(id) !== undefined);
	const key = cacheKey(canonical, pool, runtime.clock(), gatedIds);
	const cached = runtime.searchCache.get(key);
	if (cached) return { ...structuredClone(cached), engines: [], cached: true, elapsedMs: elapsed() };

	let active = progressByCache.get(runtime.searchCache);
	if (!active) {
		active = new Map();
		progressByCache.set(runtime.searchCache, active);
	}
	const existing = active.get(key);
	const progress = existing ?? new SearchProgress();
	if (!existing) active.set(key, progress);

	const execute = async (): Promise<SearchOutcome> => {
	// ── 计划：按角色分成两段 ───────────────────────────────────────────────
	// primary 正常并行 fan-out；backup（DeepSeek，按量计费）**只在 primary 全都不
	// 能应答时**才启用（见下面 primaryAnswered 判定）。
	// 自适应 fan-out 需要确定性的"先跑哪几家"：primary 按成本档升序、同档按 id 稳定排序。
	const primaryIds = pool
		.filter((id) => MANIFESTS[id].role !== "backup")
		.sort((a, b) => MANIFESTS[a].cost.tier - MANIFESTS[b].cost.tier || a.localeCompare(b));
	const backupIds = pool.filter((id) => MANIFESTS[id].role === "backup");
	const primary = buildPlans(canonical, primaryIds, runtime.health);
	const backup = buildPlans(canonical, backupIds, runtime.health);

	if (primary.plans.length === 0 && backup.plans.length === 0) {
		progress.plan([], [...primary.benched, ...backup.benched]);
		// 两种"没有可用引擎"必须分开，否则模型会被误导：
		//   a) 一个都没配置 → 装配置问题，提示设 key
		//   b) 全部在冷却 / 本次请求不被任何引擎支持 → 是**本次**不可用
		// b) 若走 empty 分支，呈现层会说"No results. Try different wording" —— 明显错：
		//    什么都没跑，没有"结果少"这回事。
		//
		// 这里必须区分两种被跳过的原因（`benched` = 健康度闸门，`skipped` = 本次请求
		// 不被支持，如 query 超过某家的长度上限）：把 `skipped` 也报成
		// "temporarily unavailable" 会让模型等一个永远不会恢复的状态，并丢掉唯一
		// 可执行的信息（"query too long"）。
		const unavailable = [...primary.benched, ...backup.benched];
		if (unavailable.length > 0) {
			// degraded 交给 assembleOutcome 产出：它同时带上 canonical.conflicts 与每条
			// lane 的结构化 note（单点渲染，见 notes.ts）。这里只补 partialFailures——
			// 没有任何引擎应答，所以呈现层必须判成 all-failed 而不是 empty。
			return {
				...assembleOutcome(canonical, unavailable, elapsed()),
				partialFailures: unavailable.map(unavailableFailure),
			};
		}

		return {
			hits: [],
			degraded: [],
			partialFailures: [{ engine: "none", reason: "no search engine is configured; set an API key", kind: "hard" }],
			enginesUsed: [],
			elapsedMs: elapsed(),
		};
	}

	// ── 运行：primary 分批 fan-out（逐级）；必要时再启用 backup（共用 deadline）──
	const deadline = createDeadline(ctx.signal, DEADLINE_MS);
	let lanes: Lane[];
	/** backup 是否真的被启用（用于决定要不要写缓存：混合结果不该被长时间复用） */
	let usedBackup = false;
	try {
		// 第一级：只跑最便宜的首批 primary；不足且还有未跑的 primary 时再扩展。
		// primary.plans 已按 cost.tier 升序（buildPlans 保留入参顺序）。
		const firstBatch = primary.plans.slice(0, FIRST_BATCH_SIZE);
		const restPrimary = primary.plans.slice(FIRST_BATCH_SIZE);
		progress.plan(firstBatch.map((plan) => plan.id), primary.benched);
		lanes = [...primary.benched, ...(await runAll(firstBatch, deadline, runtime.limiter, progress))];

		if (restPrimary.length > 0 && !resultsSufficient(lanes) && !deadline.expired() && !deadline.cancelledByUser()) {
			progress.plan(restPrimary.map((plan) => plan.id), []);
			lanes = [...lanes, ...(await runAll(restPrimary, deadline, runtime.limiter, progress))];
		}

		// 判定"primary 全都不可用"：没有任何一家能应答（answered/empty 都算能应答），
		// 也就是全部 failed / 被闸。**此时才**值得花 backup 的钱（结果不足但 primary
		// 有应答时不打 backup——不拿按量付费的贵引擎去补便宜引擎的条数）。
		const primaryAnswered = lanes.some((lane) => lane.outcome.kind === "answered" || lane.outcome.kind === "empty");
		if (!primaryAnswered && backup.plans.length + backup.benched.length > 0 && !deadline.expired() && !deadline.cancelledByUser()) {
			usedBackup = true;
			progress.plan(backup.plans.map((plan) => plan.id), backup.benched);
			lanes = [...lanes, ...backup.benched, ...(await runAll(backup.plans, deadline, runtime.limiter, progress))];
		}
		// backup 没被启用时不需要额外清理：它的 benched lane 从未进过 `lanes`
		// （上面只在 if 分支里追加），所以"被闸信息属噪音，不进输出"天然成立。
		// 旧实现在这里按对象身份 filter 掉 backup.benched，是恒为空的 no-op。
	} finally {
		deadline.dispose();
	}

	// 用户取消优先于任何结果：让上层能区分"用户不要了"与"搜索失败"
	if (deadline.cancelledByUser()) {
		throw new DOMException("search aborted by user", "AbortError");
	}

	// ── 健康度记账：成功清零，失败/超时按类型决定冷却 ────────────────────────
	for (const lane of lanes) recordLaneHealth(lane, runtime.health);
	// 成本账本：只有上报了 costUsd 的引擎（如 Exa）才记；纯内存，落盘交给 usage 层。
	for (const lane of lanes) {
		if (lane.costUsd !== undefined) recordCost(lane.id, lane.costUsd);
	}

	// ── 聚合 + 写缓存 ──────────────────────────────────────────────────────
	const outcome = assembleOutcome(canonical, lanes, elapsed());
	// 用了 backup 的结果不写缓存：那是"降级产物"，primary 恢复后不该被它顶替 5 分钟
	if (!usedBackup && outcome.hits.length > 0 && outcome.partialFailures.length === 0) {
		runtime.searchCache.set(key, outcome, cacheTtlMs(canonical));
	}
	return outcome;
	};

	// 先登记在飞 Promise，再订阅和启动执行，避免观察者同步重入时重复联网。
	const pending = runtime.searchCache.share(key, () => Promise.resolve().then(execute));
	const unsubscribe = progress.subscribe(ctx.onProgress);
	try {
		const result = await pending;
		return { ...structuredClone(result), engines: progress.snapshot(), elapsedMs: elapsed() };
	} catch (error) {
		progress.finish(error instanceof Error && error.name === "AbortError" ? "cancelled" : "failed", "Search interrupted.");
		throw error;
	} finally {
		unsubscribe();
		if (!existing && active.get(key) === progress) active.delete(key);
	}
}

/**
 * 一条 lane 的健康度记账。
 *
 * `timed-out` 必须算进去（`health.ts` 自己把超时列为软错误）：否则一家稳定慢于
 * deadline 的引擎永远不会被闸门挡下，每个 query 都白等满 8 秒，且永远不会自愈。
 *
 * `empty` 记 success（引擎健康、只是没命中）；`benched` 不记：它已经在闸门里了。
 *
 * 导出仅为离线验证（与 `toAnsweredOutcome` 同一做法）。
 */
export function recordLaneHealth(lane: Lane, health: EngineHealth = engineHealth): void {
	switch (lane.outcome.kind) {
		case "answered":
			health.recordSuccess(lane.id);
			return;
		case "empty":
			// 「正常应答但 0 命中」证明引擎是健康的：必须清零软错误计数，
			// 否则"抖一下 → 空结果 → 再抖一下"会被误判成连续失败而熔断（审计实测）。
			health.recordSuccess(lane.id);
			return;
		case "failed":
			// 本进程缺陷不属于"这家引擎不好"：不记健康度（否则一个 adapter bug
			// 两次就把健康引擎熔断 60s）。
			if (lane.outcome.failureKind === "internal") return;
			health.recordFailure(lane.id, lane.outcome.failureKind, lane.outcome.reason, lane.outcome.retryAfterMs);
			return;
		case "timed-out":
			// 本地并发背压（还没轮到这家）导致超时，不是引擎的错。
			if (lane.outcome.queued) return;
			health.recordFailure(lane.id, "soft", "timed out");
			return;
		default:
			return;
	}
}

/**
 * 一条"本次无法应答"的 lane → 面向模型的失败原因。
 *
 * 关键：`skipped`（本次不支持，例如 query 超过该家的长度上限）与 `benched`（暂时
 * 不可用，带恢复时间）必须给不同的话。合并成 "temporarily unavailable" 会让模型
 * 等一个不会恢复的状态，并丢掉唯一可执行的修复建议。
 */
function unavailableFailure(lane: Lane): PartialFailure {
	const note = lane.notes.find((n) => n.code === "benched" || n.code === "skipped");
	if (note?.code === "benched") {
		return { engine: lane.id, reason: `${note.reason}, retry in ${note.retryIn}`, kind: "soft" };
	}
	if (note?.code === "skipped") {
		// 不是引擎坏了，也不该重试同一个请求 → 用 hard（不报健康度的是上游错误分类，
		// 这里没有任何引擎被调用，不存在记账问题）。
		return { engine: lane.id, reason: note.reason, kind: "hard" };
	}
	const fallback = lane.outcome.kind === "benched" ? lane.outcome.reason : "not available for this request";
	return { engine: lane.id, reason: fallback, kind: "soft" };
}

/** 选池 + 逐家编译；被闸门挡住的进 `benched`（不是失败，但必须上报）。 */
function buildPlans(
	canonical: ReturnType<typeof toCanonical>,
	pool: readonly string[],
	health: EngineHealth = engineHealth,
): { plans: Plan[]; benched: Lane[] } {
	const policy: CompilePolicy = {};
	const plans: Plan[] = [];
	const benched: Lane[] = [];

	for (const id of pool) {
		const providerId = id as keyof typeof MANIFESTS;

		const gate = health.gateFor(providerId);
		if (gate) {
			benched.push({
				id: providerId,
				notes: [
					{ code: "benched", engine: providerId, reason: gate.reason, retryIn: formatRemaining(gate.remainingMs) },
				],
				outcome: { kind: "benched", reason: gate.reason },
			});
			continue;
		}

		const compiled = compile(MANIFESTS[providerId], canonical, policy);
		// 这一家本次不可用（约束违规 / query 对它太长）。不是整个请求失败，也不进健康度，
		// 但**必须可见**：否则模型看到某个引擎凭空消失。
		if (!compiled.ok) {
			const reason = compiled.issues[0]?.reason ?? "request is not supported";
			benched.push({
				id: providerId,
				notes: [{ code: "skipped", engine: providerId, reason }],
				outcome: { kind: "benched", reason },
			});
			continue;
		}

		plans.push({ id: providerId, request: compiled.request });
	}

	return { plans, benched };
}

/**
 * 并发执行每个 plan，**永不 reject**。
 *
 * 这一点是刻意的：`Promise.allSettled` 在 rejected 时会丢掉我们包在里面的上下文，
 * 被迫用下标回查 plans（上一个实现就因此产生了脆弱的索引耦合）。让每个 plan
 * 自己产出一条 `Lane`，索引关系就不存在了。
 */
async function runAll(
	plans: readonly Plan[],
	deadline: Deadline,
	limiter: ProviderLimiter = defaultProviderLimiter,
	progress?: SearchProgress,
): Promise<Lane[]> {
	const lanes = await Promise.all(
		plans.map(async (plan): Promise<Lane> => {
			const notes: DegradeNote[] = [...plan.request.notes];

			try {
				const result = await limiter.run(plan.id, deadline.signal, () => {
					progress?.start(plan.id);
					// 会话计数：真正调用引擎时才 +1（排队被砍/未执行的不算）
					recordSearch(plan.id);
					return ADAPTERS[plan.id](plan.request.native, { signal: deadline.signal });
				});

				for (const message of result.warnings) notes.push({ code: "engine-warning", engine: plan.id, message });
				if (result.failure) {
					return {
						id: plan.id,
						notes,
						outcome: {
							kind: "failed",
							reason: result.failure.reason,
							failureKind: result.failure.kind,
							...(result.failure.retryAfterMs ? { retryAfterMs: result.failure.retryAfterMs } : {}),
						},
					};
				}

				return {
					id: plan.id,
					notes,
					outcome: toAnsweredOutcome(plan, result.rawHits, notes),
					...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
				};
			} catch (error) {
				if (error instanceof Error && error.name === "AbortError") {
					// deadline 触发：本次没有结果，但下次可能就有 → 与"失败"区分。
					// 排队等本地并发额度时被砍掉：没轮到这家，不记它的健康度。
					return {
						id: plan.id,
						notes,
						outcome: { kind: "timed-out", ...(error instanceof ProviderQueueAbortError ? { queued: true } : {}) },
					};
				}
				// 走到这里说明 adapter 违反了"失败要说清楚"的约定（或本进程有 bug）：
				// 归成 `internal`，不进健康度、不按"上游可重试"记账（见 recordLaneHealth）。
				const message = error instanceof Error ? error.message : String(error);
				return {
					id: plan.id,
					notes,
					outcome: { kind: "failed", reason: `unexpected failure: ${message}`, failureKind: "internal" },
				};
			}
		}).map((pending) => pending.then((lane) => {
			progress?.end(lane, deadline.cancelledByUser());
			return lane;
		})),
	);

	return lanes;
}

/**
 * 语义归一 + 桶内过滤 + 时间兜底（**全部必须在融合之前**）。
 *
 * 为什么必须按桶做：RRF 没有"坏桶"概念，某家不受站点/时间限定的结果会通过
 * "多引擎共识"被顶到高位。
 *
 * 时间兜底的判据（不可省的两条）：
 *   - 没有日期的结果**保留**：缺元数据不代表不该出现，丢掉好结果比漏几条旧的更糟。
 *   - `estimated` 日期（上游自己推测的，例如 Tavily 的 published_date）**不用于过滤**，
 *     只用于展示与排序。用估计值硬砍结果是"用一个猜测否定一个事实"。
 *
 * 导出仅为离线验证（当前引擎组合下"structured 且 soft"这条分支没有真实触发者：
 * Keenable/Exa 是 strict、Tavily 是 estimated），需要构造 Plan 直接喂给它。
 */
export function toAnsweredOutcome(
	plan: Plan,
	rawHits: Parameters<typeof normalizeHits>[1],
	notes: DegradeNote[],
): LaneOutcome {
	let hits = normalizeHits(plan.id, rawHits);

	if (hits.length > 0 && plan.request.postFilters.length > 0) {
		const before = hits.length;
		hits = hits.filter((hit) => plan.request.postFilters.every((filter) => filter.predicate(hit.url)));
		if (hits.length < before) {
			notes.push({ code: "domain-filtered", engine: plan.id, before, after: hits.length });
		}
	}

	if (hits.length > 0 && plan.request.needsTimeBackstop && plan.request.timeWindow) {
		const { after, before } = plan.request.timeWindow;
		let dropped = 0;
		let unverified = 0;

		hits = hits.filter((hit) => {
			if (!hit.publishedAt) return true; // 无日期：保留
			if (hit.publishedAtSource !== "structured") {
				unverified++; // 估计值：不用于过滤
				return true;
			}
			const day = hit.publishedAt.slice(0, 10); // ISO → YYYY-MM-DD，字典序即时间序
			if (after && day < after) {
				dropped++;
				return false;
			}
			if (before && day > before) {
				dropped++;
				return false;
			}
			return true;
		});

		if (dropped > 0) {
			notes.push({ code: "time-dropped", engine: plan.id, count: dropped });
		}
		if (unverified > 0) {
			notes.push({ code: "time-estimated", engine: plan.id, count: unverified });
		}
	}

	return hits.length > 0 ? { kind: "answered", hits } : { kind: "empty" };
}
