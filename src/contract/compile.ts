/**
 * 编译：CanonicalQuery + CapabilityManifest → 该引擎的 `CompiledRequest`。
 *
 * 这是"谁决定引擎特有参数"这个问题的落点：**不是模型，也不是适配器**。
 *   模型只给 canonical；manifest 声明能力；compile 在两者之间做确定性推导。
 *   适配器拿到的是已经算好的原生参数，它不做任何决策（否则同一请求在不同引擎上
 *   行为不可解释，也无法单测）。
 *
 * 三条不变量：
 *   [I1] 无 IO；时钟由 policy.now 注入（未注入时使用当前时间）。
 *   [I2] 禁止静默丢弃：任何不能下推的字段，要么进 `postFilters`，要么进 `degraded`。
 *   [I3] `native` 上不出现 `undefined` —— 省略即"用上游默认值"。显式赋默认值会与
 *        上游默认值漂移，并且在上游常常走不同代码路径（例如 exa 的
 *        `text: false` 不能与 `textMaxCharacters` 同传）。
 */

import type { CanonicalQuery } from "./canonical.ts";
import { serializeDomain } from "./domains.ts";
import { matchesDomain } from "./domains.ts";
import type { CapabilityManifest, CanonicalField, ProviderId, Support } from "./capabilities/types.ts";
import type { DegradeNote } from "./notes.ts";
import { resolveDateBound } from "./timeWindow.ts";

const MAX_LOCAL_DOMAIN_HEADROOM = 5;

export interface PostFilter {
	field: CanonicalField;
	/** 融合前必须对**该引擎的结果桶**执行；RRF 没有"坏桶"概念，站外结果会被共识顶到高位。 */
	predicate: (url: string) => boolean;
	note: string;
}

export interface CompiledRequest {
	providerId: ProviderId;
	/** 直接展开进上游调用；不含 `signal`。 */
	native: Record<string, unknown>;
	postFilters: PostFilter[];
	/** 结构化的降级事实（文案由 notes.renderNote 统一渲染）；无降级时为空数组。 */
	notes: DegradeNote[];
	/** 该引擎时间过滤不够严格，调用方需在融合前做本地兜底。 */
	needsTimeBackstop: boolean;
	/**
	 * 解析后的绝对时间窗（`YYYY-MM-DD`）。存在时路由层才能做兜底过滤 ——
	 * 否则它得自己再解析一次 canonical 的相对简写。
	 */
	timeWindow?: { after?: string; before?: string };
}

export interface CompilePolicy {
	/** 是否要求上游做**严格**时间过滤（会砍掉无发布日期的页面）。默认 false，见 §7.4。 */
	strictTimeFilter?: boolean;
	/** 时钟注入：相对简写（7d/2w/12h）解析用；纯函数测试时固定它。 */
	now?: Date;
}

export interface CompileIssue {
	id: string;
	reason: string;
	fix: string;
}

export type CompileResult =
	| { ok: true; request: CompiledRequest }
	| { ok: false; issues: CompileIssue[] };

/**
 * 把 canonical 请求编译成某一家引擎的原生参数。
 *
 * 只读 manifest 的声明，不认识任何具体引擎 —— 加引擎只需加 manifest，无需改这里。
 */
