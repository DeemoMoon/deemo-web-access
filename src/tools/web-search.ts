/**
 * `web_search` 工具在 Pi 侧的定义。
 *
 * ============================================================================
 * 一、这个文件负责什么
 * ============================================================================
 * 只做三件事，其它一概不做：
 *
 *   1. 声明对外契约：工具名、description、6 个参数的 JSON Schema。
 *   2. 把模型给的参数整理成 `SearchInput`，调 `runSearch()`（`router/search.ts` 的窄接口）。
 *   3. 把 `SearchOutcome` 交给呈现层，再把三要素交给 Pi：
 *        - `content`  → 给**模型**看的 markdown（会进上下文，按 token 收费）
 *        - `details`  → 给**渲染层/脚本**看的结构化数据（TUI 渲染、--mode json、
 *                       structuredContent、session 文件）
 *        - `isError`  → 只由 `classifyOutcome` 决定（见 [C4]）
 *
 * ============================================================================
 * 二、它明确不负责的事（不要为了「顺手」把下面这些挪进来）
 * ============================================================================
 *   - 引擎选择、fan-out、融合排序、熔断、成本控制  → 属于 router 层（文档 02）
 *   - 参数到各家原生字段的映射、能力协商            → 属于 contract 层（文档 01）
 *   - 归一化（URL / 日期 / snippet / 引擎归因）      → contract/normalize.ts
 *   - 渲染、输出预算、截断提示、isError 判定         → present/search-result.ts
 *     （这三样曾经混在 `execute` 里，导致多条返回路径只能靠注释表格说明）
 *   - 参数校验的宽容处理（"5" → 5、单值 → 数组）    → Pi 在 JSON Schema 校验前已做
 *   - 重试、限流、缓存                             → 属于 search/net 层
 *
 * 判断标准只有一条：**任何具体引擎的名字都不该出现在本文件里**。出现即意味着
 * 分层被破坏了，换 router 策略（选池/阶梯/融合）时就要改这里。
 *
 * 归一化在 `contract/normalize.ts`，渲染与 isError 判定在 `present/search-result.ts`；
 * 本文件不再包含这两类逻辑（曾经混在 execute 里，导致多条返回路径只能靠注释表格说明）。
 *
 * ============================================================================
 * 三、这个文件承载的契约是不变量（改动前先读）
 * ============================================================================
 *   [C1] 6 个参数的名字/类型/语义已冻结，只能**新增可选字段**，不能删改
 *        （见 docs/design/01-contract-layer.md §1.2）。破坏性改动的替代方案：
 *        新增字段 + 老字段标 deprecated，而不是原地改语义。
 *   [C2] description 里每一句都必须有实现兜底。描述承诺了不存在的行为（早期版
 *        本写过 "truncated to a token budget" 但没有预算、写过 after:/before:
 *        但解析器还没实现）比描述写得少更糟：模型会围绕一个假能力做决策。
 *   [C3] 描述/提示词里不得出现**针对某个模型**的措辞。模型会换代、子代理可能
 *        跑在别的模型上，而 Pi 的工具注册表是全局共享的 —— per-model 描述在
 *        架构上无解。凡是"某个模型容易犯的错"，要么写成接口语义（模型无关），
 *        要么写成接口语义，不要塞进 prompt。
 *   [C4] 「0 结果」不是错误；只有**所有引擎都失败**才是 `isError`。
 *        模型看到 error 会重试，把"确实没有"错报成"执行失败"会诱发无意义的重试。
 *   [C5] 输出必须自我描述：截断要报条数、降级要报原因、过滤被放宽要报出来。
 *        静默减少信息 = 让模型基于残缺结果下结论。（同 contract 层的不变量 I2）
 *   [C6] **语言边界：模型可见 = 英文；开发者注释与 TUI 显示 = 中文。**
 *        模型可见的包括：DESCRIPTION / promptSnippet / promptGuidelines / 全部参数
 *        description / execute 返回的 content 文本 / details 里会被拼进 content 的
 *        字段（degraded、partialFailures.reason）。
 *        理由有三条，缺一条都不足以支撑「必须单一语言」：
 *          1. 整条上下文是英文（Pi 的 system prompt、参数名、操作符语法），参数描述
 *             是链上唯一的非英文段，属于"不一致的那个"；
 *          2. 术语会漂移：DESCRIPTION 写 "narrow the query"、参数写「缩小 query」、
 *             上游又写「已改为本地过滤」，三处各自演化后无法用 diff 或测试发现
 *             它们已经不同义；
 *          3. **上游产的字符串也会被拼进 content**（`contract/notes.ts` 的结构化
 *             note 经 `router/outcome.ts` 渲染，adapter 的 partialFailures.reason）。
 *             只翻译本文件 = 英文外壳 + 中文内脏，比全中文
 *             更糟。所以这条规则必须在**字符串的生产者**那一侧执行。
 *        要改语言就整体切换，不允许逐句混排。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { parseStringifiedArrays } from "./argument-coercion.ts";
import { assertSurfaceBudget } from "./surface-budget.ts";
import {
	classifyOutcome,
	oneLine,
	type SearchToolResult,
	renderSearchProgress,
	renderSearchResult,
} from "../present/search-result.ts";
import { toCanonical } from "../contract/canonical.ts";
import { preflightSearch } from "../contract/preflight.ts";
import { stripOperators } from "../contract/parseQueryOperators.ts";
import { runSearch } from "../router/search.ts";
import type { SearchOutcome } from "../router/types.ts";
import type { SearchEngineV1 } from "../contract/search-display.ts";
import { isSearchDetailsV1, searchDisplayText } from "../present/search-display.ts";

/** 模型不传 `limit` 时的条数。与 schema 的 `default` 必须保持一致。 */
const DEFAULT_LIMIT = 10;

