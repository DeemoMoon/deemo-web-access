/**
 * 呈现层：`SearchOutcome`（或错误状态）→ Pi 工具结果的 `content` + `details`。
 *
 * 从 `tools/web-search.ts` 抽出来的原因不是"文件太长"，而是三条可验证的收益：
 *
 *   1. **六种结果类型变成有类型的判别联合**。以前靠 if/else 的先后顺序表达，还要在
 *      注释里画一张表说明顺序；现在 `switch (result.kind)` 由 TypeScript 穷尽检查，
 *      新增一条路径时编译期就会提醒所有需要处理的地方。
 *   2. **可纯单测**。本文件不做 IO、不读时钟、不依赖 Pi 与 typebox，也不依赖网络，
 *      因此 test/present/render.test.ts 能直接覆盖全部结果类型与预算逻辑。
 *   3. **工具层只留适配**。`execute` 退化成"参数 → SearchInput → 结果对象"，
 *      改 router 策略（选池/阶梯/融合）时这里不用动。
 *
 * 语言边界（见 tools/web-search.ts 文件头 [C6]）：本文件产生的 `content` 与
 * `details` 里会被拼进 content 的字段都是**模型可见文本，必须是英文**；注释保持中文。
 */

import { stripControlChars } from "../contract/normalize.ts";
import type { Hit } from "../contract/types.ts";
import type { SearchOutcome } from "../router/types.ts";
import type { SearchDetailsV1, SearchEngineV1 } from "../contract/search-display.ts";

/** 单条 snippet 的展示上限。归一化层已按语义上限处理过，这里再保证一次幂等。 */
const SNIPPET_MAX = 300;

/**
 * 单次返回的输出预算（字符）。
 *
 * 为什么需要：`limit` 最大 50，一条约 400 字符（300 snippet + 标题/URL/日期/引擎）
 * → 最坏约 20k 字符。搜索结果是指针不是内容，没理由让它吃掉五分之一上下文。
 *
 * 为什么是 8000：约 20 条，是常态 `limit=10` 的两倍，不会误伤正常使用；又能在
 * 模型贪心要 50 条时兜住。纯字符估算（不引 tokenizer），误差 ±20% 不影响判断。
 * 输出预算常量集中在此。
 */
export const OUTPUT_BUDGET_CHARS = 8000;

/**
 * 省略提示的最大长度预留（它要等结果块装完才知道条数，无法提前拼出）。
 *
 * 尾部的**其余**部分（Sources / failed / Degraded）不靠常数预留，而是先拼出来、
 * 按其真实长度扣减预算 —— 固定常数挡不住 6~10 条 Degraded（firecrawl 的
 * `cutString` 就是"先截断再追加提示"以至于仍然超限）。
 */
const OMITTED_NOTICE_RESERVE = 160;

/** `Degraded:` 最多列几条，其余折成 "…and N more"（尾部不该吃掉正文预算）。 */
const DEGRADED_MAX_ITEMS = 8;
/**
 * 单条 degraded 的字符上限。只限条数不限长度时，一个超长的 `engine-warning`
 * （上游原文）就能让 `reserve`（sources+degraded+omitted）逼近甚至超过总预算，
 * 把正文结果全部挤掉（只剩 "N omitted"）。这里按条截断，保证尾部有界。
 */
const DEGRADED_ITEM_MAX = 300;

/**
 * 工具结果的结构化负载（TUI 渲染 / --mode json / structuredContent 共用）。
 *
 * 两条约束：
 *   1. **所有返回路径必须产出同一形状**。Pi 要求同一工具的 `details` 类型在所有
 *      结果（含 `onUpdate` 的中间结果）上一致，否则渲染/持久化会拿到残缺对象。
 *      这就是 `baseDetails()` 存在的原因。
 *   2. `hits[].snippet` 是**已截断的展示值**。content 与 details 保持单一事实源，
 *      同时避免 50 条写进 session 文件。
 */
export type WebSearchDetails = SearchDetailsV1;

