import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { compile } from "../../src/contract/compile.ts";
import { exaManifest } from "../../src/contract/capabilities/exa.ts";
import { toCanonical } from "../../src/contract/canonical.ts";
import { keenableManifest } from "../../src/contract/capabilities/keenable.ts";
import { tavilyManifest } from "../../src/contract/capabilities/tavily.ts";

const compileOk = (manifest: typeof keenableManifest, input: Parameters<typeof toCanonical>[0]) => {
	const result = compile(manifest, toCanonical(input));
	assert.ok(result.ok, "期望编译成功");
	return result.request;
};

describe("compile: limit", () => {
	test("超过引擎上限时收敛并上报", () => {
		const request = compileOk(tavilyManifest, { query: "x", limit: 30 });
		assert.equal(request.native.count, 20);
		assert.ok(request.notes.some((n) => n.code === "limit-clamped" && n.cap === 20));
	});

	test("未超限不产生 note", () => {
		const request = compileOk(keenableManifest, { query: "x", limit: 10 });
		assert.equal(request.native.count, 10);
		assert.equal(request.notes.length, 0);
	});

	test("条数上限的唯一真源是 fields.limit.cap（limits 里没有 maxResults）", () => {
		assert.equal("maxResults" in tavilyManifest.limits, false);
	});
});

describe("compile: 域名", () => {
	test("单站可下推（含路径）", () => {
		const request = compileOk(keenableManifest, { query: "x", limit: 5, include_domains: ["github.com/microsoft"] });
		assert.equal(request.native.site, "github.com/microsoft");
		assert.equal(request.native.count, 5, "原生下推时不多取候选");
		assert.equal(request.postFilters.length, 0);
	});

	test("多站且引擎只支持单站 → 本地过滤 + 上报", () => {
		const request = compileOk(keenableManifest, { query: "x", limit: 5, include_domains: ["a.com", "b.com"] });
		assert.equal(request.native.site, undefined);
		assert.equal(request.postFilters.length, 1);
		assert.ok(request.notes.some((n) => n.code === "include-multi-site" && n.sites === 2));
	});

	test("多站超取既有余量上限，也受引擎条数上限约束，不误报 limit-clamped", () => {
		for (const [limit, expected] of [[20, 25], [48, 50]] as const) {
			const request = compileOk(keenableManifest, { query: "x", limit, include_domains: ["a.com", "b.com"] });
			assert.equal(request.native.count, expected);
			assert.equal(request.notes.some((n) => n.code === "limit-clamped"), false);
		}
		const native = compileOk(exaManifest, { query: "x", limit: 20, include_domains: ["a.com", "b.com"] });
		assert.equal(native.native.count, 20, "原生多站仍可下推，即使 Exa 会本地复核，也不超取");
	});

	test("引擎不支持路径时必须上报，而不是静默把仓库级限定退化成整站", () => {
		const request = compileOk(tavilyManifest, { query: "x", limit: 5, include_domains: ["github.com/microsoft"] });
		assert.deepEqual(request.native.includeDomains, ["github.com"]);
		assert.ok(request.notes.some((n) => n.code === "include-path-dropped" && n.count === 1));

		const noPath = compileOk(tavilyManifest, { query: "x", limit: 5, include_domains: ["github.com"] });
		assert.equal(noPath.notes.some((n) => n.code === "include-path-dropped"), false, "无路径时不误报");
	});

	test("#1 Exa 域名即使原生下推也做本地兜底（RESTRICTIONS_RELAXED 可能放宽）", () => {
		const request = compileOk(exaManifest, { query: "x", limit: 5, include_domains: ["github.com/microsoft"] });
		assert.deepEqual(request.native.includeDomains, ["github.com/microsoft"], "原生仍要下推");
		assert.equal(request.postFilters.length, 1, "必须同时有本地兜底");
		assert.equal(request.postFilters[0]?.field, "include_domains");
		assert.equal(request.postFilters[0]?.predicate("https://github.com/microsoft/vscode"), true);
		assert.equal(request.postFilters[0]?.predicate("https://github.com/other/repo"), false, "路径限定不能被放宽");
		assert.equal(request.postFilters[0]?.predicate("https://evil.example/x"), false);
	});

	test("#1 Exa 的 exclude 也做本地兜底", () => {
		const request = compileOk(exaManifest, { query: "x", limit: 5, exclude_domains: ["spam.example/bad"] });
		assert.deepEqual(request.native.excludeDomains, ["spam.example/bad"]);
		assert.equal(request.postFilters.length, 1);
		assert.equal(request.postFilters[0]?.predicate("https://spam.example/bad/x"), false);
		assert.equal(request.postFilters[0]?.predicate("https://ok.example/x"), true);
	});

	test("exclude 的路径被忽略也要上报", () => {
		const request = compileOk(keenableManifest, { query: "x", limit: 5, exclude_domains: ["https://spam.example/bad"] });
		assert.deepEqual(request.native.excludeDomains, ["spam.example"]);
		assert.ok(request.notes.some((n) => n.code === "exclude-path-dropped"));
	});
});

