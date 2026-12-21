/**
 * runtime context：候选池 / 健康度 / 缓存 / 时钟 / 并发限制都可以注入。
 *
 * 这些用例不直接断言"实现细节"，而是断言"注入的对象真的被用到了"——
 * 否则 5.2 只是把全局变量换了个名字。
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { ADAPTERS } from "../../src/adapters/index.ts";
import { toCanonical } from "../../src/contract/canonical.ts";
import { cacheKey, SearchCache } from "../../src/router/cache.ts";
import { EngineHealth, engineHealth } from "../../src/router/health.ts";
import { ProviderLimiter } from "../../src/router/limiter.ts";
import { PageCache } from "../../src/router/page-cache.ts";
import type { Runtime } from "../../src/router/runtime.ts";
import { runSearch } from "../../src/router/search.ts";
import { installFetchStub, withEnv } from "../helpers.ts";

const KEENABLE = "api.keenable.ai";
const TAVILY = "api.tavily.com";
const CLOCK = new Date("2026-11-26T00:00:00Z");

let stub: ReturnType<typeof installFetchStub>;

beforeEach(() => {
	stub = installFetchStub({
		[KEENABLE]: {
			body: {
				results: [{ title: "K", url: "https://k.example/1", snippet: "k" }],
			},
		},
		[TAVILY]: {
			body: { results: [{ title: "T", url: "https://t.example/1", content: "t" }] },
		},
	});
	engineHealth.reset();
});
afterEach(() => stub.restore());

function runtime(overrides: Partial<Runtime> = {}): Runtime {
	return {
		providers: () => ["keenable"],
		health: new EngineHealth(() => 0),
		searchCache: new SearchCache(() => 0),
		pageCache: new PageCache(() => 0),
		clock: () => CLOCK,
		limiter: new ProviderLimiter(4),
		...overrides,
	};
}

describe("runtime context", () => {
	test("providers：注入的候选池优先于 process.env", async () => {
		await withEnv({ TAVILY_API_KEY: "t" }, async () => {
			const outcome = await runSearch({ query: "ctx-providers", limit: 3 }, {}, runtime());
			assert.deepEqual(outcome.enginesUsed, ["keenable"]);
			assert.equal(
				stub.calls.some((call) => call.url.includes(TAVILY)),
				false,
				"注入的 pool 没包含 Tavily，就不能打它",
			);
		});
	});

	test("health：注入的闸门生效，且不污染全局 engineHealth", async () => {
		const health = new EngineHealth(() => 0);
		health.recordFailure("keenable", "hard", "injected gate");
		const outcome = await runSearch({ query: "ctx-health", limit: 3 }, {}, runtime({ health }));
		assert.equal(stub.calls.length, 0);
		assert.ok(outcome.partialFailures.some((failure) => failure.reason.includes("retry in")));
		assert.equal(engineHealth.gateFor("keenable"), undefined, "全局健康度不能被测试注入影响");
	});

	test("searchCache + clock：命中注入缓存时零上游调用", async () => {
		const cache = new SearchCache(() => 0);
		const canonical = toCanonical({ query: "ctx-cache", limit: 3 });
		const key = cacheKey(canonical, ["keenable"], CLOCK, []);
		cache.set(
			key,
			{
				hits: [{ url: "https://cached.example/1", title: "C", engines: ["keenable"] }],
				degraded: [],
				partialFailures: [],
				enginesUsed: ["keenable"],
				elapsedMs: 1,
			},
			10_000,
		);
		const outcome = await runSearch({ query: "ctx-cache", limit: 3 }, {}, runtime({ searchCache: cache }));
		assert.equal(stub.calls.length, 0);
		assert.deepEqual(
			outcome.hits.map((hit) => hit.url),
			["https://cached.example/1"],
		);
	});

	test("limiter：并发上限真的作用到搜索 fan-out", async () => {
		const original = ADAPTERS.keenable;
		let active = 0;
		let max = 0;
		ADAPTERS.keenable = async () => {
			active++;
			max = Math.max(max, active);
			await new Promise<void>((resolve) => setTimeout(resolve, 10));
			active--;
			return { rawHits: [], warnings: [] };
		};
		try {
			const rt = runtime({ limiter: new ProviderLimiter(1) });
			await Promise.all([
				runSearch({ query: "limit-search-1", limit: 3 }, {}, rt),
				runSearch({ query: "limit-search-2", limit: 3 }, {}, rt),
			]);
			assert.equal(max, 1, "同一 provider 的搜索调用必须串行");
		} finally {
			ADAPTERS.keenable = original;
		}
	});
});