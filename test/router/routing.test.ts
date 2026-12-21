/**
 * 路由策略：primary / backup 两段式。
 *
 * 需求背景：DeepSeek 按量计费，**只在其他引擎都不可用时**才允许使用。
 * 这条策略必须可测，否则"顺手改成全并行"会让账单悄悄涨上去。
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { ADAPTERS } from "../../src/adapters/index.ts";
import { MANIFESTS, PROVIDER_IDS } from "../../src/contract/capabilities/index.ts";
import { engineHealth } from "../../src/router/health.ts";
import { searchCache } from "../../src/router/cache.ts";
import { FETCH_LADDER, PROVIDERS } from "../../src/providers.ts";
import { runSearch } from "../../src/router/search.ts";
import { installFetchStub, withEnv } from "../helpers.ts";

const KEENABLE = "api.keenable.ai";
const TAVILY = "api.tavily.com";
const EXA = "api.exa.ai";
const DEEPSEEK = "api.deepseek.com";
const ALL_KEYS = { TAVILY_API_KEY: "t", EXA_API_KEY: "e", DEEPSEEK_API_KEY: "d" };

let stub: ReturnType<typeof installFetchStub>;

const okBody = (title: string) => ({
	results: [{ title, url: `https://${title}.example/1`, snippet: "s", content: "c", text: "t", raw_content: "r" }],
	statuses: [{ id: `https://${title}.example/1`, status: "success" }],
	failed_results: [],
});

beforeEach(() => {
	stub = installFetchStub({
		[KEENABLE]: { body: okBody("k") },
		[TAVILY]: { body: okBody("t") },
		[EXA]: { body: okBody("e") },
		[DEEPSEEK]: { body: { query: "x", results: [{ title: "d", url: "https://d.example/1", snippet: "s" }] } },
	});
	engineHealth.reset();
	searchCache.clear();
});
afterEach(() => stub.restore());

const calledHosts = () => stub.calls.map((c) => new URL(c.url).host);

describe("角色声明", () => {
	test("DeepSeek 是唯一的 backup，其余都是 primary", () => {
		const backups = PROVIDER_IDS.filter((id) => MANIFESTS[id].role === "backup");
		assert.deepEqual(backups, ["deepseek"], `实际 backup：${backups.join(",")}`);
	});
});

describe("provider registry（真正的单一来源）", () => {
	test("抓取阶梯从 registry 派生，顺序与 manifest role / fetchPriority 一致", () => {
		assert.deepEqual(FETCH_LADDER, ["keenable", "tavily", "exa", "deepseek"]);
		const primaries = FETCH_LADDER.filter((id) => MANIFESTS[id].role !== "backup");
		const backups = FETCH_LADDER.filter((id) => MANIFESTS[id].role === "backup");
		assert.deepEqual(primaries, ["keenable", "tavily", "exa"], "primary 段必须在前");
		assert.deepEqual(backups, ["deepseek"], "backup 段必须在后");
		for (let i = 1; i < primaries.length; i++) {
			assert.ok(
				(PROVIDERS[primaries[i - 1] as (typeof primaries)[number]].fetchPriority as number) <
					(PROVIDERS[primaries[i] as (typeof primaries)[number]].fetchPriority as number),
				"primary 段必须按 fetchPriority 升序",
			);
		}
	});

	test("manifest.fetch ↔ fetchAdapter ↔ fetchPriority 三向一致（加引擎不会漏改）", () => {
		for (const id of PROVIDER_IDS) {
			const spec = PROVIDERS[id];
			assert.equal(Boolean(spec.manifest.fetch), Boolean(spec.fetchAdapter), `${id}: fetch 能力与 adapter`);
			assert.equal(
				Boolean(spec.fetchAdapter),
				spec.fetchPriority !== undefined,
				`${id}: adapter 与阶梯优先级`,
			);
			assert.ok(Array.isArray(spec.searchNativeKeys) && Array.isArray(spec.fetchNativeKeys), `${id}: native keys 可枚举`);
		}
	});
});

describe("搜索：primary 能用时绝不打 backup", () => {
	test("primary 正常返回时 DeepSeek 零调用", async () => {
		await withEnv(ALL_KEYS, async () => {
			const outcome = await runSearch({ query: "route-1", limit: 5 });
			assert.deepEqual(outcome.enginesUsed.sort(), ["exa", "keenable", "tavily"]);
			assert.equal(calledHosts().includes(DEEPSEEK), false, calledHosts().join(","));
		});
	});

	test("primary 正常但 0 结果时也不打 backup（省钱的边界）", async () => {
		stub.set(KEENABLE, { body: { results: [] } });
		stub.set(TAVILY, { body: { results: [], failed_results: [] } });
		stub.set(EXA, { body: { results: [], statuses: [] } });
		await withEnv(ALL_KEYS, async () => {
			const outcome = await runSearch({ query: "route-2", limit: 5 });
			assert.equal(outcome.hits.length, 0);
			assert.equal(calledHosts().includes(DEEPSEEK), false, "primary 能应答（只是没命中）就不该花钱");
		});
	});
});

describe("搜索：primary 全不可用时才启用 backup", () => {
	test("三家 primary 都失败 → DeepSeek 参与并给出结果", async () => {
		stub.set(KEENABLE, { status: 500, body: {} });
		stub.set(TAVILY, { status: 500, body: {} });
		stub.set(EXA, { status: 500, body: {} });
		await withEnv(ALL_KEYS, async () => {
			const outcome = await runSearch({ query: "route-3", limit: 5 });
			assert.deepEqual(outcome.enginesUsed, ["deepseek"]);
			assert.equal(outcome.hits.length, 1);
			assert.ok(calledHosts().includes(DEEPSEEK));
		});
	});

	test("primary 全被健康度闸门挡住 → DeepSeek 参与", async () => {
		for (const id of ["keenable", "tavily", "exa"] as const) engineHealth.recordFailure(id, "hard", "test");
		await withEnv(ALL_KEYS, async () => {
			const outcome = await runSearch({ query: "route-4", limit: 5 });
			assert.deepEqual(outcome.enginesUsed, ["deepseek"]);
			assert.ok(
				outcome.degraded.some((d) => d.includes("keenable: skipped")),
				outcome.degraded.join("|"),
			);
		});
	});

	test("primary 池为空（无 key 且 Keenable 被闸）时直接走 backup", async () => {
		// 注意：Keenable 不需要 key，永远在 primary 池里，所以"只有 DeepSeek 可配"
		// 这个场景只能通过健康度闸门构造出来。
		engineHealth.recordFailure("keenable", "hard", "test");
		await withEnv({ DEEPSEEK_API_KEY: "d", TAVILY_API_KEY: undefined, EXA_API_KEY: undefined }, async () => {
			const outcome = await runSearch({ query: "route-5", limit: 5 });
			assert.deepEqual(outcome.enginesUsed, ["deepseek"]);
			assert.ok(outcome.degraded.some((d) => d.includes("keenable: skipped")), outcome.degraded.join("|"));
		});
	});

	test("用了 backup 的结果不写缓存（避免降级产物顶替 primary 5 分钟）", async () => {
		stub.set(KEENABLE, { status: 500, body: {} });
		stub.set(TAVILY, { status: 500, body: {} });
		stub.set(EXA, { status: 500, body: {} });
		await withEnv(ALL_KEYS, async () => {
			await runSearch({ query: "route-6", limit: 5 });
			// 让 primary 恢复，同一 query 必须重新请求（如果被缓存就会命中旧结果）
			stub.set(KEENABLE, { body: okBody("k") });
			stub.set(TAVILY, { body: okBody("t") });
			stub.set(EXA, { body: okBody("e") });
			engineHealth.reset();
			const callsBefore = stub.calls.length;
			const outcome = await runSearch({ query: "route-6", limit: 5 });
			assert.ok(stub.calls.length > callsBefore, "不该命中 backup 期间的缓存");
			assert.ok(outcome.enginesUsed.includes("keenable"));
		});
	});
});

describe("没有引擎能应答：原因必须是真的", () => {
	test("本次不支持（query 超长）不能报成 temporarily unavailable", async () => {
		// Keenable 被闸 → primary 为空；DeepSeek 的 maxQueryChars=128 → skipped。
		// 早先这里只找 `benched` note，`skipped` 会退化成 "temporarily unavailable"，
		// 唯一可执行的修复建议（"shorten the query"）随之丢失。
		engineHealth.recordFailure("keenable", "hard", "test");
		await withEnv({ DEEPSEEK_API_KEY: "d", TAVILY_API_KEY: undefined, EXA_API_KEY: undefined }, async () => {
			const outcome = await runSearch({ query: "x".repeat(200), limit: 5 });
			assert.equal(outcome.hits.length, 0);
			const deepseek = outcome.partialFailures.find((failure) => failure.engine === "deepseek");
			assert.ok(deepseek, JSON.stringify(outcome.partialFailures));
			assert.equal(deepseek.reason.includes("temporarily unavailable"), false, deepseek.reason);
			assert.match(deepseek.reason, /accepts at most 128/);
			assert.ok(
				outcome.degraded.some((d) => d.includes("deepseek: skipped for this request")),
				outcome.degraded.join("|"),
			);
		});
	});

	test("早退路径不丢 query 层面的冲突说明", async () => {
		engineHealth.recordFailure("keenable", "hard", "test");
		await withEnv({ DEEPSEEK_API_KEY: "d", TAVILY_API_KEY: undefined, EXA_API_KEY: undefined }, async () => {
			const outcome = await runSearch({
				query: `${"x".repeat(200)} after:2025-01-01`,
				published_after: "2025-06-01",
				limit: 5,
			});
			assert.ok(
				outcome.degraded.some((d) => d.startsWith("query:")),
				`conflicts 必须出现在 degraded：${outcome.degraded.join("|")}`,
			);
		});
	});

	test("全部被闸时仍带恢复时间（原有行为不回退）", async () => {
		engineHealth.recordFailure("keenable", "hard", "test");
		engineHealth.recordFailure("deepseek", "hard", "test");
		await withEnv({ DEEPSEEK_API_KEY: "d", TAVILY_API_KEY: undefined, EXA_API_KEY: undefined }, async () => {
			const outcome = await runSearch({ query: "route-benched", limit: 5 });
			assert.ok(outcome.partialFailures.length >= 1);
			assert.ok(
				outcome.partialFailures.every((failure) => failure.reason.includes("retry in")),
				JSON.stringify(outcome.partialFailures),
			);
		});
	});
});

describe("adapter 抛出非 Abort 异常 = 本进程缺陷", () => {
	test("连续两次 unexpected failure 不会熔断引擎（代码 bug 不是上游故障）", async () => {
		const original = ADAPTERS.keenable;
		ADAPTERS.keenable = () => {
			throw new TypeError("boom");
		};
		try {
			await withEnv({ TAVILY_API_KEY: undefined, EXA_API_KEY: undefined, DEEPSEEK_API_KEY: undefined }, async () => {
				await runSearch({ query: "internal-1", limit: 5 });
				const outcome = await runSearch({ query: "internal-2", limit: 5 });
				assert.equal(engineHealth.gateFor("keenable"), undefined, "代码缺陷不该把健康引擎熔断");
				assert.ok(
					outcome.partialFailures.some((failure) => failure.reason.includes("unexpected failure")),
					JSON.stringify(outcome.partialFailures),
				);
			});
		} finally {
			ADAPTERS.keenable = original;
		}
	});
});
