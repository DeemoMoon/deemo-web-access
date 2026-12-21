import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
	buildConfigView,
	buildUsageView,
	formatDelta,
	type ConfigRow,
	type UsageRow,
	type UsageViewLine,
} from "../../src/usage/view.ts";

const NOW = 1_700_000_000_000;

function row(over: Partial<UsageRow> = {}): UsageRow {
	return { id: "exa", label: "Exa", configured: true, ...over };
}
function cfg(over: Partial<ConfigRow> = {}): ConfigRow {
	return { id: "exa", label: "Exa", keyStatus: "✅ ••••abcd · 文件", session: "search 2 · fetch 1", updated: "2m ago", ...over };
}
function find(lines: UsageViewLine[], re: RegExp): UsageViewLine {
	const hit = lines.find((l) => re.test(l.text));
	assert.ok(hit, `未找到 ${re}:\n${lines.map((l) => l.text).join("\n")}`);
	return hit;
}

describe("buildConfigView", () => {
	test("结构 + 行内含 名称/key 状态/本会话/更新", () => {
		const lines = buildConfigView([cfg()]);
		assert.equal(lines[0]?.text, "");
		assert.equal(lines[1]?.header, true);
		assert.match(lines[1]?.text ?? "", /API key/);
		const line = find(lines, /^\s+Exa\b/);
		assert.match(line.text, /✅ ••••abcd · 文件/);
		assert.match(line.text, /search 2 · fetch 1/);
		assert.match(line.text, /2m ago/);
	});

	test("未配置时附 docsUrl（单独一行，携带 url 供 OSC8）", () => {
		const lines = buildConfigView([cfg({ keyStatus: "❌ 未配置", docsUrl: "https://exa.ai/keys" })]);
		const line = lines.find((l) => /https:\/\/exa\.ai\/keys/.test(l.text));
		assert.ok(line, "应有一行包含 docsUrl 文本");
		assert.equal(line.url, "https://exa.ai/keys");
	});

	test("编辑态直接替换选中引擎的 API key 单元格，不新增编辑行", () => {
		const lines = buildConfigView([cfg()], 0, { index: 0, text: "> 输入中" });
		const selected = find(lines, /^▶\s+Exa\b/);
		assert.match(selected.text, /> 输入中/);
		assert.equal(lines.filter((line) => /输入中/.test(line.text)).length, 1);
	});
});

describe("buildUsageView（两行 + ▰▱ 进度条）", () => {
	test("单引擎：首行状态/自上次/更新，次行额度条", () => {
		const lines = buildUsageView(
			[row({ reading: { providerId: "tavily", at: NOW - 120_000, source: "api", unit: "credits", total: 100, used: 12 }, consumed: 5 })],
			NOW,
		);
		// 空, 表头, 空, line1, line2, 空
		assert.equal(lines.length, 6);
		const l1 = find(lines, /^\s+Exa\b/);
		assert.match(l1.text, /-5 credits/);
		assert.match(l1.text, /2分钟前/);
		const bar = find(lines, /▰+▱+/);
		assert.match(bar.text, /12 \/ 100 credits/);
		assert.equal(bar.tone, "ok");
	});

	test("进度条长度 = BAR_WIDTH（32 格）", () => {
		const lines = buildUsageView([row({ reading: { providerId: "exa", at: NOW, source: "api", unit: "c", total: 100, used: 50 } })], NOW);
		const glyphs = (find(lines, /▰+▱+/).text.match(/[▰▱]/g) ?? []).length;
		assert.equal(glyphs, 32);
	});

	test("只有剩余 → 余额、不画条", () => {
		const lines = buildUsageView([row({ reading: { providerId: "deepseek", at: NOW, source: "api", unit: "CNY", remaining: 42.18 } })], NOW);
		assert.match(find(lines, /余额 42\.18 CNY/).text, /额度/);
		assert.equal(lines.some((l) => /▰/.test(l.text)), false);
	});

	test("无使用数据 → --（无 API），不画条", () => {
		const lines = buildUsageView([row({ reading: undefined })], NOW);
		const hit = find(lines, /--（无 API）/);
		assert.equal(hit.muted, true);
		assert.equal(lines.some((l) => /▰/.test(l.text)), false);
	});

	test("loading → 显示加载中、不画条", () => {
		const lines = buildUsageView([row({ loading: true })], NOW);
		assert.match(lines.map((l) => l.text).join("\n"), /加载中/);
		assert.equal(lines.some((l) => /▰/.test(l.text)), false);
	});

	test("failed → 状态与额度行标 `!`", () => {
		const lines = buildUsageView([row({ failed: true })], NOW);
		assert.match(lines.map((l) => l.text).join("\n"), /查询失败 !/);
		assert.ok(find(lines, /! 查询失败/).text.includes("!"));
	});

	test("进度条按比例上色：<70% ok / <90% warn / ≥90% danger", () => {
		const tone = (used: number) =>
			find(buildUsageView([row({ reading: { providerId: "exa", at: NOW, source: "api", unit: "c", total: 100, used } })], NOW), /▰+▱+/).tone;
		assert.equal(tone(50), "ok");
		assert.equal(tone(75), "warn");
		assert.equal(tone(95), "danger");
	});
});

describe("formatDelta", () => {
	test("credits / 请求 / USD / CNY / 无基线", () => {
		assert.equal(formatDelta(row({ consumed: 12, reading: { providerId: "tavily", at: 0, source: "api", unit: "credits" } })), "-12 credits");
		assert.equal(formatDelta(row({ consumed: 45, reading: { providerId: "keenable", at: 0, source: "api", unit: "req" } })), "-45 请求");
		assert.equal(formatDelta(row({ consumed: 0.02, reading: { providerId: "exa", at: 0, source: "local", unit: "USD" } })), "-$0.02");
		assert.equal(formatDelta(row({ consumed: -0.7, reading: { providerId: "exa", at: 0, source: "local", unit: "USD" } })), "+$0.70");
		assert.equal(formatDelta(row({ consumed: 1.23, reading: { providerId: "deepseek", at: 0, source: "api", unit: "CNY" } })), "-¥1.23");
		assert.equal(formatDelta(row({ consumed: undefined, reading: { providerId: "exa", at: 0, source: "api", unit: "USD" } })), "—");
	});
});
