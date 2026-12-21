/**
 * 引擎共用原语（5.3 抽取）。
 *
 * 只测"四家共用的语义"；provider 特有的变体（Keenable 不 trim 的 asString、
 * 小数 Retry-After，Tavily 的 asNumberLike）仍留在各自引擎里，由引擎测试覆盖。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { asNumber, asString, isRecord, redactSecret, retryAfterHeader } from "../../src/engines/primitives.ts";

describe("engine primitives", () => {
	test("asString：trim 后非空才返回", () => {
		assert.equal(asString("  x  "), "x");
		assert.equal(asString("   "), undefined);
		assert.equal(asString(42), undefined);
	});

	test("asNumber：只接受有限数字", () => {
		assert.equal(asNumber(1.5), 1.5);
		assert.equal(asNumber(Number.NaN), undefined);
		assert.equal(asNumber(Number.POSITIVE_INFINITY), undefined);
		assert.equal(asNumber("1"), undefined);
	});

	test("isRecord：排除 null 与数组", () => {
		assert.equal(isRecord({}), true);
		assert.equal(isRecord([]), false);
		assert.equal(isRecord(null), false);
		assert.equal(isRecord("x"), false);
	});

	test("redactSecret：文本里出现的 key 被替换", () => {
		assert.equal(redactSecret("bad key=sk-123", "sk-123"), "bad key=[redacted]");
		assert.equal(redactSecret("nothing", undefined), "nothing");
	});

	test("retryAfterHeader：整数秒与 HTTP-date", () => {
		const seconds = new Headers({ "retry-after": "30" });
		assert.equal(retryAfterHeader(seconds), 30);

		const future = new Date(Date.now() + 30_000).toUTCString();
		const fromDate = retryAfterHeader(new Headers({ "retry-after": future }));
		assert.ok(fromDate !== undefined && fromDate >= 25 && fromDate <= 35, `fromDate=${fromDate}`);

		assert.equal(retryAfterHeader(new Headers()), undefined);
		assert.equal(retryAfterHeader(new Headers({ "retry-after": "not-a-date" })), undefined);
	});
});