/**
 * 日期窗口参数的 canonical 文法（`published_after` / `published_before` 共用）。
 *
 * 设计要点：**描述里描述的必须是我们自己的格式，不能是各引擎接受的格式并集。**
 *   - 相对简写 `7d` / `2w` / `12h`：由**我们的时钟**解析。这不是可有可无的便利 ——
 *     Pi 的 system prompt 实测**不注入当天日期**（sections 只有 preamble / tools /
 *     rules / docs / cwd），要求模型给绝对日期等于逼它编造。
 *   - 绝对日期 `YYYY-MM-DD`：用于"2025 年的文档"这类**不依赖今天**的意图。
 *   - 容忍但**不宣传**：`YYYY`、`YYYY-MM`（模型高频自然输出）。
 *     沿用本项目的「实现宽容、文档节制」：解析器接受，描述不提。
 *   - **明确拒绝**：ISO 8601 时间戳、`2025/01/01`、`last week` 这类自由文本。
 *     拒绝 ISO 是因为时区歧义（`2025-01-01T00:00:00+08:00` 属于哪一天？）而
 *     「发布时间过滤」根本没有亚日粒度需求 —— 接受了只会制造 off-by-one-day。
 *     注意"拒绝"必须在 schema 层发生（pattern 覆盖），而不是解析器悄悄忽略。
 *
 * [关键] 这个 pattern 必须 **⊆** `contract/timeWindow.ts` 的 `resolveDateBound()` 接受的集合
 * （当前确实更窄：解析器还接受 ISO 时间戳与斜杠日期，但描述不宣传它们）：
 *   pattern 比解析器宽 → 参数被静默忽略（最坏的一类 bug）；
 *   pattern 比解析器窄 → 模型在校验层被拒，白跑一轮。
 *
 * 边界语义（各引擎不一致，见 docs/design/01 §4.4）：
 *   published_after:  X → 发布时间 >= X 00:00:00Z
 *   published_before: X → 当前实现直接下推 X 当天（未做 +1 天调整）
 */
const DATE_BOUND_PATTERN = "^(?:\\d+[dhwDHW]|\\d{4}(?:-\\d{2}(?:-\\d{2})?)?)$";

// 只保留返回范围、截断对策和原文核实指引；过滤语法放在参数说明里。
const DESCRIPTION =
	"Search the web for sources. Returns titles and URLs with optional snippets and publication dates, not full pages. No pagination. If results are truncated, narrow the query instead of raising limit. Use web_fetch to read known URLs and verify numbers, dates, and API signatures before citing them.";

