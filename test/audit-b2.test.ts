/** 审计 B2 的回归用例（正确性批次）。 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { toCanonical } from "../src/contract/canonical.ts";
import { matchesDomain } from "../src/contract/domains.ts";
import { preflightSearch } from "../src/contract/preflight.ts";
import { toIsoTimestamp } from "../src/contract/normalize.ts";
import { resolveDateBound } from "../src/contract/timeWindow.ts";
import { classifyFetch, renderFetchResult } from "../src/present/fetch-result.ts";
import { EngineHealth } from "../src/router/health.ts";
import { recordLaneHealth } from "../src/router/search.ts";
import type { FetchOutcome } from "../src/router/fetch.ts";
import { assertSurfaceBudget, resetSurfaceBudget, surfaceBudgetUsed } from "../src/tools/surface-budget.ts";

const now = new Date("2026-11-26T00:00:00Z");

describe("#8 限流不叠加指数退避", () => {
	test("Retry-After 30s 连续两次仍是 30s", () => {
		let t = 0;
		const h = new EngineHealth(() => t);
		h.recordFailure("keenable", "rate-limit", "429", 30_000);
		assert.equal(h.gateFor("keenable")?.remainingMs, 30_000);
		t = 30_001;
		assert.equal(h.gateFor("keenable"), undefined);
		h.recordFailure("keenable", "rate-limit", "429", 30_000);
		assert.equal(h.gateFor("keenable")?.remainingMs, 30_000, "服务端说等 30s 就等 30s");
	});

	test("硬错误仍然指数退避", () => {
		let t = 0;
		const h = new EngineHealth(() => t);
		h.recordFailure("keenable", "hard", "bad key");
		assert.equal(h.gateFor("keenable")?.remainingMs, 600_000);
	});
});

describe("#9 不做位置兜底（避免正文挂错 URL）", () => {
	test("返回的 URL 全都匹配不上时丢弃，而不是按顺序分配", async () => {
		const { attributeToRequested } = await import("../src/adapters/types.ts");
		const out = attributeToRequested(
			["https://a.example/1", "https://b.example/2"],
			[{ url: "https://cdn1.example/x" }, { url: "https://cdn2.example/y" }],
			(i) => i.url,
		);
		assert.equal(out.length, 0, "宁可少一条，也不张冠李戴");
	});

	test("身份键匹配仍然工作（忽略 www/尾斜杠）", async () => {
		const { attributeToRequested } = await import("../src/adapters/types.ts");
		const out = attributeToRequested(
			["https://www.example.com/page/"],
			[{ url: "https://example.com/page" }],
			(i) => i.url,
		);
		assert.equal(out[0]?.url, "https://www.example.com/page/");
		assert.equal(out[0]?.finalUrl, "https://example.com/page");
	});
});

describe("#12 *. 通配在本地过滤里生效", () => {
	test("*.a.com 匹配子域、不匹配父域本身", () => {
		const spec = { host: "*.a.com", path: null };
		assert.equal(matchesDomain("https://x.a.com/1", spec), true);
		assert.equal(matchesDomain("https://y.x.a.com/1", spec), true);
		assert.equal(matchesDomain("https://a.com/1", spec), false);
		assert.equal(matchesDomain("https://b.com/1", spec), false);
	});
});

describe("#15 preflight：只有完全覆盖才算矛盾", () => {
	const check = (input: Parameters<typeof toCanonical>[0]) => preflightSearch(toCanonical(input, now), { now });

	test("同一 host 下不相交的路径是合法的", () => {
		assert.deepEqual(check({ query: "x", limit: 5, include_domains: ["a.com/docs"], exclude_domains: ["a.com/blog"] }), []);
	});

	test("include 被 exclude 的父路径完全覆盖才算矛盾", () => {
		const issues = check({ query: "x", limit: 5, include_domains: ["a.com/docs/v1"], exclude_domains: ["a.com/docs"] });
		assert.equal(issues.length, 1);
	});

	test("exclude 排除整站时，include 该站是矛盾的", () => {
		assert.equal(check({ query: "x", limit: 5, include_domains: ["a.com"], exclude_domains: ["a.com"] }).length, 1);
		assert.equal(check({ query: "x", limit: 5, include_domains: ["docs.a.com"], exclude_domains: ["a.com"] }).length, 1);
	});
});

describe("#16 非法日期字段不得覆盖合法操作符", () => {
	test("字段无法解析时采用操作符的值并记录冲突", () => {
		const canonical = toCanonical({ query: "x after:2025-01-01", limit: 5, published_after: "2025-02-31" }, now);
		assert.equal(canonical.publishedAfter, "2025-01-01");
		assert.ok(canonical.conflicts.some((c) => c.includes("could not be parsed")));
	});
});

describe("#11 日期解析与环境时区无关", () => {
	test("非零填与斜杠形态都按 UTC", () => {
		assert.equal(resolveDateBound("2025-1-5")?.date, "2025-01-05");
		assert.equal(resolveDateBound("2025/1/5")?.date, "2025-01-05");
		assert.equal(toIsoTimestamp("2025/01/05 10:00"), "2025-01-05T10:00:00.000Z");
		assert.equal(toIsoTimestamp("2025-1-5 10:00"), "2025-01-05T10:00:00.000Z");
	});
});

describe("#20 empty 会清零软错误计数", () => {
	test("软失败 → empty → 软失败 不应直接熔断", () => {
		const h = new EngineHealth(() => 0);
		recordLaneHealth({ id: "keenable", outcome: { kind: "failed", reason: "5xx", failureKind: "soft" }, notes: [] }, h);
		recordLaneHealth({ id: "keenable", outcome: { kind: "empty" }, notes: [] }, h);
		recordLaneHealth({ id: "keenable", outcome: { kind: "failed", reason: "5xx", failureKind: "soft" }, notes: [] }, h);
		assert.equal(h.gateFor("keenable"), undefined, "中间有一次正常应答，计数应被清零");
	});
});

describe("#14 注册面预算幂等", () => {
	test("重复注册同一工具不累加", () => {
		resetSurfaceBudget();
		assertSurfaceBudget("a", "d".repeat(2_000), {});
		const after1 = surfaceBudgetUsed();
		assertSurfaceBudget("a", "d".repeat(2_000), {});
		assert.equal(surfaceBudgetUsed(), after1, "同名覆盖");
		assertSurfaceBudget("b", "d".repeat(1_000), {});
		assert.equal(surfaceBudgetUsed(), after1 + JSON.stringify({ name: "b", description: "d".repeat(1_000), parameters: {} }).length);
	});
});

describe("#28 fetch details 不保留超预算全文", () => {
	const outcome: FetchOutcome = {
		pages: [
			{
				url: "https://a.example/1",
				content: "x".repeat(5_000),
				finalUrl: "https://a.example/1",
				totalChars: 5_000,
				engines: undefined,
				attempts: [],
			} as never,
		],
		degraded: [],
		elapsedMs: 1,
	};

	test("details 里的 content 与 content 的截断长度一致", () => {
		const rendered = renderFetchResult(outcome, { maxChars: 1_000 });
		assert.equal(rendered.details.pages[0]?.content?.length, 1_000);
		assert.equal(classifyFetch(outcome), "ok");
	});
});
