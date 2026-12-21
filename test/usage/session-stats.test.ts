import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import { readSessionStat, recordFetch, recordSearch, resetSessionStats } from "../../src/usage/session-stats.ts";

describe("session-stats", () => {
	beforeEach(() => resetSessionStats());

	test("search / fetch 各自累计", () => {
		recordSearch("exa");
		recordSearch("exa");
		recordFetch("exa");
		assert.deepEqual(readSessionStat("exa"), { search: 2, fetch: 1 });
	});

	test("不同引擎互不影响；未记录的引擎为 0", () => {
		recordSearch("tavily");
		assert.deepEqual(readSessionStat("tavily"), { search: 1, fetch: 0 });
		assert.deepEqual(readSessionStat("keenable"), { search: 0, fetch: 0 });
	});

	test("reset 清零", () => {
		recordSearch("exa");
		resetSessionStats();
		assert.deepEqual(readSessionStat("exa"), { search: 0, fetch: 0 });
	});

	test("readSessionStat 返回副本（外部改动不污染内部）", () => {
		recordSearch("exa");
		const s = readSessionStat("exa");
		s.search = 99;
		assert.equal(readSessionStat("exa").search, 1);
	});

	test("recordFetch 按批内 URL 数累加", () => {
		recordFetch("exa", 3);
		recordFetch("exa", 2);
		assert.deepEqual(readSessionStat("exa"), { search: 0, fetch: 5 });
	});
});
