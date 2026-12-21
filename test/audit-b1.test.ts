/**
 * 审计 B1 的回归用例：这一批修的都是"文档/承诺里说已实现、实际没生效"的缺口。
 * 每条用例都对应审计报告里的一个编号。
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { compile } from "../src/contract/compile.ts";
import { toCanonical } from "../src/contract/canonical.ts";
import { tavilyManifest } from "../src/contract/capabilities/tavily.ts";
import { toFetchRequest } from "../src/contract/fetch.ts";
import { classifyOutcome } from "../src/present/search-result.ts";
import { cacheKey, SearchCache } from "../src/router/cache.ts";
import { DEFAULT_FETCH_DEADLINE_MS, PageCache, runFetch } from "../src/router/fetch.ts";
import { EngineHealth } from "../src/router/health.ts";
import { PreflightError } from "../src/contract/preflight.ts";
import { runSearch } from "../src/router/search.ts";
import type { SearchOutcome } from "../src/router/types.ts";
import { fetchRuntime, installFetchStub, withEnv } from "./helpers.ts";

const KEENABLE = "api.keenable.ai";
let stub: ReturnType<typeof installFetchStub>;

beforeEach(() => {
	stub = installFetchStub();
});
afterEach(() => stub.restore());

/** Keenable 抓取响应：按请求的 max_chars 截断（模拟真实上游）。 */
const truncatingKeenable = (full: string) => (req: { body: Record<string, unknown> | undefined }) => {
	const max: number = (req.body?.content as { max_chars?: number } | undefined)?.max_chars ?? 50_000;
	const content = full.slice(0, max);
	return {
		results: (req.body?.urls as string[]).map((url) => ({
			url,
			content,
			title: "T",
			total_chars: full.length,
			truncated: content.length < full.length,
		})),
	};
};

describe("#2 页面缓存：截断语义不能撒谎", () => {
	test("缓存不够大时必须重抓（而不是把残页当全文）", async () => {
		const full = "F".repeat(100_000);
		stub.set(KEENABLE, { body: truncatingKeenable(full) });
		const cache = new PageCache(() => 0);
		const health = new EngineHealth(() => 0);

		const first = await runFetch({ urls: ["https://a.example/1"], max_chars: 1_000 }, {}, fetchRuntime({ health, pageCache: cache }));
		assert.equal(first.pages[0]?.content?.length, 50_000, "一次多拿点：请求下限 50k");
		assert.equal(first.pages[0]?.truncated, true);

		// Keenable 的 fetch.maxChars 是 50k：要 80k 拿不到更多 → 命中缓存并标记"到顶"，
		// 而不是每轮都白抓一次（那会变成"永远重抓、永远不够"）
		const calls = stub.calls.length;
		const second = await runFetch({ urls: ["https://a.example/1"], max_chars: 80_000 }, {}, fetchRuntime({ health, pageCache: cache }));
		assert.equal(stub.calls.length, calls, "provider 已到上限，不该重抓");
		assert.equal(second.pages[0]?.content?.length, 50_000);
		assert.equal(second.pages[0]?.cappedByProvider, true);
	});

	test("缓存够用时直接命中，且截断标记一起带出来", async () => {
		const full = "F".repeat(30_000);
		stub.set(KEENABLE, { body: truncatingKeenable(full) });
		const cache = new PageCache(() => 0);
		const health = new EngineHealth(() => 0);

		await runFetch({ urls: ["https://a.example/1"], max_chars: 1_000 }, {}, fetchRuntime({ health, pageCache: cache }));
		const calls = stub.calls.length;
		const second = await runFetch({ urls: ["https://a.example/1"], max_chars: 2_000 }, {}, fetchRuntime({ health, pageCache: cache }));
		assert.equal(stub.calls.length, calls, "30k 全文已在缓存里，2k 的请求直接命中");
		assert.equal(second.pages[0]?.cached, true);
		assert.equal(second.pages[0]?.content, full, "缓存里是全文");
	});
});

describe("#5/#6 搜索缓存键必须覆盖影响结果的所有输入", () => {
	test("lang 不同的请求不共用缓存键", () => {
		const zh = toCanonical({ query: "rust lang:zh", limit: 5 });
		const en = toCanonical({ query: "rust lang:en", limit: 5 });
		assert.notEqual(cacheKey(zh, ["tavily"]), cacheKey(en, ["tavily"]));
	});

	test("被闸引擎参与键运算：熔断期间算出的结果不会被复用", async () => {
		const { engineHealth } = await import("../src/router/health.ts");
		const { searchCache } = await import("../src/router/cache.ts");
		engineHealth.reset();
		searchCache.clear();

		stub.set(KEENABLE, { body: { results: [{ title: "K", url: "https://k.example/1", content: "k" }] } });
		stub.set("api.tavily.com", { body: { results: [{ title: "T", url: "https://t.example/2", content: "t" }] } });

		await withEnv({ TAVILY_API_KEY: "t" }, async () => {
			engineHealth.recordFailure("tavily", "hard", "test gate");
			const first = await runSearch({ query: "gated-cache", limit: 5 });
			assert.deepEqual(first.enginesUsed, ["keenable"]);

			engineHealth.reset(); // tavily 恢复
			const before = stub.calls.length;
			const second = await runSearch({ query: "gated-cache", limit: 5 });
			assert.ok(stub.calls.length > before, "键变了 → 不复用旧结果");
			assert.deepEqual(second.enginesUsed.sort(), ["keenable", "tavily"]);
		});
	});

	test("缓存类本身对同一键仍然生效（对照组）", () => {
		const cache = new SearchCache(() => 0);
		const outcome: SearchOutcome = {
			hits: [{ url: "https://a/1", title: "A", engines: ["k"] }],
			degraded: [],
			partialFailures: [],
			enginesUsed: ["k"],
			elapsedMs: 1,
		};
		cache.set("k", outcome, 10_000);
		assert.notEqual(cache.get("k"), undefined);
	});
});