/**
 * 六种结果类型的判别联合（`invalid` 与 `error` 刻意分开：前者是输入问题，后者是执行问题）。
 *
 * | kind         | isError | 模型应该怎么做            |
 * |--------------|---------|---------------------------|
 * | ok           | false   | 直接使用                  |
 * | empty        | false   | 换表述 / 放宽过滤         |
 * | all-failed   | true    | 不要原样重试，换手段或告知 |
 * | cancelled    | false   | 不需要重试                |
 * | invalid      | true    | 修正参数后再试            |
 * | error        | true    | 修正参数 / 换手段         |
 */
export type SearchToolResult =
	| { kind: "ok"; outcome: SearchOutcome }
	| { kind: "empty"; outcome: SearchOutcome }
	| { kind: "all-failed"; outcome: SearchOutcome }
	| { kind: "cancelled" }
	| { kind: "invalid"; message: string }
	| { kind: "error"; message: string };

export interface RenderOptions {
	query: string;
	limit: number;
	engines?: SearchEngineV1[];
	elapsedMs?: number;
}

export interface RenderedResult {
	content: string;
	details: WebSearchDetails;
	isError: boolean;
}

/** 把一次搜索的结果分类成判别联合。纯函数，3 行，但它是 isError 的唯一来源。 */
export function classifyOutcome(outcome: SearchOutcome): SearchToolResult {
	if (outcome.hits.length > 0) return { kind: "ok", outcome };
	// [C4] 只有**所有参战引擎都失败**才是错误。只要有一家正常应答（哪怕 0 命中），
	// 真相就是"确实没有结果"，不该告诉模型"别重试"（审计实测：一家超时 + 一家
	// 0 命中曾被判成 all-failed，于是模型不再换措辞）。
	const anyoneAnswered = outcome.enginesUsed.length > 0;
	return outcome.partialFailures.length > 0 && !anyoneAnswered
		? { kind: "all-failed", outcome }
		: { kind: "empty", outcome };
}

/**
 * 折叠空白并按需截断。
 *
 * 归一化层已做过一次（语义上限），这里保留是为让渲染对"外部构造的 details"也鲁棒。
 * 用 `max - 1` 再补 `…` 是为了保证输出长度精确不超过 `max`。
 */
export function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function baseDetails(opts: RenderOptions): WebSearchDetails {
	return {
		version: 1,
		status: "running",
		engines: [],
		resultCount: 0,
		query: stripControlChars(opts.query),
		limit: opts.limit,
		hits: [],
		omitted: 0,
		degraded: [],
		partialFailures: [],
		enginesUsed: [],
		elapsedMs: 0,
	};
}

/** 失败详情：从 outcome 复制"可渲染/可统计"的字段，并把原条数记进 omitted。 */
function detailsFromOutcome(outcome: SearchOutcome, opts: RenderOptions): WebSearchDetails {
	return {
		...baseDetails(opts),
		hits: outcome.hits.map((hit) => ({
			url: stripControlChars(hit.url),
			engines: [...hit.engines],
			...(hit.publishedAt ? { publishedAt: hit.publishedAt } : {}),
			...(hit.publishedAtSource ? { publishedAtSource: hit.publishedAtSource } : {}),
			// 归一化层已清理过；这里再收一道（旧 session / 外部构造的 details 不走归一化）
			title: stripControlChars(hit.title),
			...(hit.snippet ? { snippet: oneLine(stripControlChars(hit.snippet), SNIPPET_MAX) } : {}),
		})),
		omitted: 0,
		degraded: outcome.degraded.map(stripControlChars),
		partialFailures: outcome.partialFailures.map((failure) => ({
			...failure,
			reason: stripControlChars(failure.reason),
		})),
		enginesUsed: outcome.enginesUsed,
		elapsedMs: outcome.elapsedMs,
	};
}