export function compile(
	manifest: CapabilityManifest,
	q: CanonicalQuery,
	policy: CompilePolicy = {},
): CompileResult {
	// 1. 跨字段约束先判：违反则整家不可行（而不是发了再补救）
	const issues = manifest.constraints
		.filter((constraint) => constraint.violated(q))
		.map((constraint) => ({ id: constraint.id, reason: constraint.reason, fix: constraint.fix }));
	if (issues.length > 0) return { ok: false, issues };

	// 字段名也由 manifest 声明（当前四家都是 `query`，但这条约束不该硬编码在 compile 里）
	const queryField = (manifest.fields.query as { native?: string }).native ?? "query";
	const native: Record<string, unknown> = { [queryField]: q.query };
	const postFilters: PostFilter[] = [];
	const notes: DegradeNote[] = [];
	/** 需要写回 query 的操作符（query-syntax 类引擎） */
	const queryOps: string[] = [];
	/** 解析后的绝对时间窗；由字段翻译或 dateWindow 分支填充 */
	let timeWindow: { after?: string; before?: string } | undefined;

	// 2. 逐字段翻译
	for (const field of Object.keys(manifest.fields) as CanonicalField[]) {
		if (field === "query") continue;
		const support = manifest.fields[field];
		const outcome = applyField(manifest, support, field, q, native, policy);
		postFilters.push(...outcome.postFilters);
		notes.push(...outcome.notes);
		if (outcome.timeWindow) timeWindow = { ...timeWindow, ...outcome.timeWindow };
		if (outcome.queryOps) queryOps.push(...outcome.queryOps);
		// 不变量 I2：字段有值却没有任何处理方式 → 必须可见，不能静默丢失
		if (!outcome.applied && hasValue(q, field)) {
			notes.push({ code: "field-dropped", engine: manifest.id, field });
		}
	}

	// 2.5 先把操作符写回 query，长度限制必须按**最终** query 判定
	//     （操作符本身也会把 query 顶过上限）
	// lang 只有部分引擎支持（manifest 声明）；不支持时必须上报，不能静默丢
	if (q.lang.length > 0) {
		if (manifest.supportsQueryLang) {
			queryOps.push(`lang:${q.lang.join(",")}`);
		} else {
			notes.push({ code: "field-dropped", engine: manifest.id, field: "lang" });
		}
	}

	if (queryOps.length > 0) {
		native[queryField] = [q.query, ...queryOps].join(" ");
	}

	// 2.6 引擎对 query 长度有限制时提前判定（DeepSeek 是 128 字符）。
	//     超过就**跳过这一家**并如实上报，而不是让上游抛 invalid_parameter 变成硬失败。
	const maxQueryChars = manifest.limits.maxQueryChars;
	if (maxQueryChars !== undefined) {
		const finalQuery = typeof native[queryField] === "string" ? (native[queryField] as string) : q.query;
		if ([...finalQuery].length > maxQueryChars) {
			return {
				ok: false,
				issues: [
					{
						id: "query.too-long",
						reason: `query is ${[...finalQuery].length} characters; ${manifest.id} accepts at most ${maxQueryChars}`,
						fix: "shorten the query or drop this engine from the pool",
					},
				],
			};
		}
	}

	// 3. 日期窗口：以 manifest.dateWindow 为唯一真源（有的引擎需要伴生布尔字段）
	const hasWindow = q.publishedAfter !== undefined || q.publishedBefore !== undefined;

	if (manifest.dateWindow && hasWindow) {
		const window = manifest.dateWindow;
		const now = policy.now ?? new Date();
		const after = q.publishedAfter ? resolveDateBound(q.publishedAfter, now) : null;
		const before = q.publishedBefore ? resolveDateBound(q.publishedBefore, now) : null;

		if (q.publishedAfter && !after) {
			notes.push({ code: "date-unparsed", engine: manifest.id, field: "published_after" });
		}
		if (q.publishedBefore && !before) {
			notes.push({ code: "date-unparsed", engine: manifest.id, field: "published_before" });
		}

		// 日期值统一收敛成 `YYYY-MM-DD`：只接受日期的引擎（Tavily）与接受 ISO 的引擎
		// 都能吃；精度损失到天是可接受的（发布时间本来就是天级）。
		if (after) native[window.start] = after.date;
		if (before) native[window.end] = before.date;
		timeWindow = {
			...timeWindow,
			...(after ? { after: after.date } : {}),
			...(before ? { before: before.date } : {}),
		};
		if ((after || before) && window.requiresFlag) native[window.requiresFlag] = true;
		if ((after || before) && window.strictFlag && policy.strictTimeFilter) {
			native[window.strictFlag] = true;
		}
	}
	// 引擎不返回日期时，本地兜底无从判断 → 不需要（也无法）做
	const needsTimeBackstop = hasWindow && manifest.dateFilter === "soft" && manifest.returnsPublishedAt;

	return {
		ok: true,
		request: {
			// manifest.id 在注册表里恒等于 `MANIFESTS` 的键（即 ProviderId）；
			// manifest 接口用 `string` 以避免 ProviderId 派生时的自引用，这里在信任边界收窄。
			providerId: manifest.id as ProviderId,
			native,
			postFilters,
			notes,
			needsTimeBackstop,
			...(timeWindow ? { timeWindow } : {}),
		},
	};
}

function hasValue(q: CanonicalQuery, field: CanonicalField): boolean {
	switch (field) {
		case "query":
			return q.query.length > 0;
		case "limit":
			return q.limit > 0;
		case "include_domains":
			return q.includeDomains.length > 0;
		case "exclude_domains":
			return q.excludeDomains.length > 0;
		case "published_after":
			return q.publishedAfter !== undefined;
		case "published_before":
			return q.publishedBefore !== undefined;
	}
}

