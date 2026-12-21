/**
 * 日期边界的解析 —— canonical 文法的唯一实现（见 docs/design/01 §4.4）。
 *
 * 为什么必须有这一层：**Pi 的 system prompt 不注入当天日期**，所以不能要求模型
 * 给绝对日期（"最近一周"会逼它编造）。相对简写 `7d` 由**我们的时钟**解析。
 *
 * 为什么引擎侧统一换成日期串：四家的接受格式不同（Tavily 只要 YYYY-MM-DD、
 * Exa 要 ISO、Keenable 两者都行）。在契约层一次性收敛，引擎侧就只剩"塞进字段"。
 *
 * 时钟由参数注入（未注入时使用当前时间），可离线单测。
 */

/** 相对简写：`7d` / `2w` / `12h`（大小写不敏感）。 */
const RELATIVE = /^(\d+)([dhw])$/i;
/** 相对窗口的上限（100 年）：超过它不是"更宽的窗口"，而是输入错误。 */
const MAX_RELATIVE_MS = 36_500 * 86_400_000;

/**
 * 校验并规范化日历日期（UTC）。非法返回 undefined。
 *
 * `Date.parse("2025-02-31")` 会静默滚动成 3 月 3 日；所有接受日期的地方
 * （`resolveDateBound`、`normalize.toIsoTimestamp`）必须共用这一份校验。
 */
export function calendarDate(year: number, month: number, day: number): string | undefined {
	if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return undefined;
	if (month < 1 || month > 12) return undefined;
	const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
	if (day < 1 || day > lastDay) return undefined;
	return `${year.toString().padStart(4, "0")}-${month.toString().padStart(2, "0")}-${day.toString().padStart(2, "0")}`;
}

export interface ResolvedDateBound {
	/** 完整 ISO 8601（UTC），供支持时间戳的引擎使用。 */
	iso: string;
	/** 只到天的 `YYYY-MM-DD`，供只接受日期的引擎使用。 */
	date: string;
	/** 审计用：输入是相对还是绝对。 */
	origin: "relative" | "absolute";
}

/**
 * 解析一个日期边界。
 *
 * 接受：`7d`/`2w`/`12h`、`YYYY`、`YYYY-MM`、`YYYY-MM-DD`、ISO 8601 时间戳。
 * 拒绝（返回 null）：自由文本（`last week`）、`2025/01/01`、非法月日。
 * 拒绝由 schema 的 pattern 先行拦截；这里的 null 分支是给"绕过 schema 的调用方"兜底。
 */
export function resolveDateBound(value: string, now: Date = new Date()): ResolvedDateBound | null {
	const raw = value.trim();
	if (!raw) return null;

	const relative = RELATIVE.exec(raw);
	if (relative) {
		const amount = Number.parseInt(relative[1] as string, 10);
		const unit = (relative[2] as string).toLowerCase();
		const ms = unit === "h" ? amount * 3_600_000 : unit === "d" ? amount * 86_400_000 : amount * 7 * 86_400_000;
		// 溢出会变成 Invalid Date，随后 toISOString() 抛 RangeError（实测可穿过 schema pattern）。
		if (!Number.isSafeInteger(ms) || ms > MAX_RELATIVE_MS) return null;
		const at = new Date(now.getTime() - ms);
		return { iso: at.toISOString(), date: at.toISOString().slice(0, 10), origin: "relative" };
	}

	// 任何以 `YYYY-M-D` 开头的形态（含 `T…Z` / `+08:00` / 空格分隔）先做日历校验：
	// Date.parse 对这些形态同样会静默滚动（审计 W2）。
	const isoPrefix = /^(\d{4})-(\d{1,2})-(\d{1,2})(?=[T ]|$)/.exec(raw);
	if (isoPrefix && !calendarDate(Number(isoPrefix[1]), Number(isoPrefix[2]), Number(isoPrefix[3]))) {
		return null;
	}

	// 纯日期形态必须做**日历校验**：`Date.parse("2025-02-31")` 会静默滚动成 3 月 3 日
	// （实测），于是模型写错日期时时间窗被平移数天且没有任何提示。
	// 同时接受**非零填**形态（`2025-1-5`）：交给 Date.parse 会按本机时区解释，
	// 在 UTC+8 下 `.date` 会变成 01-04（差一天，审计实测）；这里统一按 UTC 构造。
	const dateOnly = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(raw);
	const slashed = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(raw);
	const parts = dateOnly ?? slashed;
	if (parts) {
		const year = Number(parts[1]);
		const month = Number(parts[2]);
		const day = parts[3] === undefined ? 1 : Number(parts[3]);
		const dateOnlyValue = calendarDate(year, month, day);
		if (!dateOnlyValue) return null;
		const iso = new Date(`${dateOnlyValue}T00:00:00.000Z`).toISOString();
		return { iso, date: iso.slice(0, 10), origin: "absolute" };
	}

	// 剩余形态交给 Date.parse（ISO 时间戳等）
	let candidate = raw;

	// 空格分隔的 datetime：Date.parse 对 "YYYY-MM-DD HH:MM:SS" 按**本地时区**解释
	if (/^\d{4}-\d{1,2}-\d{1,2} \d{2}:\d{2}/.test(candidate)) {
		const [datePart, timePart] = candidate.split(" ") as [string, string];
		const [y, m, d] = datePart.split("-") as [string, string, string];
		candidate = `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}T${timePart}`;
	}

	// 无时区的 datetime 显式按 UTC（否则按本机时区解析，同一输入在不同机器上不同）
	if (/^\d{4}-\d{1,2}-\d{1,2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(candidate)) candidate += "Z";

	const ms = Date.parse(candidate);
	if (Number.isNaN(ms)) return null;
	const at = new Date(ms);
	return { iso: at.toISOString(), date: at.toISOString().slice(0, 10), origin: "absolute" };
}