/**
 * 把结果渲染成面向模型的 markdown，并返回被预算挤掉的条数。
 *
 * 为什么返回 `omitted` 而不是就地改：`omitted` 既要用在尾部提示里，又要写回
 * `details`。让它显式流出，调用方就无法忘记回写。
 *
 * 为什么是 markdown 而不是 JSON：约省 40% token（free-search-mcp 的实测结论），
 * 而搜索结果本来就没有需要机器精确解析的结构 —— 需要结构的消费方走 `details`。
 *
 * 输出顺序有意为之：结果块 → Sources/failed → omitted → Degraded。越靠后越是
 * 元信息，模型只读前几行也不影响主要决策。
 */
function formatHits(details: WebSearchDetails): { text: string; omitted: number } {
	// 尾部先拼：预留额度 = 它的真实长度 + 省略提示的上界，正文只能吃剩下的预算。
	const failed = details.partialFailures.map((failure) => `${failure.engine} ${failure.reason}`).join("; ");
	const sourcesLine = `\n\nSources: ${details.enginesUsed.join(", ") || "none"}${failed ? ` (failed: ${failed})` : ""}`;
	const degradedShown = details.degraded
		.slice(0, DEGRADED_MAX_ITEMS)
		.map((note) => (note.length > DEGRADED_ITEM_MAX ? `${note.slice(0, DEGRADED_ITEM_MAX - 1)}…` : note));
	const degradedMore = details.degraded.length - degradedShown.length;
	const degradedLine =
		details.degraded.length > 0
			? `\nDegraded: ${degradedShown.join("; ")}${degradedMore > 0 ? `; …and ${degradedMore} more` : ""}`
			: "";
	const reserve = sourcesLine.length + degradedLine.length + OMITTED_NOTICE_RESERVE;

	const blocks: string[] = [];
	let used = 0;
	let omitted = 0;

	for (let index = 0; index < details.hits.length; index++) {
		const hit = details.hits[index] as Hit;
		const lines = [`${index + 1}. ${hit.title}`, `   ${hit.url}`];
		if (hit.snippet) lines.push(`   ${oneLine(hit.snippet, SNIPPET_MAX)}`);
		if (hit.publishedAt) {
			// 上游估计的日期必须标注：否则模型无法判断"这是事实还是推测"，
			// 而 DESCRIPTION 正在强调 snippet 不可作为权威依据。
			const estimated = hit.publishedAtSource === "estimated" ? " (estimated)" : "";
			lines.push(`   published: ${hit.publishedAt}${estimated}`);
		}
		// engines 是多引擎共识信号：命中同一 URL 的引擎越多通常越可信。
		lines.push(`   engines: ${hit.engines.join(", ")}`);
		const block = lines.join("\n");

		// +5 = 块之间分隔符 "\n\n---\n\n" 的长度，预算判断必须把它算进去。
		if (used + block.length + 5 > OUTPUT_BUDGET_CHARS - reserve) {
			omitted = details.hits.length - blocks.length;
			break;
		}
		blocks.push(block);
		used += block.length + 5;
	}

	let text = blocks.join("\n\n---\n\n");
	text += sourcesLine;

	// 省略提示必须带**替代动作**。只说"被截断"会诱导模型加大 limit，然后被同一个
	// 预算再截一次 —— 原地打转两三轮，比不告诉它更贵。
	if (omitted > 0) {
		text += `\n${omitted} results omitted (output limit). Narrow the query or relax filters instead of raising limit.`;
	}

	// 无降级时整行不输出：保证 Degraded 一旦出现就一定有信息量。
	text += degradedLine;

	// 硬保证：尾部自己就超预算时（理论上不会，Degraded 已折叠到 8 条）也不越界。
	if (text.length > OUTPUT_BUDGET_CHARS) text = `${text.slice(0, OUTPUT_BUDGET_CHARS - 1)}…`;

	return { text, omitted };
}

/**
 * 唯一入口：判别联合 → Pi 工具结果的三要素。
 *
 * 注意 `ok` 分支里的顺序：先渲染才知道挤掉了多少条，再据此裁 `details.hits`。
 * 裁剪而不是全留，是为了让 content 与 details 单一事实源 —— 否则渲染层会显示
 * "50 条"而模型只看到 16 条，两边对不上。
 */
