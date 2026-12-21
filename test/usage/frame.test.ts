import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { CURSOR_MARKER, Input, visibleWidth } from "@earendil-works/pi-tui";

import { FRAME_EXTRA, type FrameStyle, frameUsagePanel } from "../../src/usage/frame.ts";
import type { UsageViewLine } from "../../src/usage/view.ts";

const style: FrameStyle = { border: (s) => s, title: (s) => s, muted: (s) => s, tone: (_tone, s) => s, header: (s) => s, beige: (s) => s };
const inner = 40;
const content: UsageViewLine[] = [
	{ text: "" },
	{ text: "  hello", muted: true },
	{ text: "  [███░░] 已用 3 / 总 10", tone: "ok" },
];

describe("frameUsagePanel", () => {
	test("圆角框：每行宽度 = inner + FRAME_EXTRA，首尾为 ╭/╰，标题居中段含标题", () => {
		const lines = frameUsagePanel(content, { inner, title: "◔ 用量", hint: "HINT", top: 0, viewport: 100 }, style);
		assert.equal(lines.length, content.length + 2);
		for (const line of lines) assert.equal(visibleWidth(line), inner + FRAME_EXTRA);
		assert.ok(lines[0]?.startsWith("╭─ "));
		assert.ok(lines[0]?.includes("◔ 用量"));
		assert.ok(lines[0]?.endsWith("╮"));
		assert.ok(lines.at(-1)?.startsWith("╰─ "));
		assert.ok(lines.at(-1)?.endsWith("╯"));
		assert.ok(lines.at(-1)?.includes("HINT"));
	});

	test("滚动：按 top/viewport 切片，底栏带 位置/总数", () => {
		const lines = frameUsagePanel(content, { inner, title: "t", hint: "HINT", top: 2, viewport: 1 }, style);
		assert.equal(lines.length, 3); // 上边框 + 1 行 + 下边框
		assert.ok(lines[1]?.includes("已用 3"));
		assert.equal(lines[1]?.includes("hello"), false);
		assert.ok(lines.at(-1)?.includes("3-3/3"));
	});

	test("OSC8：带 url 的行包成超链接，可见宽度不变", () => {
		const link = "https://exa.ai/keys";
		const lines = frameUsagePanel([{ text: `  申请：${link}`, url: link }], { inner, title: "t", hint: "H", top: 0, viewport: 10 }, style);
		const body = lines[1] ?? "";
		assert.ok(body.includes(`\x1b]8;;${link}\x1b\\`), "应含 OSC8 打开序列");
		assert.ok(body.includes(link));
		assert.equal(visibleWidth(body), inner + FRAME_EXTRA);
	});

	test("内嵌 Input 的焦点标记经过 frame 后仍保留（支持硬件光标/IME）", () => {
		const input = new Input({ prompt: "  API key  > " });
		input.focused = true;
		input.setValue("abc");
		const lines = frameUsagePanel(
			[{ text: input.render(inner - 2)[0] ?? "" }],
			{ inner, title: "t", hint: "H", top: 0, viewport: 10 },
			style,
		);
		assert.ok(lines[1]?.includes(CURSOR_MARKER));
		assert.equal(visibleWidth(lines[1] ?? ""), inner + FRAME_EXTRA);
	});

	test("OSC8：URL 行被截断时不包（不产出破碎转义）", () => {
		const url = "https://example.com/" + "a".repeat(80);
		const lines = frameUsagePanel([{ text: `  申请：${url}`, url }], { inner: 20, title: "t", hint: "H", top: 0, viewport: 10 }, style);
		assert.equal((lines[1] ?? "").includes("\x1b]8;;"), false);
	});
});