/**
 * 6 个参数 —— 已冻结的对外契约（[C1]）。
 *
 * 设计取舍：
 *   - **全部平铺，不嵌套**。`{ site: { include, exclude } }` 更"整洁"，但模型的
 *     嵌套缩进/键名出错率明显更高，而平铺省下的几个 token 毫无价值。
 *   - **不出现 engine 参数**。引擎选择由 router 依据配额/健康/成本决定；模型既
 *     不知道某家是否配了 key，也不知道它是不是刚被熔断。给模型这个旋钮只会让
 *     它猜，并产生"我指定了但你没用"的静默失真。
 *   - **不出现 topic / content / freshness**。前两个在 4 家里的可下推率过低
 *     （7 个 topic 值里 4 个只有 1/4 支持，2 个根本没有引擎支持），正文归
 *     web_fetch；freshness 是 `published_after` 的子集，会引入非法组合。
 *   - **description 写的是语义，不是字段名**（"只在这些站点内搜索"而不是
 *     "includeDomains 数组"），因为模型读的是意图映射。
 */
const PARAMS = Type.Object({
	query: Type.String({
		minLength: 1,
		maxLength: 512,
		// 只指路，不列目录。三条理由：
		//   1. **两条通道并存本身就是坑**：同时宣传 site:/after: 和参数，模型会挑更顺手
		//      的那条（通常是往 query 里写日期词），而 date-in-query 会污染关键词匹配。
		//      文档只推一条通道（参数），解析器保持宽容即可 —— 实现宽容、文档节制。
		//   2. 操作符目录里 `lang:` 只有 DeepSeek 原生支持，其他三家直接 drop；写在
		//      描述里等于承诺一个静默失效的能力（违反 [C2]）。
		//   3. 目录越长越接近"filter language 文档"，而模型的真实需求只有一句：
		//      "关键词放这里，结构化约束放参数"。
		// 注：操作符解析（site:/after:/before:/lang:）**已实现**（contract/parseQueryOperators.ts）：
		// 令牌会被剥离并折进 canonical 字段，再由各家 manifest 决定走原生参数还是写回 query。
		// 描述里仍不宣传它们 —— 两条通道同时宣传会诱发"把日期写进 query"的污染，
		// 且文档只推一条通道（参数）就够用。
		description: "Search terms. Use separate parameters for domain and date filters.",
	}),
	limit: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 50,
			default: DEFAULT_LIMIT,
			// 只写字段语义。**不写**引擎上限（模型不知道会走哪家，数字无法映射到动作），
			// 也**不写**"可能更少"——那是机制预告，属于运行时报告：
			//   - 被 clamp          → degraded: "limit clamped to 20 (tavily cap)"
			//   - 被输出预算挤掉     → content 里的 "N results omitted (output limit)"
			// 常驻描述里写机制有两个坏处：稀释真正的信号；并且会与实现漂移。
			description: `Maximum results to return (default: ${DEFAULT_LIMIT}).`,
		}),
	),
	include_domains: Type.Optional(
		Type.Array(Type.String(), {
			// 上限 10：Tavily 300 / Exa 1200 / Keenable 1，canonical 取务实值。
			// 不设限会让模型塞几十个域名，既涨 token 又容易被上游拒绝。
			maxItems: 10,
			// 不引用 site: 操作符：操作符通道已从文档面撤下（见 query.description 的注释）。
			// 合并规则（并集）由 contract/parseQueryOperators.ts + canonical 的 mergeDomains
			// 执行；模型不需要知道它，只需要知道"限定放参数里"。
			description: "Restrict results to these sites or domains.",
		}),
	),
	exclude_domains: Type.Optional(
		Type.Array(Type.String(), {
			maxItems: 10,
			description: "Exclude these sites or domains.",
		}),
	),
	published_after: Type.Optional(
		Type.String({
			// 值域只写我们的 canonical 两种：相对简写（由我们的时钟解析，不依赖模型知道
			// 今天）+ 绝对日期。**不列各引擎接受的格式并集** —— 那会让描述与"接了哪几家
			// 引擎"耦合，且漏改时新格式永远不会被用到。
			// 同一份文法与解析器（contract/timeWindow.ts 的 resolveDateBound）也被 query
			// 里的 after:/before: 操作符共用，否则同一语义在两条通道上会得到不同结果。
			// pattern 必须 ⊆ 解析器接受的集合（当前更窄，安全方向）：
			//   比解析器宽 → 参数通过校验却被解析器忽略（静默失效，最坏）；
			//   比解析器窄 → 模型在校验层被拒，白跑一轮（可见、可修）。
			pattern: DATE_BOUND_PATTERN,
			description: "Earliest publication date: YYYY-MM-DD or a relative value such as 7d, 2w, or 12h.",
		}),
	),
	published_before: Type.Optional(
		Type.String({
			pattern: DATE_BOUND_PATTERN,
			description: "Latest publication date. Same formats as published_after.",
		}),
	),
});

