import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { toCanonical } from "../../src/contract/canonical.ts";
import { PreflightError, preflightSearch } from "../../src/contract/preflight.ts";
import { runSearch } from "../../src/router/search.ts";
import { installFetchStub, withEnv } from "../helpers.ts";

const now = new Date("2026-11-26T00:00:00Z");
const check = (input: Parameters<typeof toCanonical>[0]) => preflightSearch(toCanonical(input, now), { now });

describe("preflightSearch", () => {
	test("干净的请求没有问题", () => {
		assert.deepEqual(check({ query: "rust", limit: 5, include_domains: ["a.com"], published_after: "2026-01-01" }), []);
	});

	test("倒置时间窗：一次说清 + 给 fix", () => {
		const issues = check({ query: "x", limit: 5, published_after: "2026-06-01", published_before: "2026-01-01" });
		assert.equal(issues.length, 1);
		assert.equal(issues[0]?.field, "published_after");
		assert.match(String(issues[0]?.reason), /later than/);
		assert.match(String(issues[0]?.fix), /swap/);
	});

	test("相对时间窗也参与比较（7d 与 2020-01-01）", () => {
		const issues = check({ query: "x", limit: 5, published_after: "7d", published_before: "2020-01-01" });
		assert.equal(issues.length, 1);
	});

	test("同一域名既 include 又 exclude", () => {
		const issues = check({ query: "x", limit: 5, include_domains: ["a.com"], exclude_domains: ["a.com"] });
		assert.equal(issues.length, 1);
		assert.match(String(issues[0]?.fix), /remove a\.com/);
	});

	test("include 的子域被 exclude 的父域覆盖也算矛盾", () => {
		const issues = check({ query: "x", limit: 5, include_domains: ["docs.a.com"], exclude_domains: ["a.com"] });
		assert.equal(issues.length, 1);
	});

	test("不同的域名不误报", () => {
		assert.deepEqual(check({ query: "x", limit: 5, include_domains: ["docs.a.com"], exclude_domains: ["b.com"] }), []);
	});

	test("域名解析不出来时拒绝（否则约束会静默失效）", () => {
		const issues = check({ query: "x", limit: 5, include_domains: ["not a domain"] });
		assert.equal(issues.length, 1);
		assert.equal(issues[0]?.field, "include_domains / exclude_domains");
		assert.match(String(issues[0]?.fix), /plain hosts/);
	});

	test("多个矛盾会一次性全部返回", () => {
		const issues = check({
			query: "x",
			limit: 5,
			published_after: "2026-06-01",
			published_before: "2026-01-01",
			include_domains: ["a.com", "bad host"],
			exclude_domains: ["a.com"],
		});
		assert.equal(issues.length, 3, JSON.stringify(issues));
	});

	// schema 的 DATE_BOUND_PATTERN 只管形状：`2025-02-31` 与超大相对量都能通过校验，
	// 但解析器（calendarDate / MAX_RELATIVE_MS）会拒绝。放过去等于静默丢约束。
	test("非法日历日期被拒绝（schema pattern 放行，解析器拒绝）", () => {
		const issues = check({ query: "x", limit: 5, published_after: "2025-02-31" });
		assert.equal(issues.length, 1, JSON.stringify(issues));
		assert.equal(issues[0]?.field, "published_after");
		assert.match(String(issues[0]?.fix), /YYYY-MM-DD/);
	});

	test("超大相对量被拒绝（不是“更宽的窗口”，而是输入错误）", () => {
		const issues = check({ query: "x", limit: 5, published_before: "99999999999d" });
		assert.equal(issues.length, 1, JSON.stringify(issues));
		assert.equal(issues[0]?.field, "published_before");
	});

	test("合法日期与相对简写不误报", () => {
		// 注意别写成倒置窗口（7d 相对 now=2026-11-26 是 11-19，早于 12-01 才合法）。
		assert.deepEqual(check({ query: "x", limit: 5, published_after: "7d", published_before: "2026-12-01" }), []);
		assert.deepEqual(check({ query: "x", limit: 5, published_after: "2026" }), []);
		assert.deepEqual(check({ query: "x", limit: 5, published_after: "2026-11", published_before: "2026-12" }), []);
	});

	test("超长无法解析的值只回显前 40 个字符（schema 对 \\d+ 没有长度上限）", () => {
		const raw = "9".repeat(500) + "d";
		const issues = check({ query: "x", limit: 5, published_after: raw });
		assert.equal(issues.length, 1);
		const reason = String(issues[0]?.reason);
		assert.ok(reason.length < 120, `reason 不该整段回显：${reason.length} 字符`);
		assert.match(reason, /…/);
	});
});

describe("路由层防御：绕过工具层也会被拦", () => {
	test("倒置时间窗 → PreflightError，且一次调用都不发", async () => {
		const stub = installFetchStub();
		try {
			await withEnv({ TAVILY_API_KEY: "t" }, async () => {
				await assert.rejects(
					() =>
						runSearch({
							query: "x",
							limit: 5,
							published_after: "2026-06-01",
							published_before: "2026-01-01",
						}),
					(error: Error) => error instanceof PreflightError,
				);
				assert.equal(stub.calls.length, 0, "预检失败不应产生任何上游调用");
			});
		} finally {
			stub.restore();
		}
	});
});
