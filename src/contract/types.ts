/**
 * 归一化层的类型 —— 适配器与融合层之间的窄中间态。
 *
 * 为什么要把 `RawHit` 和 `Hit` 分开（见 docs/design/01 §8）：
 *
 *   wire format ──[适配器，逐家]──> RawHit ──[normalizeHits，唯一真源]──> Hit
 *
 *   - **结构性映射**（字段叫什么、嵌在哪层、缺失时谁兜底）只有适配器知道，
 *     所以留在适配器里，一家一份。
 *   - **语义性规则**（URL 归一化、日期转 ISO、snippet 折叠截断、非 http 丢弃、
 *     引擎归因）与引擎无关，必须在 normalizeHits 里只有一份 —— 一旦分散到各适配器，
 *     规则漏一处的后果会延迟到融合期才爆（URL 归一化不一致 → 同一页面被当两条 →
 *     RRF 里占两个位置，共识信号失真），而单引擎阶段永远发现不了。
 *
 * 判据：`RawHit` 必须窄到"不含任何引擎特有字段"。出现 provider 专有字段就说明
 * 结构映射漏做了 —— 中央归一化层无法（也不该）认识它。
 */

/** 日期可信度：结构化字段 vs 上游估计值。 */
export type DateSource = "structured" | "estimated";

/**
 * 失败类别 —— 决定健康度如何记账。
 *
 * 定义在 contract 而不是 router：适配器需要它来分类错误，而分层方向是
 * `router → contract → adapters`，让适配器反过来 import router 会形成事实上的环。
 *
 * `internal` = 本进程的缺陷（编程错误、adapter 与 compile 契约漂移），不是上游抖动：
 * **不计入健康度**（否则一个代码 bug 会把健康引擎熔断），也不该按"可重试"对待。
 * 上游错误只用 hard / rate-limit / soft 三类。
 */
export type FailureKind = "hard" | "rate-limit" | "soft" | "internal";

/** 单个引擎的部分失败（面向模型的原因 + 供健康度记账的类别）。 */
export interface PartialFailure {
	engine: string;
	/** 面向模型的一句话原因（英文，见 tools/web-search.ts [C6]）。 */
	reason: string;
	kind?: FailureKind;
}

/**
 * 一条搜索结果（跨引擎统一形态）。
 *
 * [关键] 没有 `score` 字段。各家原始分（DeepSeek rerankScore 0–3、Tavily
 * relevance 0–1、Exa 语义分、Keenable 相似度）量纲完全不同，混用会把"某家分普遍
 * 偏高"变成系统性偏置。跨引擎唯一可比的信号是**排名**（由数组顺序隐式表达）。
 * 原始分只能进 `debug`，不参与融合。
 */
export interface Hit {
	/** 绝对 URL：已去 fragment、已去跟踪参数。 */
	url: string;
	/** 页面标题；缺失时已回退为 URL。 */
	title: string;
	/** 折叠空白并截断到语义上限的摘要；可能为空。 */
	snippet?: string;
	/** 统一为 ISO 8601（UTC，`toISOString()` 形态）；无法解析则不输出。 */
	publishedAt?: string;
	/**
	 * 日期可信度。`structured` = 上游作为结构化字段给出的日期；
	 * `estimated` = 上游自己推测/估计的（例如 Tavily 的 published_date）。
	 * 时间兜底过滤**只能信任 structured**，否则会用估计值砍掉好结果。
	 */
	publishedAtSource?: DateSource;
	/** 命中该 URL 的引擎 id（共识信号）。单引擎阶段恒为单元素。 */
	engines: string[];
	/** 仅排障用：不参与融合、默认不进 details 序列化。 */
	debug?: { nativeScore?: unknown; publishedRaw?: string };
}

/**
 * 适配器的输出：只做了结构映射，还没有任何跨引擎语义。
 *
 * 与 `Hit` 的差别就是归一化层要负责的那几件事：URL 还没归一化、日期还没转 ISO、
 * snippet 还没折叠截断、还缺 `engines` 归因。
 */
export interface RawHit {
	/** 适配器给出的 URL（可能带 fragment / 跟踪参数 / 非 http 协议）。 */
	url: string;
	/** 原始标题；缺失可省略。 */
	title?: string;
	/** 原始摘要（可能含换行、markdown、超长）。 */
	snippet?: string;
	/** 原始发布时间字符串（各家格式不同）。 */
	publishedAt?: string;
	/** 该日期的可信度；由适配器判断（只有它知道上游字段的语义）。 */
	publishedAtSource?: DateSource;
	/** 引擎自己的相关性分；只用于排障，不进 Hit。 */
	nativeScore?: unknown;
}