/**
 * 注册 `web_search`。
 *
 * 注册期的元数据各有用途，不要留空：
 *   - `label`：TUI 与 HTML 导出里的名字（模型看不到）
 *   - `promptSnippet`：进系统提示 `<tools>` 段的一行摘要；省略则不出现
 *   - `promptGuidelines`：进 `<rules>` 段。**Pi 会把这些条目平铺、不加工具名前缀**，
 *     所以每条都必须自己点名工具，不能写 "use this tool when…"
 *   - `annotations`：MCP 语义的提示位。`readOnlyHint` 让权限类扩展可以直接放行，
 *     不必每次弹确认；`openWorldHint` 如实声明"会访问外部网络"。
 *
 * 不设 `executionMode: "sequential"`：本工具无共享可变状态（熔断/配额在 router
 * 层），并行调用互不影响，让 Pi 默认并行可以省一轮往返。
 */
export function registerWebSearch(pi: ExtensionAPI): void {
	assertSurfaceBudget("web_search", DESCRIPTION, PARAMS);

	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description: DESCRIPTION,
		// 系统提示只列工具索引，调用指引留在 DESCRIPTION，不重复写入全局规则。
		promptSnippet: "Search the web",
		promptGuidelines: [],
		parameters: PARAMS,

		/**
		 * 在 schema 校验前修一类真实输入：部分模型把数组参数当 JSON 字符串发
		 * （`include_domains: "[\"a.com\"]"`）。Pi 会把字符串包成单元素数组，
		 * 于是 `parseDomain` 解析失败 → 站点约束静默失效。见 argument-coercion.ts。
		 */
		prepareArguments(args) {
			return parseStringifiedArrays(args, [
				"include_domains",
				"exclude_domains",
			]) as { query: string; limit?: number; include_domains?: string[]; exclude_domains?: string[]; published_after?: string; published_before?: string };
		},

		annotations: { readOnlyHint: true, openWorldHint: true },

		/**
		 * 执行入口 —— 只做适配：参数 → SearchInput → 判别联合 → 结果对象。
		 *
		 * 所有"加工"都在别处：
		 *   - 归一化（URL / 日期 / snippet / 引擎归因）→ contract/normalize.ts
		 *   - 渲染、输出预算、isError 判定          → present/search-result.ts
		 *
		 * 因此这里剩下的每个决定都需要理由 —— 它是唯一无法纯单测的一段（依赖 Pi 运行时）。
		 */
		async execute(_toolCallId, params, signal, onUpdate) {
			const startedAt = performance.now();
			const query = params.query.trim();
			const limit = params.limit ?? DEFAULT_LIMIT;
			let engines: SearchEngineV1[] = [];
			const options = () => ({ query, limit, engines, elapsedMs: Math.max(0, performance.now() - startedAt) });
			const render = (result: SearchToolResult) => {
				const rendered = renderSearchResult(result, options());
				rendered.details.elapsedMs = Math.max(0, performance.now() - startedAt);
				return rendered;
			};

			// [validation] 归一化与用户侧文案都归这里，而且只归这里：
			//   - schema 的 minLength 挡不住纯空白（`"   "` 长度不为 0），走到上游
			//     只会得到 400，模型拿到的是不可执行的信息；
			//   - router/search.ts::runSearch 里另有一个同名判断，那是**断言**（拦违约的
			//     调用方，错误信息面向开发者），不是这条校验的副本。两处不要合并：
			//     合并到核心层 → 模型文案变成 "web_search failed: ..."；
			//     合并到边界层 → 新增调用路径失去保护。
			// 只剩操作符（例如 `site:a.com`）时，剥离后没有可检索的词 —— 这不是空查询，
			// 但结果一定是空的，必须给出可执行的提示而不是让上游返回 0 条。
			if (query && !stripOperators(query)) {
				const rendered = render({
					kind: "invalid",
					message: 'query contains only operators. Add search keywords, e.g. "react 19 release notes site:react.dev".',
				});
				return {
					content: [{ type: "text" as const, text: rendered.content }],
					details: rendered.details,
					isError: true,
				};
			}

			// 跨字段矛盾：一次说清所有问题 + 每条给出 fix，且**一次调用都不发**。
			// 注意：runSearch 里还会再 preflight 一遍——那不是重复劳动，是**防御性断言**
			// （拦绕过工具层的调用方）；本处唯一目的是产出**面向模型**的可执行文案
			// （Invalid request + 逐条 Fix），router 那次抛 PreflightError 面向开发者。
			if (query) {
				const canonical = toCanonical({
					query,
					limit,
					include_domains: params.include_domains,
					exclude_domains: params.exclude_domains,
					published_after: params.published_after,
					published_before: params.published_before,
				});
				const issues = preflightSearch(canonical);
				if (issues.length > 0) {
					const message = [
						"Invalid request:",
						...issues.map((issue) => `- ${issue.field}: ${issue.reason}\n  Fix: ${issue.fix}`),
					].join("\n");
					const rendered = render({ kind: "invalid", message });
					return {
						content: [{ type: "text" as const, text: rendered.content }],
						details: rendered.details,
						isError: true,
					};
				}
			}

			if (!query) {
				const rendered = render({ kind: "invalid", message: "query is empty." });
				return {
					content: [{ type: "text" as const, text: rendered.content }],
					details: rendered.details,
					isError: true,
				};
			}

			let outcome: SearchOutcome;
			try {
				// `signal` 必须一路传到每个上游 fetch：Esc 之后不取消在飞请求，既浪费
				// 时间也会继续消耗配额（接多引擎后是 N 倍）。
				outcome = await runSearch(
					{
						query,
						limit,
						include_domains: params.include_domains,
						exclude_domains: params.exclude_domains,
						published_after: params.published_after,
						published_before: params.published_before,
					},
					{
						signal,
						onProgress: (snapshot) => {
							engines = snapshot;
							if (!onUpdate) return;
							const details = renderSearchProgress(options());
							return onUpdate({ content: [{ type: "text", text: "Searching the web..." }], details });
						},
					},
				);
				engines = outcome.engines ?? [];
			} catch (error) {
				// 中止不是错误：用户按 Esc 只是取消，模型不需要重试。
				if (error instanceof Error && error.name === "AbortError") {
					const rendered = render({ kind: "cancelled" });
					return {
						content: [{ type: "text" as const, text: rendered.content }],
						details: rendered.details,
					};
				}
				// 走到这里是编程错误或未预期异常（正常的上游失败由 adapters 产出、
				// runAll 归入 lane，不会抛）。message 原样交给模型，方便定位。
				const message = error instanceof Error ? error.message : String(error);
				const rendered = render({ kind: "error", message: `web_search failed: ${message}` });
				return {
					content: [{ type: "text" as const, text: rendered.content }],
					details: rendered.details,
					isError: true,
				};
			}

			// isError 的唯一来源是 classifyOutcome：0 结果里"引擎正常"与"全部失败"
			// 必须分开，否则模型会把"确实没有"当成"执行失败"而重试。
			const rendered = render(classifyOutcome(outcome));
			return {
				content: [{ type: "text" as const, text: rendered.content }],
				details: rendered.details,
				...(rendered.isError ? { isError: true as const } : {}),
			};
		},

		renderCall(args, theme) {
			let text = theme.fg("toolTitle", theme.bold("web_search "));
			text += theme.fg("accent", `"${oneLine(args.query ?? "", 80)}"`);
			const extras: string[] = [];
			if (args.limit !== undefined) extras.push(`limit=${args.limit}`);
			if (args.include_domains?.length) extras.push(`in=${args.include_domains.length}`);
			if (args.exclude_domains?.length) extras.push(`out=${args.exclude_domains.length}`);
			if (args.published_after) extras.push(`after=${args.published_after}`);
			if (args.published_before) extras.push(`before=${args.published_before}`);
			if (extras.length > 0) text += " " + theme.fg("dim", extras.join(" "));
			return new Text(text, 0, 0);
		},

		/**
		 * 渲染结果块（TUI）。
		 *
		 * 默认只显示 3 条标题 + URL：TUI 里展示完整 10 条会把人淹没，而这个列表的
		 * 作用是"确认搜对了方向"。`expanded`（用户展开）时才全量。
		 *
		 * 不用 `context.state`：本工具没有跨渲染需要保留的状态（对比 todo 那类工具
		 * 才需要）。无状态渲染器更简单，也不受 Pi 的重渲染时序影响。
		 */
		renderResult(result, { expanded, isPartial }, theme, context) {
			const fallback = () => new Text(result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n"), 0, 0);
			if (isSearchDetailsV1(result.details)) {
				const color = context.isError ? "error" : result.details.status === "running" ? "warning" : "muted";
				return new Text(theme.fg(color, searchDisplayText(result.details, expanded)), 0, 0);
			}
			// 未知/损坏的版本数据不按 v1 猜测；旧版无 version 的记录仍走原有布局。
			if (result.details && typeof result.details === "object" && "version" in result.details) {
				return fallback();
			}
			if (isPartial) {
				return new Text(theme.fg("warning", "搜索中…"), 0, 0);
			}

			// 旧记录补齐仅供校验的 v1 字段，复用同一结构校验；不发布这份副本。
			// 合法旧记录沿用原布局，其余数据（含缺失/不完整 details）回退正文。
			const legacy = result.details;
			const details = legacy && typeof legacy === "object" && !Array.isArray(legacy) && "hits" in legacy && Array.isArray(legacy.hits)
				? { ...legacy, version: 1, status: "completed", engines: [], resultCount: legacy.hits.length }
				: undefined;
			if (!isSearchDetailsV1(details)) return fallback();

			// 取消用 muted、真正的错误用 error：前者是用户主动行为，不该标红。
			if (details.error) {
				const color = context.isError ? "error" : "muted";
				return new Text(theme.fg(color, details.error), 0, 0);
			}

			if (details.hits.length === 0) {
				const reason = details.partialFailures.map((failure) => failure.reason).join("；");
				return new Text(theme.fg("dim", reason ? `失败：${reason}` : "无结果"), 0, 0);
			}

			const shown = expanded ? details.hits.length : Math.min(3, details.hits.length);
			let text = theme.fg(
				"success",
				`✓ ${details.hits.length} 条结果`,
			);
			text += theme.fg("dim", ` · ${details.enginesUsed.join(", ") || "?"} · ${details.elapsedMs}ms`);

			for (const hit of details.hits.slice(0, shown)) {
				text += `\n${theme.fg("muted", hit.title)}`;
				text += `\n  ${theme.fg("dim", hit.url)}`;
			}
			if (shown < details.hits.length) {
				text += `\n${theme.fg("dim", `… 还有 ${details.hits.length - shown} 条`)}`;
			}
			if (details.degraded.length > 0) {
				text += `\n${theme.fg("warning", `降级：${details.degraded.join("；")}`)}`;
			}
			// 与「还有 N 条」区分：那是"没展开"，这是"根本没返回给模型"。
			if (details.omitted > 0) {
				text += `\n${theme.fg("dim", `已省略 ${details.omitted} 条（输出上限）`)}`;
			}
			return new Text(text, 0, 0);
		},
	});
}
