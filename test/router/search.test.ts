import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { runSearch, toAnsweredOutcome } from "../../src/router/search.ts";
import { engineHealth } from "../../src/router/health.ts";
import { searchCache } from "../../src/router/cache.ts";
import { installFetchStub, withEnv } from "../helpers.ts";

const KEENABLE = "api.keenable.ai";
const TAVILY = "api.tavily.com";

const keenableBody = {
	results: [
		{ title: "K1", url: "https://shared.example/a", snippet: "k1" },
		{ title: "K2", url: "https://only-k.example/b", snippet: "k2" },
		{ title: "K3", url: "https://evil.example/x", snippet: "k3" },
	],
};
const tavilyBody = {
	results: [
		{ title: "T1", url: "https://www.shared.example/a/", content: "t1", published_date: "2026-11-25" },
		{ title: "T2", url: "https://only-t.example/c", content: "t2" },
	],
};

let stub: ReturnType<typeof installFetchStub>;

beforeEach(() => {
	stub = installFetchStub({ [KEENABLE]: { body: keenableBody }, [TAVILY]: { body: tavilyBody } });
	engineHealth.reset();
	searchCache.clear();
});
afterEach(() => stub.restore());

describe("runSearch: 多引擎", () => {
	test("两家都成功，同一 URL 合并引擎归因", async () => {
		await withEnv({ TAVILY_API_KEY: "test" }, async () => {
			const outcome = await runSearch({ query: "multi-1", limit: 5 });
			assert.deepEqual(outcome.enginesUsed.sort(), ["keenable", "tavily"]);
			const shared = outcome.hits.find((h) => h.url.includes("shared.example"));
			assert.deepEqual(shared?.engines.sort(), ["keenable", "tavily"]);
		});
	});

	test("成功但 0 结果的引擎仍算参与（R2）", async () => {
		stub.set(KEENABLE, { body: { results: [] } });
		await withEnv({ TAVILY_API_KEY: "test" }, async () => {
			const outcome = await runSearch({ query: "multi-2", limit: 5 });
			assert.ok(outcome.enginesUsed.includes("keenable"));
			assert.equal(outcome.hits.length, 2, "另一家结果不受影响");
		});
	});

	test("未配置 key 的引擎不进候选池", async () => {
		await withEnv({ TAVILY_API_KEY: undefined }, async () => {
			const outcome = await runSearch({ query: "multi-3", limit: 5 });
			assert.deepEqual(outcome.enginesUsed, ["keenable"]);
			assert.equal(stub.calls.some((c) => c.url.includes(TAVILY)), false);
		});
	});

	test("一家 429 → 部分失败，另一家结果照常返回", async () => {
		stub.set(KEENABLE, { status: 429, body: { code: "rate_limit_per_second", message: "slow" } });
		await withEnv({ TAVILY_API_KEY: "test" }, async () => {
			const outcome = await runSearch({ query: "multi-4", limit: 5 });
			assert.equal(outcome.partialFailures.length, 1);
			assert.equal(outcome.partialFailures[0]?.kind, "rate-limit");
			assert.ok(outcome.hits.length > 0);
		});
	});
});

describe("runSearch: 健康度", () => {
	test("被闸的引擎不再请求，且降级里如实上报", async () => {
		stub.set(KEENABLE, { status: 429, body: { code: "rate_limit_per_second" } });
		await withEnv({ TAVILY_API_KEY: "test" }, async () => {
			await runSearch({ query: "health-1", limit: 5 });
			stub.clear();
			const outcome = await runSearch({ query: "health-2", limit: 5 });
			assert.equal(stub.calls.some((c) => c.url.includes(KEENABLE)), false);
			assert.ok(outcome.degraded.some((note) => note.includes("keenable: skipped")));
		});
	});

	test("全部引擎冷却时按失败上报，而不是『换个说法』", async () => {
		await withEnv({ TAVILY_API_KEY: "test" }, async () => {
			stub.set(KEENABLE, { status: 429, body: { code: "rate_limit_per_second" } });
			stub.set(TAVILY, { status: 429, body: { detail: "slow" } });
			await runSearch({ query: "health-3", limit: 5 });
			stub.clear();
			const outcome = await runSearch({ query: "health-4", limit: 5 });
			assert.equal(outcome.hits.length, 0);
			assert.equal(outcome.partialFailures.length, 2);
			for (const failure of outcome.partialFailures) {
				assert.ok(failure.reason.includes("retry in"), `应告知等待时间：${failure.reason}`);
			}
			assert.equal(stub.calls.length, 0, "冷却期不应打上游");
		});
	});
});

