/**
 * 归一化层：适配器输出（`RawHit`）→ 跨引擎统一形态（`Hit`）。
 *
 * 这里是**语义规则的唯一真源**。几条硬约束：
 *
 *   1. 不认识任何 provider：只吃 `(engineId, RawHit[])`，绝不做 `switch (provider)`。
 *      结构映射是适配器的事，本文件碰不到 wire format。
 *   2. 不做排序、不做融合、不算分：跨引擎比较只能用排名，那是路由层的职责。
 *   3. 不做 IO、不读时钟（纯函数）：方便在无 Pi、无网络的条件下单测 —— 这也是
 *      把它从 tool 层抽出来的主要动机。
 *   4. 丢弃而非报错：单条结果不合法（非 http、空 URL）就跳过，由调用方通过
 *      "条数变少"感知。整批失败留给适配器用 `partialFailures` 表达。
 */

import { calendarDate } from "./timeWindow.ts";
import type { Hit, RawHit } from "./types.ts";

/**
 * snippet 的语义上限（字符）。
 *
 * 为什么是 300：搜索结果里的 snippet 是**指针**，作用是让模型判断"这条值不值得
 * 打开"，不是用来回答问题的。Keenable 返回的 snippet 实测约 1000 字符（且是正文
 * 碎片，含 markdown 链接语法），全量塞进上下文既贵又会诱导模型直接引用它。
 * 正文由 fetch 管道负责。
 *
 * 放在归一化层而不是呈现层：这是"什么叫合格的搜索结果"的一部分，与怎么渲染无关。
 */
export const SNIPPET_MAX = 300;

/**
 * 跟踪参数白名单（只删这些，不动其它 query）。
 *
 * 刻意保守：`ref` / `source` / `id` 这类在多站点有真实语义的参数**不删** ——
 * 错误地剥掉会改变目标页面的行为，比留下跟踪参数更糟。
 */
const TRACKING_PARAMS = new Set([
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
	"utm_id",
	"fbclid",
	"gclid",
	"msclkid",
	"mc_cid",
	"mc_eid",
	"igshid",
]);

/**
 * URL 归一化：只保留 http/https，去 fragment，去跟踪参数。
 *
 * 注意这里**不做**"忽略 scheme/www"这类身份归一化 —— 那是去重键（融合期）的事，
 * 两者目的不同：本函数要给出一个"可以打开、可以引用"的 URL，不能改动它指向的资源。
 *
 * @returns 归一化后的绝对 URL；不可用时返回 null（由调用方丢弃该条结果）
 */
export function canonicalizeUrl(raw: string): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;

	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return null;
	}

	if (url.protocol !== "http:" && url.protocol !== "https:") return null;

	url.hash = "";

	if (url.search) {
		const kept: Array<[string, string]> = [];
		for (const [key, value] of url.searchParams) {
			if (!TRACKING_PARAMS.has(key.toLowerCase())) kept.push([key, value]);
		}
		const next = new URLSearchParams(kept).toString();
		url.search = next;
	}

	return url.href;
}

/**
 * 把各家不同格式的发布时间统一成 ISO 8601（UTC）。
 *
 * 支持的输入（实测四家的实际形态）：
 *   - RFC 3339 / ISO：`2024-10-11T02:06:04Z`、`2024-10-11T02:06:04.000+08:00`
 *   - 纯日期：`2024-10-11`
 *   - 空格分隔：`2024-10-11 02:06:04`（部分引擎会给这种）
 *   - 斜杠日期：`2024/10/11`
 *
 * 统一成 `toISOString()` 形态（带毫秒与 Z）是刻意的：下游要按时间窗过滤/排序，
 * 格式不一致就得在每个消费点各写一遍兼容逻辑。无法解析时返回 undefined，
 * 原值由调用方留在 `debug.publishedRaw` 里 —— 静默给出错误日期比不给更危险。
 */