export function renderSearchResult(result: SearchToolResult, opts: RenderOptions): RenderedResult {
	const rendered = renderResultBody(result, opts);
	const outcome = "outcome" in result ? result.outcome : undefined;
	rendered.details.status = result.kind === "cancelled" ? "cancelled" : rendered.isError ? "failed" : "completed";
	rendered.details.resultCount = rendered.details.hits.length;
	rendered.details.engines = displayEngines(opts.engines ?? outcome?.engines ?? []);
	rendered.details.elapsedMs = opts.elapsedMs ?? outcome?.elapsedMs ?? 0;
	if (outcome?.cached) rendered.details.cached = true;
	return rendered;
}

/** 执行中的完整结构；命中只在最终结果交付。 */
export function renderSearchProgress(opts: RenderOptions): WebSearchDetails {
	return { ...baseDetails(opts), engines: displayEngines(opts.engines ?? []), elapsedMs: opts.elapsedMs ?? 0 };
}

function displayEngines(engines: SearchEngineV1[]): SearchEngineV1[] {
	return engines.map((engine) => ({
		id: stripControlChars(engine.id),
		label: stripControlChars(engine.label),
		status: engine.status,
		...(engine.resultCount === undefined ? {} : { resultCount: engine.resultCount }),
		...(engine.elapsedMs === undefined ? {} : { elapsedMs: engine.elapsedMs }),
		...(engine.reason ? { reason: stripControlChars(engine.reason) } : {}),
	}));
}

function renderResultBody(result: SearchToolResult, opts: RenderOptions): RenderedResult {
	switch (result.kind) {
		case "invalid":
			return {
				content: stripControlChars(result.message),
				details: { ...baseDetails(opts), error: stripControlChars(result.message) },
				isError: true,
			};

		case "cancelled":
			// 中止不是错误：用户按 Esc 只是取消，模型不需要重试。
			return {
				content: "Cancelled.",
				details: { ...baseDetails(opts), error: "Cancelled." },
				isError: false,
			};

		case "error":
			return {
				content: stripControlChars(result.message),
				details: { ...baseDetails(opts), error: stripControlChars(result.message) },
				isError: true,
			};

		case "empty": {
			// 「0 结果」不等于"没有线索"：可能是某家正在冷却、某页被本地过滤光了，
			// 或**某家失败了**（其余一家正常应答但 0 命中）。不把这些说出来，模型会
			// 照着"换个说法"白跑几轮（[C5]：不许静默减少信息）。
			const details = detailsFromOutcome(result.outcome, opts);
			const head = "No results. Try different wording, or relax include_domains / published_after.";
			const failed = details.partialFailures
				.map((failure) => `${failure.engine} ${failure.reason}`)
				.join("; ");
			const tail: string[] = [];
			if (failed) tail.push(`(failed: ${failed})`);
			if (details.degraded.length > 0) tail.push(`Degraded: ${details.degraded.join("; ")}`);
			return {
				content: tail.length > 0 ? `${head}\n\n${tail.join("\n")}` : head,
				details,
				isError: false,
			};
		}

		case "all-failed": {
			const details = detailsFromOutcome(result.outcome, opts);
			const reason = details.partialFailures
				.map((failure) => `${failure.engine}: ${failure.reason}`)
				.join("; ");
			return {
				content: `Search failed with no results. Cause: ${reason}\n\nDo not retry the same query; rephrase it, or call web_fetch on a known URL.`,
				details,
				isError: true,
			};
		}

		case "ok": {
			const details = detailsFromOutcome(result.outcome, opts);
			const formatted = formatHits(details);
			if (formatted.omitted > 0) {
				details.hits = details.hits.slice(0, details.hits.length - formatted.omitted);
			}
			details.omitted = formatted.omitted;
			return { content: formatted.text, details, isError: false };
		}
	}
}