describe("runSearch: 缓存", () => {
	test("相同请求命中缓存，不新增上游调用", async () => {
		await withEnv({ TAVILY_API_KEY: "test" }, async () => {
			await runSearch({ query: "cache-1", limit: 3 });
			const calls = stub.calls.length;
			await runSearch({ query: "cache-1", limit: 3 });
			assert.equal(stub.calls.length, calls);
		});
	});
});

describe("runSearch: in-flight 合并（#13）", () => {
	test("两个并发同 key 请求只打一次上游", async () => {
		await withEnv({ TAVILY_API_KEY: "test" }, async () => {
			const before = stub.calls.length;
			const [a, b] = await Promise.all([
				runSearch({ query: "inflight-1", limit: 3 }),
				runSearch({ query: "inflight-1", limit: 3 }),
			]);
			assert.equal(stub.calls.length - before, 2, "keenable + tavily 各一次（不是各两次）");
			assert.deepEqual(
				a.hits.map((hit) => hit.url).sort(),
				b.hits.map((hit) => hit.url).sort(),
				"并发调用应共享同一份结果",
			);
		});
	});
});

describe("runSearch: 取消与断言", () => {
	test("调用前已取消 → 立刻 abort 下游并抛 AbortError", async () => {
		const controller = new AbortController();
		controller.abort();
		await withEnv({ TAVILY_API_KEY: "test" }, async () => {
			await assert.rejects(
				() => runSearch({ query: "abort-1", limit: 2 }, { signal: controller.signal }),
				(error: Error) => error.name === "AbortError",
			);
			assert.ok(stub.calls.every((c) => c.aborted), "下游 signal 必须是已 abort 的");
		});
	});

	test("空 query 是开发者向断言（不是模型文案）", async () => {
		await assert.rejects(() => runSearch({ query: "   ", limit: 2 }), /must not be blank/);
	});
});

describe("runSearch: degraded 顺序", () => {
	test("按引擎 id 稳定排序", async () => {
		await withEnv({ TAVILY_API_KEY: "test" }, async () => {
			const outcome = await runSearch({
				query: "order-1",
				limit: 30,
				include_domains: ["shared.example", "only-k.example"],
			});
			const keenableAt = outcome.degraded.findIndex((n) => n.includes("keenable"));
			const tavilyAt = outcome.degraded.findIndex((n) => n.includes("tavily"));
			assert.ok(keenableAt >= 0 && tavilyAt >= 0 && keenableAt < tavilyAt, outcome.degraded.join(" | "));
		});
	});
});

test("多站只能本地过滤时，在同一次搜索里补足候选但维持最终 limit", async () => {
	const candidates = [
		"https://outside.example/0",
		"https://a.example/1",
		"https://b.example/2",
		"https://a.example/3",
		"https://b.example/4",
	];
	stub.set(KEENABLE, {
		body: ({ body }: { body: Record<string, unknown> | undefined }) => ({
			results: candidates.slice(0, Number(body?.max_results)).map((url, i) => ({ title: `Document ${i}`, url, snippet: "Excerpt" })),
		}),
	});
	const outcome = await runSearch({ query: "multi-site candidate headroom", limit: 3, include_domains: ["a.example", "b.example"] });
	assert.deepEqual(outcome.hits.map((hit) => hit.url), ["https://a.example/1", "https://b.example/2", "https://a.example/3"]);
	assert.equal(stub.calls.length, 1, "超取只调整原请求的条数，不为补候选另发请求");
});

describe("toAnsweredOutcome: 域名后置过滤（#1 兜底）", () => {
	test("上游放宽 include_domains 时，域外结果被丢弃并上报 domain-filtered", () => {
		const plan = {
			id: "exa" as const,
			request: {
				providerId: "exa" as const,
				native: { query: "x" },
				postFilters: [
					{
						field: "include_domains" as const,
						predicate: (url: string) => url.includes("good.example"),
						note: "filtered locally",
					},
				],
				notes: [],
				needsTimeBackstop: false,
				effectiveLimit: 10,
				costEstimate: { tier: 1 as const, credits: 1 },
			},
		};
		const notes: Parameters<typeof toAnsweredOutcome>[2] = [];
		const result = toAnsweredOutcome(
			plan,
			[
				{ url: "https://good.example/1", title: "good" },
				{ url: "https://evil.example/x", title: "relaxed" },
			],
			notes,
		);
		const titles = result.kind === "answered" ? result.hits.map((hit) => hit.title) : [];
		assert.deepEqual(titles, ["good"]);
		assert.ok(notes.some((note) => note.code === "domain-filtered" && note.before === 2 && note.after === 1));
	});
});