describe("#3 引擎级失败必须记健康度", () => {
	test("整批 500 → 引擎上闸（此前 engineFailure 被丢弃，永远不熔断）", async () => {
		stub.set(KEENABLE, { status: 500, body: {} });
		const health = new EngineHealth(() => 0);
		await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: new PageCache(() => 0) }));
		assert.equal(health.gateFor("keenable"), undefined, "软错误 1 次不上闸");
		await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: new PageCache(() => 0) }));
		assert.ok(health.gateFor("keenable"), "两次 500 必须上闸（此前 engineFailure 被丢弃，永远不会）");
	});
});

describe("#4 取消与超时", () => {
	test("用户取消 → 抛 AbortError（工具层转成已取消）", async () => {
		let rejectInflight: ((e: unknown) => void) | undefined;
		stub.set(KEENABLE, {
			body: () =>
				new Promise((_resolve, reject) => {
					rejectInflight = reject;
				}),
		});
		const ac = new AbortController();
		const promise = runFetch({ urls: ["https://a.example/1"] }, { signal: ac.signal }, fetchRuntime({ health: new EngineHealth(() => 0), pageCache: new PageCache(() => 0) }));
		await new Promise((r) => setTimeout(r, 20));
		ac.abort();
		rejectInflight?.(new DOMException("aborted", "AbortError"));
		await assert.rejects(() => promise, (error: Error) => error.name === "AbortError");
	});

	test("deadline 到点 → 逐 URL 记 timed-out，而不是抛异常", async () => {
		stub.set(KEENABLE, { body: () => new Promise(() => {}) }); // 永不返回
		const outcome = await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health: new EngineHealth(() => 0), pageCache: new PageCache(() => 0), deadlineMs: 30 }));
		assert.match(String(outcome.pages[0]?.reason), /timed out after 30ms/);
		assert.equal(DEFAULT_FETCH_DEADLINE_MS, 15_000);
	});
});

describe("#7 分类：0 结果 + 一家失败 ≠ 全部失败", () => {
	const outcome = (partial: Partial<SearchOutcome>): SearchOutcome => ({
		hits: [],
		degraded: [],
		partialFailures: [],
		enginesUsed: [],
		elapsedMs: 1,
		...partial,
	});

	test("一家正常应答 0 条 + 一家超时 → empty（不是 error）", () => {
		const kind = classifyOutcome(
			outcome({ enginesUsed: ["keenable"], partialFailures: [{ engine: "exa", reason: "timed out", kind: "soft" }] }),
		);
		assert.equal(kind.kind, "empty");
	});

	test("所有引擎都失败 → all-failed", () => {
		const kind = classifyOutcome(outcome({ partialFailures: [{ engine: "exa", reason: "boom", kind: "hard" }] }));
		assert.equal(kind.kind, "all-failed");
	});
});

describe("#10 只剩操作符的 query 在路由层被拦", () => {
	test("抛 PreflightError，且不产生上游调用", async () => {
		await withEnv({ TAVILY_API_KEY: "t" }, async () => {
			await assert.rejects(
				() => runSearch({ query: "site:a.com", limit: 3 }),
				(error: Error) => error instanceof PreflightError,
			);
			assert.equal(stub.calls.length, 0);
		});
	});
});

describe("#13 exclude 的路径在原生引擎上也要上报", () => {
	test("Tavily 收到 host、模型看到 note", () => {
		const result = compile(tavilyManifest, toCanonical({ query: "x", limit: 5, exclude_domains: ["spam.example/bad"] }));
		assert.ok(result.ok);
		assert.deepEqual(result.request.native.excludeDomains, ["spam.example"]);
		assert.ok(result.request.notes.some((n) => n.code === "exclude-path-dropped"));
	});
});

describe("#21 部分非法 URL 不再静默丢弃", () => {
	test("归一化结果里记录被丢弃的值", () => {
		const result = toFetchRequest({ urls: ["https://a.example/1", "not-a-url", "https://b.example/2"] });
		assert.ok(result.ok);
		assert.deepEqual(result.request.urls, ["https://a.example/1", "https://b.example/2"]);
		assert.deepEqual(result.request.dropped, ["not-a-url"]);
	});

	test("运行时把它写进 degraded", async () => {
		stub.set(KEENABLE, { body: (req: { body: Record<string, unknown> | undefined }) => ({ results: (req.body?.urls as string[]).map((url) => ({ url, content: "x" })) }) });
		const outcome = await runFetch({ urls: ["https://a.example/1", "not-a-url"] }, {}, fetchRuntime({ health: new EngineHealth(() => 0), pageCache: new PageCache(() => 0) }));
		assert.ok(outcome.degraded.some((d) => d.includes("not usable")), outcome.degraded.join("|"));
	});
});