function needsLocalIncludeFallback(support: Support, siteCount: number): boolean {
	return support.kind === "native-or-postfilter" && siteCount > support.cap;
}

function applyField(
	manifest: CapabilityManifest,
	support: Support,
	field: CanonicalField,
	q: CanonicalQuery,
	native: Record<string, unknown>,
	policy: CompilePolicy,
): {
	postFilters: PostFilter[];
	notes: DegradeNote[];
	applied: boolean;
	timeWindow?: { after?: string; before?: string };
	/** 需要写回 query 字符串的操作符（query-syntax 类引擎，例如 DeepSeek 的 site:/after:） */
	queryOps?: string[];
} {
	const postFilters: PostFilter[] = [];
	const notes: DegradeNote[] = [];
	const queryOps: string[] = [];
	const id = manifest.id;
	let resolvedWindow: { after?: string; before?: string } | undefined;

	switch (field) {
		case "limit": {
			if (support.kind !== "native") return { postFilters, notes, applied: false };
			const cap = support.cap ?? Number.POSITIVE_INFINITY;
			// 仅当多站条件完全转为本地过滤时多取候选；不放宽过滤，也不改变融合后的 limit。
			const headroom = needsLocalIncludeFallback(manifest.fields.include_domains, q.includeDomains.length)
				? Math.min(MAX_LOCAL_DOMAIN_HEADROOM, Math.ceil(q.limit / 2))
				: 0;
			const value = Math.min(q.limit + headroom, cap);
			native[support.native] = value;
			// 只有用户所求的条数被上限压低才报告；候选余量不是输出契约。
			if (q.limit > cap) notes.push({ code: "limit-clamped", engine: id, value, cap });
			return { postFilters, notes, applied: true };
		}

		case "include_domains": {
			const sites = q.includeDomains;
			if (sites.length === 0) return { postFilters, notes, applied: true };

			// 原生支持多站：整批下推（cap 只做防御性截断，canonical 侧已有 maxDomains）
			if (support.kind === "native") {
				const cap = support.cap ?? sites.length;
				const capped = sites.slice(0, cap);
				if (capped.length < sites.length) {
					notes.push({ code: "include-truncated", engine: id, kept: capped.length, cap });
				}
				// 路径不可下推时必须报告：把 `github.com/microsoft` 降级成 `github.com`
				// 会让"仓库级限定"变成"整站"，而模型看不到任何提示就会误判结果
				if (!manifest.limits.supportsPathInDomain) {
					const withPath = capped.filter((spec) => spec.path !== null).length;
					if (withPath > 0) notes.push({ code: "include-path-dropped", engine: id, count: withPath });
				}
				native[support.native] = capped.map((spec) =>
					manifest.limits.supportsPathInDomain ? serializeDomain(spec) : spec.host,
				);
				// 上游可能放宽约束（Exa 的 RESTRICTIONS_RELAXED）：原生下推之外再本地过滤，
				// 保证"限定"真的生效。代价是纯 CPU，不增加上游调用。
				if (manifest.limits.alwaysLocalDomainFilter) {
					postFilters.push({
						field: "include_domains",
						predicate: (url) => capped.some((spec) => matchesDomain(url, spec)),
						note: "filtered locally; provider may relax domain constraints",
					});
				}
				return { postFilters, notes, applied: true };
			}

			// 只能写回 query 的引擎（DeepSeek）：1 站直接写 site:，多站用 OR 并挂本地过滤
			if (support.kind === "query-syntax") {
				const withPath = sites.filter((spec) => spec.path !== null).length;
				if (withPath > 0) notes.push({ code: "include-path-dropped", engine: id, count: withPath });
				if (sites.length === 1) {
					queryOps.push(`site:${(sites[0] as (typeof sites)[number]).host}`);
				} else {
					queryOps.push(`(${sites.map((spec) => `site:${spec.host}`).join(" OR ")})`);
					// 操作符语义未经证实 → 本地过滤兜底，保证"限定"真的生效
					postFilters.push({
						field: "include_domains",
						predicate: (url) => sites.some((spec) => matchesDomain(url, spec)),
						note: "filtered locally; query operator support is approximate",
					});
				}
				return { postFilters, notes, applied: true, queryOps };
			}

			if (support.kind !== "native-or-postfilter") return { postFilters, notes, applied: false };
			const cap = support.cap;
			if (!needsLocalIncludeFallback(support, sites.length)) {
				// 不要写死 sites[0]：cap 由 manifest 决定，避免支持多站时静默截断
				native[support.native] =
					cap === 1 ? serializeDomain(sites[0] as (typeof sites)[number]) : sites.map(serializeDomain);
				return { postFilters, notes, applied: true };
			}
			// 超过可下推数量：改为本地过滤，并让调用方知道保留率可能很差
			postFilters.push({
				field: "include_domains",
				predicate: (url) => sites.some((spec) => matchesDomain(url, spec)),
				note: `filtered locally; ${id} accepts ${support.cap}`,
			});
			notes.push({ code: "include-multi-site", engine: id, sites: sites.length, cap });
			return { postFilters, notes, applied: true };
		}

		case "exclude_domains": {
			if (support.kind === "translate") {
				const hosts = q.excludeDomains.map((spec) => spec.host);
				if (hosts.length === 0) return { postFilters, notes, applied: true };
				const withPath = q.excludeDomains.filter((spec) => spec.path !== null).length;
				native[support.native] = hosts;
				if (withPath > 0) {
					notes.push({ code: "exclude-path-dropped", engine: id, count: withPath });
				}
				return { postFilters, notes, applied: true };
			}
			if (support.kind === "query-syntax") {
				const withPath = q.excludeDomains.filter((spec) => spec.path !== null).length;
				for (const spec of q.excludeDomains) queryOps.push(`-site:${spec.host}`);
				if (withPath > 0) notes.push({ code: "exclude-path-dropped", engine: id, count: withPath });
				return { postFilters, notes, applied: true, queryOps };
			}
			if (support.kind === "native") {
				// 路径不可下推时必须上报（与 translate / include 分支同一规则）：
				// 把 `github.com/spam` 悄悄放宽成 `github.com` 是"静默削弱约束"。
				if (!manifest.limits.supportsPathInDomain) {
					const withPath = q.excludeDomains.filter((spec) => spec.path !== null).length;
					if (withPath > 0) notes.push({ code: "exclude-path-dropped", engine: id, count: withPath });
				}
				const values = q.excludeDomains.map((spec) => (manifest.limits.supportsPathInDomain ? spec.host + (spec.path ?? "") : spec.host));
				if (values.length > 0) native[support.native] = values;
				if (q.excludeDomains.length > 0 && manifest.limits.alwaysLocalDomainFilter) {
					postFilters.push({
						field: "exclude_domains",
						predicate: (url) => !q.excludeDomains.some((spec) => matchesDomain(url, spec)),
						note: "filtered locally; provider may relax domain constraints",
					});
				}
				return { postFilters, notes, applied: true };
			}
			return { postFilters, notes, applied: false };
		}

		case "published_after":
		case "published_before": {
			// dateWindow 存在时由 compile 统一处理（需要伴生布尔字段），此处不碰
			if (manifest.dateWindow) return { postFilters, notes, applied: true };
			const value = field === "published_after" ? q.publishedAfter : q.publishedBefore;
			if (value === undefined) return { postFilters, notes, applied: true };
			if (support.kind === "query-syntax") {
				const resolved = resolveDateBound(value, policy.now ?? new Date());
				if (!resolved) {
					notes.push({ code: "date-unparsed", engine: id, field });
				} else {
					queryOps.push(`${field === "published_after" ? "after" : "before"}:${resolved.date}`);
					resolvedWindow = {
						...resolvedWindow,
						[field === "published_after" ? "after" : "before"]: resolved.date,
					};
				}
				return { postFilters, notes, applied: true, queryOps, timeWindow: resolvedWindow };
			}
			if (support.kind === "native" || support.kind === "translate") {
				const resolved = resolveDateBound(value, policy.now ?? new Date());
				if (!resolved) {
					notes.push({ code: "date-unparsed", engine: id, field });
				} else {
					native[support.native] = resolved.date;
					resolvedWindow = {
						...resolvedWindow,
						[field === "published_after" ? "after" : "before"]: resolved.date,
					};
				}
			}
			return { postFilters, notes, applied: support.kind === "native" || support.kind === "translate", timeWindow: resolvedWindow };
		}

		default:
			return { postFilters, notes, applied: false };
	}
}