export function toIsoTimestamp(raw: string | undefined): string | undefined {
	if (typeof raw !== "string") return undefined;
	const value = raw.trim();
	if (!value) return undefined;

	// 统一分界符与补零，再决定是否按 UTC 解释。
	// 关键：`Date.parse("2025/01/05 10:00")` / `"2025-1-5 10:00"` 都按**本机时区**解析，
	// 同一输入在不同机器上得到不同时刻（审计实测：UTC+8 下差 8 小时）。
	let normalized = value;
	if (/^\d{4}\/\d{1,2}\/\d{1,2}/.test(normalized)) normalized = normalized.replace(/\//g, "-");

	// 任何以 `YYYY-M-D` 开头的 ISO 形态都先做日历校验：`Date.parse("2025-02-31T10:00:00Z")`
	// 同样会静默滚到 3 月 3 日（审计 W2）。顺手补零，让带时区的形态也能被 Date.parse 接受。
	const datePrefix = /^(\d{4})-(\d{1,2})-(\d{1,2})(?=[T ]|$)/.exec(normalized);
	if (datePrefix) {
		const date = calendarDate(Number(datePrefix[1]), Number(datePrefix[2]), Number(datePrefix[3]));
		if (!date) return undefined;
		normalized = date + normalized.slice(datePrefix[0].length);
	}

	const parts = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?$/.exec(normalized);
	if (parts) {
		const [, year, month, day, time] = parts as unknown as [string, string, string, string, string | undefined];
		// 日历校验必须与 resolveDateBound 共用：Date.parse 会把 2025-02-31 静默滚到 3 月 3 日。
		const date = calendarDate(Number(year), Number(month), Number(day));
		if (!date) return undefined;
		// 只有日期时不加 Z（Date.parse 对 YYYY-MM-DD 本身按 UTC）；带时间则显式 UTC
		normalized = time ? `${date}T${time}Z` : date;
	}

	const ms = Date.parse(normalized);
	if (Number.isNaN(ms)) return undefined;
	return new Date(ms).toISOString();
}


/** 折叠空白（上游 snippet 常带换行与连续空格），并按上限截断。 */
function collapse(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * 去掉 C0/C1 控制字符（含 ESC 与 OSC 的 BEL 终结符）。
 *
 * 为什么必须在归一化层做：`title` / `snippet` 完全由**网页**控制，而 TUI 会把
 * title/url 直接交给终端渲染 —— 一个 `\x1b]52;c;<base64>\x07`（OSC 52）能改写用户
 * 剪贴板，`\x1b[2J` 能清屏。模型可见文本同样不该带这些字节。
 * 只删控制字符（含 `\n`：这些字段本来就要被折叠成一行），不动正文。
 *
 * 幂等；对已经是 `Hit` 形态的值再跑一遍不会改变结果。
 */
export function stripControlChars(value: string): string {
	return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max - 1)}…`;
}

/**
 * 把一家引擎的结果归一化成统一形态。
 *
 * **归一化字段**幂等：对已经是 `Hit` 形态的输入再跑一遍，`url` / `title` /
 * `snippet` / `publishedAt` 完全不变（URL 已归一化、日期已 ISO、snippet 已折叠截断），
 * 因此"重复归一化"不会成为 bug 来源。`engines` 与 `debug` 不在幂等范围内 ——
 * 它们由本次调用重新生成（`debug` 只从 `RawHit` 的原始字段重建）。
 */
export function normalizeHits(
	engine: string,
	raws: readonly RawHit[],
	opts: { maxSnippet?: number } = {},
): Hit[] {
	const maxSnippet = opts.maxSnippet ?? SNIPPET_MAX;
	const hits: Hit[] = [];

	for (const raw of raws) {
		const url = canonicalizeUrl(raw.url);
		if (!url) continue;

		// 先折叠空白（换行 → 空格）再剥控制字符：反序会先删掉 \n，把 `hello\nworld`
		// 拼成 `helloworld`（审计实测）。title 也必须折叠，否则同样会粘词。
		const title = stripControlChars(collapse(raw.title ?? "")) || url;
		const hit: Hit = { url, title, engines: [engine] };

		if (raw.snippet) {
			const snippet = stripControlChars(collapse(raw.snippet));
			if (snippet) hit.snippet = truncate(snippet, maxSnippet);
		}

		const iso = toIsoTimestamp(raw.publishedAt);
		if (iso) {
			hit.publishedAt = iso;
			// 可信度随日期一起流转：下游的时间兜底只看 structured
			if (raw.publishedAtSource) hit.publishedAtSource = raw.publishedAtSource;
		}

		// debug 只装"不进融合、但排障时需要"的东西
		if (raw.nativeScore !== undefined || (raw.publishedAt && !iso)) {
			hit.debug = {};
			if (raw.nativeScore !== undefined) hit.debug.nativeScore = raw.nativeScore;
			if (raw.publishedAt && !iso) hit.debug.publishedRaw = raw.publishedAt;
		}

		hits.push(hit);
	}

	return hits;
}
