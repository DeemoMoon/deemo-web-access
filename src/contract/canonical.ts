/**
 * Canonical 查询模型 —— 契约层的输入。
 *
 * 它是"用户意图"的**语义**表达，不是任何引擎的字段：域名是 `DomainSpec[]`（可带路径），
 * 时间是一个窗口，而不是四家各自的 `startDate` / `publishedAfter` / `after:` 语法。
 *
 * 重要的边界：
 *   - 本文件**不**知道任何引擎的上限/能力（那是 `capabilities/*`）。
 *   - 本文件**不**决定降级策略（那是 `compile.ts`）。
 *   - 本文件不做 IO；时钟由参数注入（未注入时使用当前时间）。
 *
 * 顺序固定：`trim → 剥离操作符 → 合并字段与操作符 → 归一化域名 → 合并时间窗`。
 * 操作符（`site:` / `after:` / `lang:` …）在这里被**剥离并折进字段**，各引擎再由
 * manifest 决定是走原生参数还是写回 query（DeepSeek 是后者）。
 */

import { type DomainSpec, parseDomainsTracked, serializeDomain } from "./domains.ts";
import { parseQueryOperators } from "./parseQueryOperators.ts";
import { resolveDateBound } from "./timeWindow.ts";

/**
 * 契约层自己的入参形状。
 *
 * 刻意不 import `router/types.ts` 的 `SearchInput`：依赖方向是
 * `router → contract`，反向 import 会形成环。两者结构相同，可直接赋值。
 */
export interface CanonicalInput {
	query: string;
	limit: number;
	include_domains?: string[];
	exclude_domains?: string[];
	published_after?: string;
	published_before?: string;
}

export interface CanonicalQuery {
	/** 已 trim、已剥离操作符、已折叠空白 */
	query: string;
	/** 已规整为 ≥1 的整数；上限由各引擎 manifest 在 compile 时收敛。 */
	limit: number;
	includeDomains: DomainSpec[];
	excludeDomains: DomainSpec[];
	/** 原始字符串；若字段与操作符冲突，这里存**更严格**的那一侧（解析后） */
	publishedAfter?: string;
	publishedBefore?: string;
	/** 从 query 剥离的语言限定（只有部分引擎支持） */
	lang: string[];
	/** 合并时的冲突与无法解析的操作符，由路由层转成 notes */
	conflicts: string[];
	/** 给了但解析不出域名的原始值（必须由 preflight 拒绝，不能静默降级） */
	droppedDomains: string[];
}

/**
 * 入参 → canonical。纯函数，只做与引擎无关的规整：
 * trim、limit 取整、域名归一化去重、省略空值。
 */
export function toCanonical(input: CanonicalInput, now: Date = new Date()): CanonicalQuery {
	const parsed = parseQueryOperators(input.query, now);

	const includeParsed = parseDomainsTracked(input.include_domains);
	const excludeParsed = parseDomainsTracked(input.exclude_domains);
	const includeDomains = mergeDomains(includeParsed.specs, parsed.operators.siteInclude);
	const excludeDomains = mergeDomains(excludeParsed.specs, parsed.operators.siteExclude);

	const canonical: CanonicalQuery = {
		query: parsed.query,
		limit: Math.max(1, Math.trunc(input.limit)),
		includeDomains,
		excludeDomains,
		lang: parsed.operators.lang,
		conflicts: parsed.operators.conflicts.map((c) => c.detail),
		droppedDomains: [...includeParsed.dropped, ...excludeParsed.dropped],
	};

	// 时间窗：字段优先，但两者都在时取**更严格**的一侧（交集），并记录冲突
	const after = tighterBound(input.published_after, parsed.operators.after, "after", now);
	const before = tighterBound(input.published_before, parsed.operators.before, "before", now);
	if (after.value) canonical.publishedAfter = after.value;
	if (before.value) canonical.publishedBefore = before.value;
	if (after.conflict) canonical.conflicts.push(after.conflict);
	if (before.conflict) canonical.conflicts.push(before.conflict);

	return canonical;
}

/** 域名取并集（都是"限定"语义，并集不会误删）。 */
function mergeDomains(fromFields: DomainSpec[], fromOperators: DomainSpec[]): DomainSpec[] {
	const seen = new Set<string>();
	const merged: DomainSpec[] = [];
	for (const spec of [...fromFields, ...fromOperators]) {
		const key = serializeDomain(spec);
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(spec);
	}
	return merged;
}

/**
 * 时间窗合并：字段与操作符都给值时取更严格的一侧。
 *
 * `after` 取更晚的（窗口更窄）、`before` 取更早的；比较前先解析成绝对时间，
 * 因此结果是解析后的日期字符串（`resolveDateBound` 接受 ISO，下游无感）。
 * 无法解析的一侧视为未给出，并记一条冲突供路由层上报。
 */
function tighterBound(
	fromField: string | undefined,
	fromOperator: string | undefined,
	side: "after" | "before",
	now: Date,
): { value?: string; conflict?: string } {
	if (fromField && fromOperator) {
		const a = resolveDateBound(fromField, now)?.date;
		const b = resolveDateBound(fromOperator, now)?.date;
		if (a && b) {
			const tighter = side === "after" ? (a > b ? a : b) : a < b ? a : b;
			return {
				value: tighter,
				conflict: `published_${side} given both as a parameter (${fromField}) and as an operator (${fromOperator}); kept the tighter one (${tighter})`,
			};
		}
	}
	// 字段存在但解析不出来时，**不能**把它当作"已给出"而覆盖掉合法的操作符
	const fieldUsable = fromField ? resolveDateBound(fromField, now) !== null : false;
	if (!fieldUsable && fromOperator) {
		return {
			value: fromOperator,
			...(fromField
				? { conflict: `published_${side} parameter (${fromField}) could not be parsed; the operator value (${fromOperator}) was used instead` }
				: {}),
		};
	}
	const value = fromField ?? fromOperator;
	if (!value) return {};
	return { value };
}
