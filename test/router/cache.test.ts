import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { cacheKey, cacheTtlMs, SearchCache } from "../../src/router/cache.ts";
import { toCanonical } from "../../src/contract/canonical.ts";
import type { SearchOutcome } from "../../src/router/types.ts";

const outcome = (overrides: Partial<SearchOutcome> = {}): SearchOutcome => ({
	hits: [{ url: "https://a.example/1", title: "A", engines: ["k"] }],
	degraded: [],
	partialFailures: [],
	enginesUsed: ["k"],
	elapsedMs: 1,
	...overrides,
});

describe("SearchCache", () => {
	test("只缓存完全成功的调用：空结果与部分失败都不缓存", () => {
		const cache = new SearchCache(() => 0);
		cache.set("empty", outcome({ hits: [] }), 10_000);
		assert.equal(cache.get("empty"), undefined);

		cache.set("partial", outcome({ partialFailures: [{ engine: "t", reason: "rl", kind: "rate-limit" }] }), 10_000);
		assert.equal(cache.get("partial"), undefined, "一次 429 不能被放大成 TTL 内的持续失败");

		cache.set("ok", outcome(), 10_000);
		assert.notEqual(cache.get("ok"), undefined);
	});

	test("TTL 到期即失效", () => {
		let now = 0;
		const cache = new SearchCache(() => now);
		cache.set("k", outcome(), 1_000);
		now = 1_001;
		assert.equal(cache.get("k"), undefined);
	});

	test("入库后不可被下游污染（冻结副本）", () => {
		const cache = new SearchCache(() => 0);
		const original = outcome();
		cache.set("k", original, 10_000);
		const cached = cache.get("k");
		assert.ok(cached);
		assert.throws(() => cached.hits.push({ url: "https://x/1", title: "x", engines: [] }), "hits 已冻结");
		assert.throws(() => cached.degraded.push("x"), "degraded 已冻结");
		assert.notEqual(cached.hits[0]?.engines, original.hits[0]?.engines, "engines 是副本");
		assert.equal(original.hits.length, 1, "原对象未被改动");
	});

	test("#13 in-flight：同 key 并发只执行一次 loader，完成后可再次执行", async () => {
		const cache = new SearchCache(() => 0);
		let calls = 0;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const loader = async () => {
			calls++;
			await gate;
			return outcome();
		};
		const p1 = cache.share("k", loader);
		const p2 = cache.share("k", loader);
		release();
		const [a, b] = await Promise.all([p1, p2]);
		assert.equal(calls, 1, "并发同 key 只能打一次上游");
		assert.equal(a.hits[0]?.url, b.hits[0]?.url);

		const again = await cache.share("k", async () => outcome({ elapsedMs: 9 }));
		assert.equal(again.elapsedMs, 9, "in-flight 结束后不能挡住后续调用");
	});

	test("超过上限按插入顺序淘汰", () => {
		const cache = new SearchCache(() => 0);
		for (let i = 0; i < 101; i++) cache.set(`k${i}`, outcome(), 10_000);
		assert.equal(cache.get("k0"), undefined, "最早插入的被淘汰");
		assert.notEqual(cache.get("k100"), undefined);
	});
});

describe("cacheKey / cacheTtlMs", () => {
	test("键包含候选池与查询语义", () => {
		const q = toCanonical({ query: "x", limit: 5 });
		assert.notEqual(cacheKey(q, ["tavily"]), cacheKey(q, ["keenable"]), "池子不同不复用");
		assert.notEqual(cacheKey(q, ["tavily"]), cacheKey(toCanonical({ query: "y", limit: 5 }), ["tavily"]));
	});

	test("相对时间窗按天粒度进键：同一天稳定、跨天失效", () => {
		const q = toCanonical({ query: "x", limit: 5, published_after: "7d" });
		const day1 = cacheKey(q, ["tavily"], new Date("2026-11-26T01:00:00Z"));
		const day1b = cacheKey(q, ["tavily"], new Date("2026-11-26T20:00:00Z"));
		const day2 = cacheKey(q, ["tavily"], new Date("2026-11-27T01:00:00Z"));
		assert.equal(day1, day1b);
		assert.notEqual(day1, day2);
	});

	test("带时间窗时 TTL 收缩到 60s", () => {
		assert.equal(cacheTtlMs(toCanonical({ query: "x", limit: 5 })), 300_000);
		assert.equal(cacheTtlMs(toCanonical({ query: "x", limit: 5, published_after: "7d" })), 60_000);
	});
});

describe("SearchCache LRU", () => {
	test("命中会刷新位置：淘汰的是最久未使用，而不是最早插入", () => {
		const cache = new SearchCache(() => 0);
		for (let i = 0; i < 100; i++) cache.set(`k${i}`, outcome(), 10_000);
		assert.notEqual(cache.get("k0"), undefined, "先访问 k0");
		cache.set("k100", outcome(), 10_000); // 触发淘汰
		assert.notEqual(cache.get("k0"), undefined, "刚访问过的 k0 不该被淘汰");
		assert.equal(cache.get("k1"), undefined, "最久未使用的是 k1");
	});
});
