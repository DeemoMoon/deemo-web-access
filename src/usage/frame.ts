/**
 * 用量浮层的**圆角框**渲染（对齐 deemo-style overlay 的样式约定）：
 *   `╭─ 标题 ─…─╮` / `│ 内容 │` / `╰─ 底栏提示 …─╯`
 * 边框 `borderMuted`、标题 `accent`、正文按 `tone`/`muted` 上色；底栏右侧带滚动计数。
 *
 * 本层不做 IO；`style` 由命令层用 `theme.fg` 提供，测试可传恒等函数。
 */

import { hyperlink, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import type { Tone, UsageViewLine } from "./view.ts";

/** 边框额外占位：左边 `│ `（2）+ 右边 ` │`（2）。 */
export const FRAME_EXTRA = 4;

export interface FrameStyle {
	border(text: string): string;
	title(text: string): string;
	muted(text: string): string;
	tone(tone: Tone, text: string): string;
	/** 表头颜色（橙）。 */
	header(text: string): string;
	/** 进度条颜色（米黄）。 */
	beige(text: string): string;
}

export interface FrameOptions {
	/** 内容内宽（不含边框）。 */
	inner: number;
	title: string;
	hint: string;
	/** 内容顶部偏移（滚动）。 */
	top: number;
	/** 可见内容行数。 */
	viewport: number;
}

function fit(text: string, width: number): string {
	const t = truncateToWidth(text, width, "…");
	return t + " ".repeat(Math.max(0, width - visibleWidth(t)));
}

/** 按行的语义选择上色（tone > header > beige > muted > 原样）。 */
function colorize(line: UsageViewLine, text: string, style: FrameStyle): string {
	if (line.tone) return style.tone(line.tone, text);
	if (line.header) return style.header(text);
	if (line.beige) return style.beige(text);
	if (line.muted) return style.muted(text);
	return text;
}

/** 把内容行包成带圆角边框的完整浮层行。 */
export function frameUsagePanel(
	content: readonly UsageViewLine[],
	opts: FrameOptions,
	style: FrameStyle,
): string[] {
	const { inner, title, hint, top, viewport } = opts;
	const total = inner + FRAME_EXTRA;

	// 顶：╭─ 标题 ─…─╮
	const titleFill = Math.max(0, total - visibleWidth(title) - 5);
	const titleLine = `${style.border("╭─")} ${style.title(title)}${style.border(` ${"─".repeat(titleFill)}╮`)}`;

	// 底：╰─ 提示 …─╯（过长先截提示），右侧附滚动计数
	const position = content.length > viewport ? `  ${top + 1}-${Math.min(content.length, top + viewport)}/${content.length}` : "";
	const hintText = truncateToWidth(`${hint}${position}`, Math.max(0, total - 5), "…");
	const bottomFill = Math.max(0, total - visibleWidth(hintText) - 5);
	const bottomLine = `${style.border("╰─")} ${style.muted(hintText)}${style.border(` ${"─".repeat(bottomFill)}╯`)}`;

	// 正文
	const body = content.slice(top, top + viewport).map((line) => {
		let plain = fit(line.text, inner);
		// OSC8 超链接：只在该行可见宽度内完整包含 URL 时才包（避免截断后包出破碎的转义序列）。
		// visibleWidth 会忽略 OSC8 转义，宽度与颜色包裹均不受影响。
		if (line.url && plain.includes(line.url)) {
			plain = plain.replace(line.url, hyperlink(line.url, line.url));
		}
		const colored = colorize(line, plain, style);
		return `${style.border("│")} ${colored} ${style.border("│")}`;
	});

	return [titleLine, ...body, bottomLine];
}
