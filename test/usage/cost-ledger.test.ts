import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import { hydrate, monthKey, recordCost, resetCostLedger, spentThisMonth, toCostMap } from "../../src/usage/cost-ledger.ts";

const NOV = Date.UTC(2026, 10, 15); // 2026-11
const DEC = Date.UTC(2026, 11, 15); // 2026-12

describe("cost-ledger", () => {
	beforeEach(() => resetCostLedger());

	test("monthKey 用 UTC 月份", () => {
		assert.equal(monthKey(NOV), "2026-11");
		assert.equal(monthKey(DEC), "2026-12");
	});

	test("同月累计", () => {
		recordCost("exa", 0.5, NOV);
		recordCost("exa", 0.25, NOV);
		assert.equal(spentThisMonth("exa", NOV), 0.75);
	});

	test("跨月重置（旧月花费不计入新月）", () => {
		recordCost("exa", 1, NOV);
		assert.equal(spentThisMonth("exa", DEC), 0);
		recordCost("exa", 0.2, DEC);
		assert.equal(spentThisMonth("exa", DEC), 0.2);
	});

	test("非正数忽略", () => {
		recordCost("exa", 0, NOV);
		recordCost("exa", -1, NOV);
		assert.equal(spentThisMonth("exa", NOV), 0);
	});

	test("hydrate / toCostMap 往返", () => {
		hydrate({ exa: { month: "2026-12", usd: 3 } });
		assert.deepEqual(toCostMap(), { exa: { month: "2026-12", usd: 3 } });
		assert.equal(spentThisMonth("exa", DEC), 3);
	});
});