describe("toAnsweredOutcome: 时间兜底", () => {
	const plan = {
		id: "tavily" as const,
		request: {
			providerId: "tavily" as const,
			native: {},
			postFilters: [],
			notes: [],
			needsTimeBackstop: true,
			timeWindow: { after: "2026-11-20", before: "2026-11-26" },
			effectiveLimit: 10,
			costEstimate: { tier: 1 as const, credits: 1 },
		},
	};

	test("只丢弃 structured 且窗外的；无日期与估计值都保留并上报", () => {
		const notes: Parameters<typeof toAnsweredOutcome>[2] = [];
		const result = toAnsweredOutcome(
			plan,
			[
				{ url: "https://a/1", title: "in", publishedAt: "2026-11-22T00:00:00Z", publishedAtSource: "structured" },
				{ url: "https://a/2", title: "old", publishedAt: "2026-11-01T00:00:00Z", publishedAtSource: "structured" },
				{ url: "https://a/3", title: "undated" },
				{ url: "https://a/4", title: "estimated", publishedAt: "2026-10-01T00:00:00Z", publishedAtSource: "estimated" },
			],
			notes,
		);
		const titles = result.kind === "answered" ? result.hits.map((h) => h.title) : [];
		assert.deepEqual(titles.sort(), ["estimated", "in", "undated"]);
		assert.ok(notes.some((n) => n.code === "time-dropped" && n.count === 1));
		assert.ok(notes.some((n) => n.code === "time-estimated" && n.count === 1));
	});

	test("strict 引擎（needsTimeBackstop=false）不做兜底", () => {
		const notes: Parameters<typeof toAnsweredOutcome>[2] = [];
		const result = toAnsweredOutcome(
			{ ...plan, request: { ...plan.request, needsTimeBackstop: false } },
			[{ url: "https://a/1", title: "old", publishedAt: "2020-01-01T00:00:00Z", publishedAtSource: "structured" }],
			notes,
		);
		assert.equal(result.kind, "answered");
	});
});

describe("runSearch: 四家并行", () => {
	const DEEPSEEK = "api.deepseek.com";
	const EXA = "api.exa.ai";

	/** DeepSeek / Exa 的最小响应体（字段名分别对应各自 wrapper 的解析）。 */
	const fourRoutes = () => {
		stub.set(DEEPSEEK, { body: { query: "x", results: [{ title: "D1", url: "https://d.example/1", snippet: "d1" }] } });
		stub.set(EXA, { body: { results: [{ title: "E1", url: "https://e.example/1", snippet: "e1" }] } });
	};

	test("四家都配置时只有 primary 参与（DeepSeek 是按量计费的 backup）", async () => {
		fourRoutes();
		await withEnv({ TAVILY_API_KEY: "t", DEEPSEEK_API_KEY: "d", EXA_API_KEY: "e" }, async () => {
			const outcome = await runSearch({ query: "four-1", limit: 10 });
			assert.deepEqual(outcome.enginesUsed.sort(), ["exa", "keenable", "tavily"], "backup 不该被调用");
			assert.equal(stub.calls.some((c) => c.url.includes(DEEPSEEK)), false, "DeepSeek 一次都不该打");
			const titles = outcome.hits.map((h) => h.title);
			// T1 与 K1 指向同一 URL（shared.example/a），已被合并成一条，所以只看其余
			assert.ok(titles.includes("E1") && titles.includes("K1") && titles.includes("T2"), titles.join(","));
			const shared = outcome.hits.find((h) => h.url.includes("shared.example"));
			assert.deepEqual(shared?.engines.sort(), ["keenable", "tavily"], "被两家命中的 URL 保留共识归因");
		});
	});

	test("primary 全不可用时启用 backup：query 超过 DeepSeek 的 128 字符 → 跳过且原因可见", async () => {
		fourRoutes();
		await withEnv({ TAVILY_API_KEY: "t", DEEPSEEK_API_KEY: "d", EXA_API_KEY: "e" }, async () => {
			// 让 primary 全部失败，逼出 backup 段
			stub.set(KEENABLE, { status: 500, body: {} });
			stub.set(TAVILY, { status: 500, body: {} });
			stub.set(EXA, { status: 500, body: {} });
			const { engineHealth } = await import("../../src/router/health.ts");
			engineHealth.reset();
			const outcome = await runSearch({ query: "x".repeat(200), limit: 10 });
			assert.equal(outcome.enginesUsed.includes("deepseek"), false);
			assert.ok(
				outcome.degraded.some((note) => note.includes("deepseek: skipped for this request")),
				outcome.degraded.join(" | "),
			);
			assert.equal(stub.calls.some((c) => c.url.includes(DEEPSEEK)), false, "不该白打一次必然失败的请求");
		});
	});
});

