import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { resolveDateBound } from "../../src/contract/timeWindow.ts";

describe("resolveDateBound", () => {
	const now = new Date("2026-11-26T00:00:00Z");

	test("相对简写按注入的时钟解析", () => {
		assert.equal(resolveDateBound("7d", now)?.date, "2026-11-19");
		assert.equal(resolveDateBound("2w", now)?.date, "2026-11-12");
		assert.equal(resolveDateBound("12h", now)?.date, "2026-11-25");
		assert.equal(resolveDateBound("7D", now)?.origin, "relative", "大小写不敏感");
	});

	test("绝对日期", () => {
		assert.equal(resolveDateBound("2025-01-31", now)?.date, "2025-01-31");
		assert.equal(resolveDateBound("2025", now)?.date, "2025-01-01", "YYYY 补成年初");
		assert.equal(resolveDateBound("2025-03", now)?.date, "2025-03-01", "YYYY-MM 补成月初");
		assert.equal(resolveDateBound("2025/01/05", now)?.date, "2025-01-05", "斜杠日期");
	});

	test("日历校验：非法日期必须拒绝而不是被 Date.parse 滚动", () => {
		// Date.parse("2025-02-31") 会静默给出 2025-03-03
		assert.equal(resolveDateBound("2025-02-31"), null);
		assert.equal(resolveDateBound("2025-02-30"), null);
		assert.equal(resolveDateBound("2025-13-01"), null);
		assert.equal(resolveDateBound("2025-00-10"), null);
		assert.equal(resolveDateBound("2024-02-29")?.date, "2024-02-29", "闰日接受");
		assert.equal(resolveDateBound("2025-02-29"), null, "非闰年的 2/29 拒绝");
		// 审计 W2：带时区/偏移或空格分隔的形态也不能绕过日历校验
		assert.equal(resolveDateBound("2025-02-31T10:00:00Z"), null);
		assert.equal(resolveDateBound("2025-02-30T00:00:00.000Z"), null);
		assert.equal(resolveDateBound("2025-02-31T10:00:00+08:00"), null);
		assert.equal(resolveDateBound("2025-02-31 10:00:00"), null);
	});

	test("无时区 datetime 按 UTC 解释（不随本机时区漂移）", () => {
		assert.equal(resolveDateBound("2026-11-26 01:02:03")?.iso, "2026-11-26T01:02:03.000Z");
		assert.equal(resolveDateBound("2026-11-26T01:02:03")?.iso, "2026-11-26T01:02:03.000Z");
		assert.equal(resolveDateBound("2026-11-26T01:02:03+08:00")?.iso, "2026-11-25T17:02:03.000Z");
	});

	test("#11 相对时间数量溢出返回 null，而不是抛 RangeError", () => {
		assert.equal(resolveDateBound("999999999999999999999999999999999999d", now), null);
		assert.equal(resolveDateBound("999999999999999999999999w", now), null);
		assert.equal(resolveDateBound("36501d", now), null, "超过 100 年按输入错误处理");
	});

	test("自由文本拒绝", () => {
		for (const value of ["last week", "", "   ", "7dd", "-7d"]) {
			assert.equal(resolveDateBound(value), null, value);
		}
	});
});
