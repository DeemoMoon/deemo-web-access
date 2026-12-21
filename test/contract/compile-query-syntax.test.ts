import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { toCanonical } from "../../src/contract/canonical.ts";
import { compile } from "../../src/contract/compile.ts";
import { deepseekManifest } from "../../src/contract/capabilities/deepseek.ts";
import { exaManifest } from "../../src/contract/capabilities/exa.ts";

const now = new Date("2026-11-26T00:00:00Z");
const build = (input: Parameters<typeof toCanonical>[0], policy = {}) =>
	compile(deepseekManifest, toCanonical(input), { now, ...policy });

describe("DeepSeek：参数只能写回 query", () => {
	test("单站写成 site: 操作符，不产生本地过滤", () => {
		const result = build({ query: "rust async", limit: 5, include_domains: ["tokio.rs"] });
		assert.ok(result.ok);
		assert.equal(result.request.native.query, "rust async site:tokio.rs");
		assert.equal(result.request.postFilters.length, 0);
		assert.equal(result.request.native.includeDomains, undefined, "没有结构化字段");
	});

	test("多站写成 OR，并挂本地过滤兜底（OR 语义未经证实）", () => {
		const result = build({ query: "rust", limit: 5, include_domains: ["a.com", "b.com"] });
		assert.ok(result.ok);
		assert.equal(result.request.native.query, "rust (site:a.com OR site:b.com)");
		assert.equal(result.request.postFilters.length, 1, "必须有兜底");
	});

	test("排除写成 -site:，日期写成 after:/before:，且标记时间窗", () => {
		const result = build({
			query: "rust",
			limit: 5,
			exclude_domains: ["spam.com"],
			published_after: "7d",
			published_before: "2026-11-25",
		});
		assert.ok(result.ok);
		assert.equal(result.request.native.query, "rust -site:spam.com after:2026-11-19 before:2026-11-25");
		assert.deepEqual(result.request.timeWindow, { after: "2026-11-19", before: "2026-11-25" });
	});

	test("query 超过 128 字符 → 本次跳过该引擎（而不是让上游抛错变硬失败）", () => {
		const long = "x".repeat(130);
		const result = build({ query: long, limit: 5 });
		assert.equal(result.ok, false);
		assert.equal(!result.ok && result.issues[0]?.id, "query.too-long");
	});

	test("操作符把 query 顶过上限时同样跳过", () => {
		const result = build({ query: "x".repeat(120), limit: 5, include_domains: ["a.example.com"] });
		assert.equal(result.ok, false, "120 + ' site:a.example.com' 超过 128");
	});
});

describe("Exa：原生结构化字段", () => {
	test("域名（含路径）原生下推 + 本地兜底，日期直接下推", () => {
		const result = compile(
			exaManifest,
			toCanonical({ query: "x", limit: 5, include_domains: ["github.com/microsoft"], published_after: "2026-01-01" }),
			{ now },
		);
		assert.ok(result.ok);
		assert.deepEqual(result.request.native.includeDomains, ["github.com/microsoft"]);
		assert.equal(result.request.native.startPublishedDate, "2026-01-01");
		// Exa 会通过 notices 报告 RESTRICTIONS_RELAXED，因此域名即使下推也要本地兜底
		assert.equal(result.request.postFilters.length, 1);
		assert.equal(result.request.postFilters[0]?.field, "include_domains");
		assert.equal(result.request.needsTimeBackstop, false, "strict 引擎无需兜底");
	});

	test("上限 100 条", () => {
		const result = compile(exaManifest, toCanonical({ query: "x", limit: 200 }), { now });
		assert.ok(result.ok);
		assert.equal(result.request.native.count, 100);
		assert.ok(result.request.notes.some((n) => n.code === "limit-clamped" && n.cap === 100));
	});
});