describe("runSearch: 自适应 fan-out", () => {
	const DEEPSEEK = "api.deepseek.com";
	const EXA = "api.exa.ai";

	test("首批足够时只跑最便宜的少数 primary，不扩展、不打 backup", async () => {
		// 首批 = keenable(tier0) + exa(tier1)；两家都返回足量去重命中 → 足够
		stub.set(EXA, {
			body: {
				results: [
					{ title: "E1", url: "https://e1.example/1", snippet: "e1" },
					{ title: "E2", url: "https://e2.example/2", snippet: "e2" },
					{ title: "E3", url: "https://e3.example/3", snippet: "e3" },
				],
			},
		});
		await withEnv({ TAVILY_API_KEY: "t", EXA_API_KEY: "e", DEEPSEEK_API_KEY: "d" }, async () => {
			const outcome = await runSearch({ query: "adaptive-enough", limit: 10 });
			assert.deepEqual(outcome.enginesUsed.sort(), ["exa", "keenable"], "只跑首批两家");
			assert.equal(stub.calls.some((c) => c.url.includes(TAVILY)), false, "首批足够，Tavily 不该被扩展调用");
			assert.equal(stub.calls.some((c) => c.url.includes(DEEPSEEK)), false, "backup 不该被调用");
		});
	});

	test("首批不足时扩展其余 primary，但仍不打 backup", async () => {
		// exa 只返回 1 条，keenable 3 条 → 去重 4 < 5，触发扩展 Tavily
		stub.set(EXA, { body: { results: [{ title: "E1", url: "https://e.example/1", snippet: "e1" }] } });
		await withEnv({ TAVILY_API_KEY: "t", EXA_API_KEY: "e", DEEPSEEK_API_KEY: "d" }, async () => {
			const outcome = await runSearch({ query: "adaptive-escalate", limit: 10 });
			assert.ok(stub.calls.some((c) => c.url.includes(TAVILY)), "首批不足 → 应扩展 Tavily");
			assert.equal(stub.calls.some((c) => c.url.includes(DEEPSEEK)), false, "primary 有应答时不打 backup");
			assert.ok(outcome.enginesUsed.includes("tavily"));
		});
	});
});

describe("runSearch: 操作符与引擎对齐", () => {
	const DEEPSEEK = "api.deepseek.com";

	test("site:/after:/lang: 被剥离后：Tavily 走原生参数（primary），DeepSeek 写回 query（backup）", async () => {
		await withEnv({ TAVILY_API_KEY: "t", DEEPSEEK_API_KEY: "d" }, async () => {
			const outcome = await runSearch({
				query: "rust site:tokio.rs lang:zh after:7d",
				limit: 5,
			});

			// 第一段只该看到 Tavily（primary）；DeepSeek 属 backup，不该被调用
			assert.equal(stub.calls.some((c) => c.url.includes(DEEPSEEK)), false, "primary 能用时不该打 backup");
			const tavily = stub.calls.find((c) => c.url.includes(TAVILY))?.body as Record<string, unknown>;
			assert.deepEqual(tavily?.include_domains, ["tokio.rs"], "Tavily 走结构化字段");
			assert.equal(typeof tavily?.start_date, "string", "日期也在结构化字段里");
			assert.equal(String(tavily?.query).includes("site:"), false, "操作符不应污染关键词匹配");
			assert.equal(String(tavily?.query).includes("lang:"), false);

			assert.ok(
				outcome.degraded.some((note) => note.includes("tavily: lang is not supported")),
				`不支持的 lang 必须上报：${outcome.degraded.join(" | ")}`,
			);
		});
	});

	test("primary 全不可用时 backup 收到写回 query 的操作符", async () => {
		stub.set(KEENABLE, { status: 500, body: {} });
		stub.set(TAVILY, { status: 500, body: {} });
		await withEnv({ TAVILY_API_KEY: "t", DEEPSEEK_API_KEY: "d", EXA_API_KEY: undefined }, async () => {
			const { engineHealth } = await import("../../src/router/health.ts");
			engineHealth.reset();
			await runSearch({ query: "rust site:tokio.rs lang:zh after:7d", limit: 5 });
			const deepseek = stub.calls.find((c) => c.url.includes(DEEPSEEK))?.body as Record<string, unknown>;
			const q = String(deepseek?.query);
			assert.ok(q.startsWith("rust "), q);
			assert.ok(q.includes("site:tokio.rs"), q);
			assert.ok(q.includes("lang:zh"), q);
			assert.match(q, /after:\d{4}-\d{2}-\d{2}/, q);
		});
	});

	test("只剩操作符的 query 在工具层被拦（此处验证 canonical 层面为空）", async () => {
		await withEnv({ TAVILY_API_KEY: "t" }, async () => {
			const { toCanonical } = await import("../../src/contract/canonical.ts");
			assert.equal(toCanonical({ query: "site:a.com", limit: 5 }).query, "");
		});
	});
});
