/**
 * 查询操作符解析：把 query 里的 `site:` / `-site:` / `after:` / `before:` / `lang:`
 * 剥离出来，交给 canonical 字段。
 *
 * 为什么必须有这一层（而不是让各家自己解析）：
 *   - 只有**剥离**之后，`site:` 才能变成"所有引擎都懂的约束"——DeepSeek 会由
 *     `compile` 的 `query-syntax` 分支重新写回 query，其余三家走原生字段；
 *   - 不剥离的话，`site:a.com` 在 Tavily/Exa 眼里就是两个普通词，会污染关键词匹配。
 *
 * 文法（大小写不敏感；引号内的内容不解析）：
 *   `site:a.com` / `site:*.a.com` / `-site:a.com`
 *   `after:2025` / `after:2025-01` / `after:2025-01-01` / `after:7d`
 *   `before:...`（同 after）
 *   `lang:zh` / `lang:zh,en`
 *   `"精确短语"`、`-词` 留在 query 里（各家对它们的支持差异太大，剥离反而丢信息）
 *
 * 纯函数，不读时钟（时间窗的解析在 `timeWindow.ts`，比较时才注入 now）。
 */

import { type DomainSpec, parseDomain, serializeDomain } from "./domains.ts";
import { resolveDateBound } from "./timeWindow.ts";

export interface ParsedOperators {
	siteInclude: DomainSpec[];
	siteExclude: DomainSpec[];
	/** 原始字符串（相对简写保留给下游按目标引擎解析） */
	after?: string;
	before?: string;
	lang: string[];
	/** 字段与操作符冲突、或无法解析的操作符，供上层写进 notes */
	conflicts: Array<{ kind: "time" | "domain" | "unparsed"; detail: string }>;
}

export interface ParsedQuery {
	/** 已剥离操作符、折叠空白的 query */
	query: string;
	operators: ParsedOperators;
}

const SITE_INCLUDE = /^site:(.+)$/i;
const SITE_EXCLUDE = /^-site:(.+)$/i;
const AFTER = /^after:(.+)$/i;
const BEFORE = /^before:(.+)$/i;
const LANG = /^lang:([a-z]{2}(?:-[a-z]{2})?(?:,[a-z]{2}(?:-[a-z]{2})?)*)$/i;

/** 按空白切词，但保留引号内的内容（引号里的 `site:` 不是操作符）。 */
function tokenize(raw: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;

	for (const char of raw) {
		if (quote) {
			current += char;
			if (char === quote) quote = null;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			current += char;
			continue;
		}
		if (/\s/.test(char)) {
			if (current) tokens.push(current);
			current = "";
			continue;
		}
		current += char;
	}
	if (current) tokens.push(current);
	return tokens;
}

export function parseQueryOperators(raw: string, now: Date = new Date()): ParsedQuery {
	const operators: ParsedOperators = { siteInclude: [], siteExclude: [], lang: [], conflicts: [] };
	const kept: string[] = [];
	const seenInclude = new Set<string>();
	const seenExclude = new Set<string>();

	for (const token of tokenize(raw)) {
		let match: RegExpExecArray | null;

		if ((match = SITE_EXCLUDE.exec(token))) {
			const spec = parseDomain(match[1] as string);
			if (spec) {
				const key = serializeDomain(spec);
				if (!seenExclude.has(key)) {
					seenExclude.add(key);
					operators.siteExclude.push(spec);
				}
				continue;
			}
			// 认得是操作符但值不合法：**留在 query 里**并记冲突 —— 静默丢掉的后果是
			// 约束凭空消失，而保留至少让上游看到同样的文本（行为与解析前一致）。
			operators.conflicts.push({ kind: "domain", detail: `unparsable -site:${match[1]}` });
			kept.push(token);
			continue;
		}

		if ((match = SITE_INCLUDE.exec(token))) {
			const spec = parseDomain(match[1] as string);
			if (spec) {
				const key = serializeDomain(spec);
				if (!seenInclude.has(key)) {
					seenInclude.add(key);
					operators.siteInclude.push(spec);
				}
				continue;
			}
			operators.conflicts.push({ kind: "domain", detail: `unparsable site:${match[1]}` });
			kept.push(token);
			continue;
		}

		if ((match = AFTER.exec(token))) {
			const value = match[1] as string;
			if (resolveDateBound(value, now)) {
				operators.after = value;
			} else {
				operators.conflicts.push({ kind: "unparsed", detail: `unparsable after:${value}` });
				kept.push(token);
			}
			continue;
		}

		if ((match = BEFORE.exec(token))) {
			const value = match[1] as string;
			if (resolveDateBound(value, now)) {
				operators.before = value;
			} else {
				operators.conflicts.push({ kind: "unparsed", detail: `unparsable before:${value}` });
				kept.push(token);
			}
			continue;
		}

		if ((match = LANG.exec(token))) {
			for (const code of (match[1] as string).toLowerCase().split(",")) {
				if (!operators.lang.includes(code)) operators.lang.push(code);
			}
			continue;
		}

		kept.push(token);
	}

	return { query: kept.join(" ").trim(), operators };
}

/** 只需要"剥离后的 query"时的便捷入口（工具层做空查询判定用）。 */
export function stripOperators(raw: string, now?: Date): string {
	return parseQueryOperators(raw, now).query;
}