describe("compile: 日期窗口", () => {
	test("Tavily 需要伴生布尔字段，默认不严格", () => {
		// 注入固定时钟：此前用真实 new Date()，跨午夜会偶发失败
		const fixed = new Date("2026-11-26T00:00:00Z");
		const compiled = compile(tavilyManifest, toCanonical({ query: "x", limit: 5, published_after: "7d" }), {
			now: fixed,
		});
		assert.ok(compiled.ok);
		const request = compiled.request;
		assert.equal(request.native.startDate, "2026-11-19");
		assert.equal(request.native.includePublishedDate, true);
		assert.equal(request.native.filterByPublishedDate, undefined, "默认 soft");
		assert.equal(request.needsTimeBackstop, true);
		assert.deepEqual(request.timeWindow, { after: "2026-11-19" });
	});

	test("published_before 直接下推 X 当天（含当天是**假设**，见 docs 01 §4.4）", () => {
		// 上游若把 endDate 当开区间（< X 00:00），X 当天会整日丢失且没有 note。
		// 这条用例把当前映射钉住：要改成 +1 天，必须同时改 docs 与真打 API 验证。
		const fixed = new Date("2026-11-26T00:00:00Z");
		const tavily = compile(
			tavilyManifest,
			toCanonical({ query: "x", limit: 5, published_before: "2026-11-25" }),
			{ now: fixed },
		);
		assert.ok(tavily.ok);
		assert.equal(tavily.request.native.endDate, "2026-11-25");

		const exa = compile(exaManifest, toCanonical({ query: "x", limit: 5, published_before: "2026-11-25" }), {
			now: fixed,
		});
		assert.ok(exa.ok);
		assert.equal(exa.request.native.endPublishedDate, "2026-11-25");
	});

	test("policy.strictTimeFilter 才置严格位", () => {
		const result = compile(tavilyManifest, toCanonical({ query: "x", limit: 5, published_after: "2025-01-01" }), {
			strictTimeFilter: true,
			now: new Date("2026-01-01T00:00:00Z"),
		});
		assert.ok(result.ok);
		assert.equal(result.request.native.filterByPublishedDate, true);
	});

	test("严格引擎不标记兜底", () => {
		const request = compileOk(keenableManifest, { query: "x", limit: 5, published_after: "2025-01-01" });
		assert.equal(request.needsTimeBackstop, false);
		assert.deepEqual(request.timeWindow, { after: "2025-01-01" });
	});

	test("非法日期被忽略并上报", () => {
		const request = compileOk(keenableManifest, { query: "x", limit: 5, published_after: "2025-02-31" });
		assert.equal(request.native.publishedAfter, undefined);
		assert.ok(request.notes.some((n) => n.code === "date-unparsed" && n.field === "published_after"));
	});
});
