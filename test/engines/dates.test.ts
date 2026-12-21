import assert from "node:assert/strict";
import { test } from "node:test";

import { isValidCalendarParts } from "../../src/engines/dates.ts";

test("isValidCalendarParts：真实日历校验（防 Date 静默滚动）", () => {
	assert.equal(isValidCalendarParts(2025, 2, 31), false, "2 月没有 31 号");
	assert.equal(isValidCalendarParts(2024, 2, 29), true, "2024 是闰年");
	assert.equal(isValidCalendarParts(2025, 2, 29), false, "2025 不是闰年");
	assert.equal(isValidCalendarParts(2025, 13, 1), false, "月份越界");
	assert.equal(isValidCalendarParts(2025, 0, 1), false, "月份 0 非法");
	assert.equal(isValidCalendarParts(999, 1, 1), false, "年份 < 1000 拒绝");
	assert.equal(isValidCalendarParts(2025, 1, 1), true);
});
