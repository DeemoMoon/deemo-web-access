/**
 * 预检：**在花任何一次调用之前**，把跨字段矛盾一次性收集成可执行的修复建议。
 *
 * 为什么需要单独一层（现有两处校验都覆盖不到）：
 *   - 工具层只校验单个字段（空 query、只剩操作符）；
 *   - `compile` 的 `constraints` 只看**单个引擎**能不能服务本次请求。
 *   两者都看不见字段之间的矛盾，而矛盾的后果是"花钱换回一个误导性结果"：
 *
 *   1. 倒置时间窗（`published_after` 晚于 `published_before`）
 *      → Tavily 的 wrapper 会抛 `startDate must not be after endDate`，
 *        被分类成软错误 → 表现为"引擎故障"、还污染健康度。
 *   2. 同一域名既 include 又 exclude
 *      → 两边都发下去，结果必然为空，而模型看到的是「换个说法再试」。
 *   3. 域名解析不出来（`"not a domain"`）
 *      → 被静默丢弃，于是"限定"根本没生效，模型拿回全站结果。
 *
 * 刻意不做：引擎能力判断（`compile`）、重试/熔断（router）、替用户猜意图。
 */

import type { CanonicalQuery } from "./canonical.ts";
import { serializeDomain } from "./domains.ts";
import { resolveDateBound } from "./timeWindow.ts";

export interface PreflightIssue {
	/** 出问题的字段（面向模型的名字，不是内部字段名） */
	field: string;
	reason: string;
	/** 可执行的修复建议 */
	fix: string;
}

/** 供路由层在"调用方绕过工具层"时使用（防御性）。 */
export class PreflightError extends Error {
	readonly issues: PreflightIssue[];

	constructor(issues: PreflightIssue[]) {
		super(`preflight rejected the request: ${issues.map((i) => `${i.reason} (${i.fix})`).join("; ")}`);
		this.name = "PreflightError";
		this.issues = issues;
	}
}

/**
 * 纯函数。`now` 注入是为了让相对时间窗（`7d`）的比较可测。
 */
export function preflightSearch(canonical: CanonicalQuery, opts: { now?: Date } = {}): PreflightIssue[] {
	const issues: PreflightIssue[] = [];
	const now = opts.now ?? new Date();

	// 1) 时间窗倒置
	const after = canonical.publishedAfter ? resolveDateBound(canonical.publishedAfter, now)?.date : undefined;
	const before = canonical.publishedBefore ? resolveDateBound(canonical.publishedBefore, now)?.date : undefined;
	if (after && before && after > before) {
		issues.push({
			field: "published_after",
			reason: `published_after (${after}) is later than published_before (${before})`,
			fix: "swap the two dates, or widen the window",
		});
	}

	// 1b) 时间窗无法解析：schema 的 pattern 只管形状，挡不住非法日历日期（`2025-02-31`）
	//     与超大相对量（`99999999999d`）—— 解析器会拒绝它们。放过去等于"参数通过校验却被
	//     静默忽略"（tools/web-search.ts 里 [关键] 注释点名的最坏一类 bug：请求照发、
	//     只是不带时间过滤）。所以在这里拒绝，一次调用都不发。
	for (const side of ["after", "before"] as const) {
		const raw = side === "after" ? canonical.publishedAfter : canonical.publishedBefore;
		if (raw === undefined) continue;
		if (resolveDateBound(raw, now)) continue;
		// 回显截断：schema 的 `\d+[dhw]` 没有长度上限，超长值不该整段进模型上下文。
		const shown = raw.length > 40 ? `${raw.slice(0, 40)}…` : raw;
		issues.push({
			field: `published_${side}`,
			reason: `published_${side} ("${shown}") is not a valid date`,
			fix: 'use a relative window like "7d" / "2w" / "12h", or an absolute date "YYYY-MM-DD"',
		});
	}

	// 2) 同一域名既 include 又 exclude（含"include 的子域被 exclude 的父域覆盖"）
	for (const include of canonical.includeDomains) {
		for (const exclude of canonical.excludeDomains) {
			if (!isFullyExcluded(include, exclude)) continue;
			issues.push({
				field: "include_domains",
				reason: `${serializeDomain(include)} is both included and excluded (by ${serializeDomain(exclude)})`,
				fix: `remove ${serializeDomain(include)} from include_domains or from exclude_domains`,
			});
		}
	}

	// 3) 给了域名但一个都解析不出来 —— 约束会静默失效
	if (canonical.droppedDomains.length > 0) {
		const sample = canonical.droppedDomains.slice(0, 3).join(", ");
		issues.push({
			field: "include_domains / exclude_domains",
			reason: `${canonical.droppedDomains.length} domain entr(ies) could not be parsed: ${sample}`,
			fix: "use plain hosts like example.com, example.com/docs or *.example.com",
		});
	}

	return issues;
}

/**
 * include 是否被 exclude **完全覆盖**（只有这种情况才必然为空）。
 *
 * 关键区分：`include a.com` + `exclude a.com/blog` **不是**矛盾 —— a.com 里
 * 除了 /blog 还有别的页面。审计实测：旧实现只比 host，把这种合法组合直接拒了。
 */
function isFullyExcluded(
	include: { host: string; path: string | null },
	exclude: { host: string; path: string | null },
): boolean {
	const hostCovered =
		include.host === exclude.host ||
		include.host.endsWith(`.${exclude.host}`) ||
		(include.host.startsWith("*.") && include.host.slice(2) === exclude.host);
	if (!hostCovered) return false;
	// exclude 没限路径 → 整站被排除
	if (!exclude.path) return true;
	// exclude 限了路径 → 只有 include 的路径落在其中才算完全覆盖
	if (!include.path) return false;
	const inc = include.path.toLowerCase();
	const exc = exclude.path.toLowerCase();
	return inc === exc || inc.startsWith(`${exc}/`);
}
