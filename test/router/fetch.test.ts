import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import {
	PAGE_CACHE_MAX_CHARS,
	PAGE_CACHE_MAX_ENTRIES,
	PAGE_CACHE_MAX_TOTAL_CHARS,
	PageCache,
	fetchShareKey,
	runFetch,
} from "../../src/router/fetch.ts";
import { EngineHealth } from "../../src/router/health.ts";
import { ProviderLimiter } from "../../src/router/limiter.ts";
import { fetchRuntime, installFetchStub, withEnv } from "../helpers.ts";

const KEENABLE = "api.keenable.ai";
const TAVILY = "api.tavily.com";
const EXA = "api.exa.ai";

let stub: ReturnType<typeof installFetchStub>;
let health: EngineHealth;
let cache: PageCache;

beforeEach(() => {
	stub = installFetchStub();
	health = new EngineHealth(() => 0);
	cache = new PageCache(() => 0);
});
afterEach(() => stub.restore());

/** 从请求体里取出 urls，像真实服务端一样只回这些 URL。 */
const requested = (req: { body: Record<string, unknown> | undefined }): string[] =>
	(req.body?.urls as string[] | undefined) ?? [];

/** Keenable 的抓取响应形状（逐页 error）。 */
const keenableOk =
	(content = "keenable body") =>
	(req: { body: Record<string, unknown> | undefined }) => ({
		results: requested(req).map((url) => ({ url, content, title: `T ${url}` })),
	});
const keenableError =
	(status: number) =>
	(req: { body: Record<string, unknown> | undefined }) => ({
		results: requested(req).map((url) => ({ url, error: { status, message: `HTTP ${status}` } })),
	});
// 注意：Tavily 的正文 wire 字段是 `raw_content`（wrapper 会映射成 content）
const tavilyOk = (req: { body: Record<string, unknown> | undefined }) => ({
	results: requested(req).map((url) => ({ url, raw_content: "tavily body" })),
	failed_results: [],
});

describe("阶梯：按级推进", () => {
	test("第 1 级成功即止，不碰后面的引擎", async () => {
		stub.set(KEENABLE, { body: keenableOk() });
		const outcome = await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache }));
		assert.equal(outcome.pages[0]?.content, "keenable body");
		assert.equal(outcome.pages[0]?.engine, "keenable");
		assert.equal(stub.calls.length, 1, "只调用一次");
	});

	test("hard 失败（404）**不再往下一级**：换家也白花钱", async () => {
		stub.set(KEENABLE, { body: keenableError(404) });
		stub.set(TAVILY, { body: tavilyOk });
		await withEnv({ TAVILY_API_KEY: "t" }, async () => {
			const outcome = await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache }));
			assert.equal(outcome.pages[0]?.content, undefined);
			assert.match(String(outcome.pages[0]?.reason), /HTTP 404/);
			assert.equal(stub.calls.some((c) => c.url.includes(TAVILY)), false, "不该再打 Tavily");
		});
	});

	test("soft 失败（5xx）继续下一级，并留下完整轨迹", async () => {
		stub.set(KEENABLE, { status: 503, body: {} });
		stub.set(TAVILY, { body: tavilyOk });
		await withEnv({ TAVILY_API_KEY: "t" }, async () => {
			const outcome = await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache }));
			assert.equal(outcome.pages[0]?.content, "tavily body");
			assert.equal(outcome.pages[0]?.engine, "tavily");
			const attempts = outcome.pages[0]?.attempts.map((a) => `${a.engine}:${a.result}`).join(",");
			assert.equal(attempts, "keenable:failed,tavily:ok", attempts);
		});
	});

	test("批量：3 个 URL 在第 1 级整批失败 → 第 2 级整批成功（2 次调用，不是 6 次）", async () => {
		const urls = ["https://a.example/1", "https://b.example/2", "https://c.example/3"];
		stub.set(KEENABLE, { status: 500, body: {} });
		stub.set(TAVILY, { body: tavilyOk });
		await withEnv({ TAVILY_API_KEY: "t" }, async () => {
			const outcome = await runFetch({ urls }, {}, fetchRuntime({ health, pageCache: cache }));
			assert.equal(outcome.pages.filter((p) => p.content).length, 3);
			assert.equal(stub.calls.length, 2, `调用次数：${stub.calls.length}`);
		});
	});

	test("逐 URL 隔离：一页成功、一页 404 不影响彼此", async () => {
		stub.set(KEENABLE, {
			body: (req: { body: Record<string, unknown> | undefined }) => ({
				results: requested(req).map((url) =>
					url.includes("gone.example")
						? { url, error: { status: 404, message: "not found" } }
						: { url, content: "good", title: "OK" },
				),
			}),
		});
		const outcome = await runFetch({ urls: ["https://ok.example/1", "https://gone.example/2"] }, {}, fetchRuntime({ health, pageCache: cache }));
		assert.equal(outcome.pages[0]?.content, "good");
		assert.equal(outcome.pages[1]?.content, undefined);
		assert.match(String(outcome.pages[1]?.reason), /not found/);
	});

	test("健康度闸门打开的引擎被跳过，并如实上报", async () => {
		health.recordFailure("keenable", "hard", "bad key");
		stub.set(TAVILY, { body: tavilyOk });
		await withEnv({ TAVILY_API_KEY: "t" }, async () => {
			const outcome = await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache }));
			assert.equal(outcome.pages[0]?.engine, "tavily");
			assert.ok(outcome.degraded.some((d) => d.includes("keenable: skipped")), outcome.degraded.join("|"));
			assert.equal(stub.calls.some((c) => c.url.includes(KEENABLE)), false);
		});
	});

	test("只配了 3 家时最多 3 次尝试（没有第 4 级可换）", async () => {
		stub.set(KEENABLE, { status: 500, body: {} });
		stub.set(TAVILY, { status: 500, body: {} });
		stub.set(EXA, { status: 500, body: {} });
		await withEnv({ TAVILY_API_KEY: "t", EXA_API_KEY: "e" }, async () => {
			const outcome = await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache }));
			const tried = outcome.pages[0]?.attempts.filter((a) => a.result === "failed").length ?? 0;
			assert.equal(tried, 3, `尝试次数：${tried}`);
		});
	});

	test("参数问题不执行任何调用", async () => {
		const outcome = await runFetch({ urls: ["ftp://a.example/x"] }, {}, fetchRuntime({ health, pageCache: cache }));
		assert.ok(outcome.invalid);
		assert.equal(stub.calls.length, 0);
	});
});

describe("阶梯：同一级不重复打软失败 URL（审计 C1）", () => {
	test("混合成功/失败批次：Keenable 只被调用一次", async () => {
		stub.set(KEENABLE, {
			body: (req: { body: Record<string, unknown> | undefined }) => ({
				results: requested(req).map((url) =>
					url.includes("/ok")
						? { url, content: "ok", title: "OK" }
						: { url, error: { status: 500, message: "boom" } },
				),
			}),
		});
		const before = stub.calls.length;
		// 带 key 时 Keenable 一次收 20 个；无 key 时适配器内部按 1 个分块（那是上游限制，
		// 不是阶梯重复）。这里要验证的是**阶梯**不重复组批。
		let out: Awaited<ReturnType<typeof runFetch>> | undefined;
		await withEnv({ KEENABLE_API_KEY: "k" }, async () => {
			out = await runFetch(
				{ urls: ["https://a.example/ok", "https://b.example/bad"] },
				{}, fetchRuntime({ health, pageCache: cache }));
		});
		assert.equal(stub.calls.length - before, 1, "同一批只能打一次 Keenable");
		assert.equal(
			out?.pages[1]?.attempts.filter((attempt) => attempt.engine === "keenable").length,
			1,
			"软失败 URL 不能被本级重新组批",
		);
	});

	test("Exa 无正文软失败也不会被 Exa 再打一次", async () => {
		stub.set(EXA, {
			body: (req: { body: Record<string, unknown> | undefined }) => {
				const urls = requested(req);
				return {
					results: urls.map((url) =>
						url.includes("/ok")
							? { url, title: "A", text: "ok" }
							: { url, title: "B", summary: "summary only" },
					),
					statuses: urls.map((url) => ({ id: url, status: "success" })),
				};
			},
		});
		let out: Awaited<ReturnType<typeof runFetch>> | undefined;
		await withEnv({ EXA_API_KEY: "e" }, async () => {
			out = await runFetch(
				{ urls: ["https://a.example/ok", "https://b.example/bad"] },
				{}, fetchRuntime({ health, pageCache: cache }));
		});
		assert.equal(stub.calls.filter((call) => call.url.includes(EXA)).length, 1);
		assert.equal(
			out?.pages[1]?.attempts.filter((attempt) => attempt.engine === "exa").length,
			1,
		);
	});
});

describe("缓存与缓存回取", () => {
	test("第二次抓同一 URL 不再发请求", async () => {
		stub.set(KEENABLE, { body: keenableOk("x".repeat(500)) });
		await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache }));
		const calls = stub.calls.length;
		const second = await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache }));
		assert.equal(stub.calls.length, calls);
		assert.equal(second.pages[0]?.cached, true);
	});

	test("带更大的 max_chars 再读一次仍走缓存（不重复抓取、不重复计费）", async () => {
		stub.set(KEENABLE, { body: keenableOk("y".repeat(3000)) });
		await runFetch({ urls: ["https://a.example/1"], max_chars: 1_000 }, {}, fetchRuntime({ health, pageCache: cache }));
		const calls = stub.calls.length;
		const second = await runFetch({ urls: ["https://a.example/1"], max_chars: 5_000 }, {}, fetchRuntime({ health, pageCache: cache }));
		assert.equal(stub.calls.length, calls, "缓存键不含 max_chars");
		assert.equal(second.pages[0]?.content?.length, 3_000, "缓存里是全文，截断只在呈现层做");
	});

	test("失败不入缓存，下次会重试", async () => {
		stub.set(KEENABLE, { body: keenableError(500) });
		stub.set(TAVILY, { status: 500, body: {} });
		stub.set(EXA, { status: 500, body: {} });
		await withEnv({ TAVILY_API_KEY: "t", EXA_API_KEY: "e" }, async () => {
			await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache }));
			const calls = stub.calls.length;
			await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health: new EngineHealth(() => 0), pageCache: cache }));
			assert.ok(stub.calls.length > calls, "失败不应被缓存");
		});
	});

	test("TTL 到期后重新抓取", async () => {
		let now = 0;
		const clocked = new PageCache(() => now);
		stub.set(KEENABLE, { body: keenableOk() });
		await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: clocked }));
		now = 7 * 60 * 60_000;
		const calls = stub.calls.length;
		await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: clocked }));
		assert.ok(stub.calls.length > calls);
	});
});

describe("#8 抓取超时：健康度与轨迹", () => {
	test("在飞引擎记 soft failure、attempts 留痕；两次后才上闸", async () => {
		stub.set(KEENABLE, { body: new Promise(() => {}) });
		const first = await runFetch({ url: "https://a.example/1" }, {}, fetchRuntime({ health, pageCache: cache, deadlineMs: 20 }));
		const attempt = first.pages[0]?.attempts.at(-1);
		assert.equal(first.pages[0]?.reason, "timed out after 20ms");
		assert.equal(attempt?.engine, "keenable", "必须能看到是哪一级超时");
		assert.equal(attempt?.result, "failed");
		assert.match(attempt?.reason ?? "", /timed out/);
		assert.equal(health.gateFor("keenable"), undefined, "首次超时只累计，不立刻熔断");

		await runFetch({ url: "https://a.example/2" }, {}, fetchRuntime({ health, pageCache: cache, deadlineMs: 20 }));
		assert.notEqual(health.gateFor("keenable"), undefined, "连续超时必须上闸");
	});

	test("用户取消不记健康度", async () => {
		stub.set(KEENABLE, { body: new Promise(() => {}) });
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(
			runFetch({ url: "https://a.example/1" }, { signal: controller.signal }, fetchRuntime({ health, pageCache: cache, deadlineMs: 20 })),
			/abort/i,
		);
		assert.equal(health.gateFor("keenable"), undefined);
	});
});

describe("取消", () => {
	test("调用前已取消 → 立刻 abort 并抛 AbortError", async () => {
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(
			() => runFetch({ urls: ["https://a.example/1"] }, { signal: controller.signal }, fetchRuntime({ health, pageCache: cache })),
			(error: Error) => error.name === "AbortError",
		);
	});
});

describe("重定向归因（真实验证时发现的 bug）", () => {
	/** 实测：Keenable 对 https://www.rust-lang.org/ 返回 https://rust-lang.org/ */
	const redirected = (req: { body: Record<string, unknown> | undefined }) => ({
		results: requested(req).map((url) => ({
			url: url.replace("://www.", "://"),
			content: "redirected body",
			title: "Redirected",
		})),
	});

	test("provider 返回重定向后的 URL 时，结果仍归因到请求的 URL", async () => {
		stub.set(KEENABLE, { body: redirected });
		const outcome = await runFetch({ urls: ["https://www.example.com/"] }, {}, fetchRuntime({ health, pageCache: cache }));
		assert.equal(outcome.pages[0]?.url, "https://www.example.com/", "键是请求的 URL");
		assert.equal(outcome.pages[0]?.finalUrl, "https://example.com/", "重定向后的地址进 finalUrl");
		assert.equal(outcome.pages[0]?.content, "redirected body");
	});

	test("归因成功就不会向下一级重复抓取（否则多花一次钱）", async () => {
		stub.set(KEENABLE, { body: redirected });
		stub.set(TAVILY, { body: tavilyOk });
		await withEnv({ TAVILY_API_KEY: "t" }, async () => {
			const outcome = await runFetch({ urls: ["https://www.example.com/"] }, {}, fetchRuntime({ health, pageCache: cache }));
			assert.equal(stub.calls.length, 1, `只应调用一次，实际 ${stub.calls.length}`);
			assert.equal(outcome.pages[0]?.engine, "keenable");
			assert.equal(outcome.pages[0]?.attempts.map((a) => `${a.engine}:${a.result}`).join(","), "keenable:ok");
		});
	});
});

describe("小批量引擎（maxBatch=1）在一级内必须处理完所有 URL", () => {
	test("DeepSeek 只有它可用时，两个 URL 都能被它抓到（不是只抓第一个）", async () => {
		// 闸掉前三家，只剩 deepseek
		health.recordFailure("keenable", "hard", "test");
		health.recordFailure("tavily", "hard", "test");
		health.recordFailure("exa", "hard", "test");

		stub.set("api.deepseek.com", {
			body: (req: { body: Record<string, unknown> | undefined }) => ({
				url: String(req.body?.url ?? ""),
				title: "D",
				content: "deepseek body",
			}),
		});

		await withEnv({ DEEPSEEK_API_KEY: "d" }, async () => {
			const outcome = await runFetch(
				{ urls: ["https://a.example/1", "https://b.example/2"] },
				{}, fetchRuntime({ health, pageCache: cache }));
			assert.equal(outcome.pages.filter((p) => p.content).length, 2, JSON.stringify(outcome.pages.map((p) => p.reason)));
			assert.ok(outcome.pages.every((p) => p.engine === "deepseek"));
			assert.equal(stub.calls.filter((c) => c.url.includes("api.deepseek.com")).length, 2, "两次单条调用");
		});
	});
});

describe("#19 primary 上限 3 次，backup 只在前面全失败后才轮到", () => {
	test("三条 primary 都软失败 → 第 4 级（DeepSeek）真的被打，且只多试一次", async () => {
		// 旧实现把 backup 也算进"每 URL 3 次"上限，于是这个场景下 DeepSeek 永远
		// 进不去 —— 而那正是 manifest 里 role=backup 唯一该出场的条件（docs 02 §4.2）。
		const DEEPSEEK = "api.deepseek.com";
		stub.set(KEENABLE, { status: 500, body: {} });
		stub.set(TAVILY, { status: 500, body: {} });
		stub.set(EXA, { status: 500, body: {} });
		stub.set(DEEPSEEK, { status: 500, body: {} });
		await withEnv({ TAVILY_API_KEY: "t", EXA_API_KEY: "e", DEEPSEEK_API_KEY: "d" }, async () => {
			const outcome = await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache }));
			const tried = outcome.pages[0]?.attempts.filter((a) => a.result === "failed").length ?? 0;
			assert.equal(tried, 4, `实际尝试 ${tried} 次`);
			assert.equal(stub.calls.filter((c) => c.url.includes(DEEPSEEK)).length, 1, "backup 只试一次");
			assert.deepEqual(
				outcome.pages[0]?.attempts.map((attempt) => attempt.engine),
				["keenable", "tavily", "exa", "deepseek"],
			);
		});
	});

	test("前三级里有人被闸：backup 仍然只在前三级都失败后出场", async () => {
		const DEEPSEEK = "api.deepseek.com";
		health.recordFailure("tavily", "hard", "test");
		stub.set(KEENABLE, { status: 500, body: {} });
		stub.set(EXA, { status: 500, body: {} });
		stub.set(DEEPSEEK, { body: { results: [], content: "ok" } });
		await withEnv({ TAVILY_API_KEY: "t", EXA_API_KEY: "e", DEEPSEEK_API_KEY: "d" }, async () => {
			const outcome = await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache }));
			assert.equal(outcome.pages[0]?.engine, "deepseek");
			assert.ok(stub.calls.some((c) => c.url.includes(DEEPSEEK)));
		});
	});
});

describe("#13 抓取 in-flight 合并", () => {
	test("相同 URL + max_chars 的并发请求只打一次上游", async () => {
		stub.set(KEENABLE, { body: keenableOk("inflight body") });
		const before = stub.calls.length;
		const [a, b] = await Promise.all([
			runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache })),
			runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache })),
		]);
		assert.equal(stub.calls.length - before, 1, "并发相同请求必须共享一次抓取");
		assert.equal(a.pages[0]?.content, b.pages[0]?.content);
	});

	test("URL 顺序不同不合并（pages 必须对齐各自的请求顺序）", async () => {
		stub.set(KEENABLE, {
			body: (req: { body: Record<string, unknown> | undefined }) => ({
				results: requested(req).map((url) => ({ url, title: "T", content: "c" })),
			}),
		});
		const before = stub.calls.length;
		// 带 key：Keenable 一次收 20 个；无 key 时适配器内部按 1 个分块会干扰调用计数
		let a: Awaited<ReturnType<typeof runFetch>> | undefined;
		let b: Awaited<ReturnType<typeof runFetch>> | undefined;
		await withEnv({ KEENABLE_API_KEY: "k" }, async () => {
			[a, b] = await Promise.all([
				runFetch({ urls: ["https://a.example/1", "https://b.example/2"] }, {}, fetchRuntime({ health, pageCache: cache })),
				runFetch({ urls: ["https://b.example/2", "https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache })),
			]);
		});
		assert.equal(stub.calls.length - before, 2, "顺序不同不能被 in-flight 合并");
		assert.deepEqual(a?.pages.map((page) => page.url), ["https://a.example/1", "https://b.example/2"]);
		assert.deepEqual(b?.pages.map((page) => page.url), ["https://b.example/2", "https://a.example/1"]);
	});

	test("max_chars 不同不合并（避免把低上限的结果顶替给高上限）", async () => {
		stub.set(KEENABLE, { body: keenableOk("different caps") });
		const before = stub.calls.length;
		await Promise.all([
			runFetch({ url: "https://a.example/1", max_chars: 1_000 }, {}, fetchRuntime({ health, pageCache: cache })),
			runFetch({ url: "https://a.example/1", max_chars: 5_000 }, {}, fetchRuntime({ health, pageCache: cache })),
		]);
		assert.equal(stub.calls.length - before, 2);
	});

	test("候选池不同不合并（并发期间写入新 key 时，两边不该共享同一份工作）", async () => {
		stub.set(KEENABLE, { body: keenableOk("pool a") });
		stub.set(TAVILY, { body: tavilyOk });
		const before = stub.calls.length;
		const [a, b] = await Promise.all([
			runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache, providers: () => ["keenable"] })),
			runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache, providers: () => ["keenable", "tavily"] })),
		]);
		assert.equal(stub.calls.length - before, 2, "候选池不同必须各打各的");
		assert.equal(a.pages[0]?.engine, "keenable");
		assert.equal(b.pages[0]?.engine, "keenable", "两边都从 keenable 拿到结果，但属于两次独立调用");
	});

	test("被闸引擎不同不合并（闸门恢复前后的结果集不同）", async () => {
		stub.set(KEENABLE, { body: keenableOk("gated") });
		const before = stub.calls.length;
		// 让 keenable 上闸：两次软失败即可（SOFT_FAILURES_TO_GATE = 2）
		const gated = new EngineHealth(() => 0);
		gated.recordFailure("keenable", "soft", "boom");
		gated.recordFailure("keenable", "soft", "boom");
		assert.notEqual(gated.gateFor("keenable"), undefined);
		const [a, b] = await Promise.all([
			runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache })),
			runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health: gated, pageCache: cache })),
		]);
		assert.equal(stub.calls.length - before, 1, "被闸的那次不该打上游");
		assert.equal(a.pages[0]?.content, "gated");
		assert.equal(b.pages[0]?.content, undefined, "闸门打开时只能拿到失败原因");
	});

	test("fetchShareKey：覆盖所有影响结果集的输入", () => {
		const request = { urls: ["https://a.example/1"], maxChars: 20_000 };
		const base = fetchShareKey(request, ["keenable", "tavily"], []);
		assert.equal(fetchShareKey(request, ["tavily", "keenable"], []), base, "候选池顺序不影响键");
		assert.equal(fetchShareKey(request, ["keenable", "tavily"], []), base);
		assert.notEqual(fetchShareKey(request, ["keenable"], []), base, "候选池不同 → 不同键");
		assert.notEqual(fetchShareKey(request, ["keenable", "tavily"], ["tavily"]), base, "被闸引擎不同 → 不同键");
		assert.notEqual(fetchShareKey({ ...request, maxChars: 1_000 }, ["keenable", "tavily"], []), base);
		assert.notEqual(
			fetchShareKey({ urls: ["https://b.example/2"], maxChars: 20_000 }, ["keenable", "tavily"], []),
			base,
		);
		assert.notEqual(
			fetchShareKey({ urls: ["https://a.example/1", "https://b.example/2"], maxChars: 20_000 }, ["keenable", "tavily"], []),
			fetchShareKey({ urls: ["https://b.example/2", "https://a.example/1"], maxChars: 20_000 }, ["keenable", "tavily"], []),
			"URL 顺序必须参与键（pages 与请求顺序对齐）",
		);
	});
});

describe("#13b 每 provider 并发限制", () => {
	test("同一 provider 的第二个抓取请求排队，不同时打上游", async () => {
		const limiter = new ProviderLimiter(1);
		let release!: () => void;
		const body = new Promise<unknown>((resolve) => {
			release = () => resolve({ results: [] });
		});
		stub.set(KEENABLE, { body });
		const ctx = {};
		const p1 = runFetch({ url: "https://a.example/1" }, ctx,fetchRuntime({ health, pageCache: cache, deadlineMs: 5_000, limiter }));
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		const p2 = runFetch({ url: "https://a.example/2" }, ctx,fetchRuntime({ health, pageCache: cache, deadlineMs: 5_000, limiter }));
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		assert.equal(stub.calls.length, 1, "第二个必须排队，不能同时打上游");
		release();
		await Promise.all([p1, p2]);
		assert.equal(stub.calls.length, 2);
	});

	test("排队等额度时被 deadline 砍掉，不记引擎健康度", async () => {
		const limiter = new ProviderLimiter(1);
		let release!: () => void;
		stub.set(KEENABLE, {
			body: new Promise<unknown>((resolve) => {
				release = () =>
					resolve({ results: [{ url: "https://a.example/1", title: "A", content: "held" }] });
			}),
		});
		const localHealth = new EngineHealth(() => 0);
		const localCache = new PageCache(() => 0);
		const p1 = runFetch({ url: "https://a.example/1" }, {}, fetchRuntime({ health: localHealth, pageCache: localCache, deadlineMs: 5_000, limiter }));
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		const out2 = await runFetch({ url: "https://a.example/2" }, {}, fetchRuntime({ health: localHealth, pageCache: localCache, deadlineMs: 20, limiter }));
		assert.match(out2.pages[0]?.reason ?? "", /timed out/);
		assert.equal(localHealth.gateFor("keenable"), undefined, "本地背压不该让引擎上闸");
		release();
		await p1;
	});
});

describe("runtime：抓取候选池可注入（审计 W4）", () => {
	test("注入空 pool 时不检查 env、也不打任何上游", async () => {
		const before = stub.calls.length;
		const out = await runFetch(
			{ url: "https://a.example/1" },
			{}, fetchRuntime({ health, pageCache: cache, providers: () => [] }));
		assert.equal(stub.calls.length, before);
		assert.match(out.pages[0]?.reason ?? "", /no engine could fetch/i);
	});
});

describe("PageCache：容量与 cachedChars", () => {
	const raw = (url: string, content = "body") => ({ url, finalUrl: url, content });

	test("条目数有上限，按最久未使用淘汰", () => {
		const cache = new PageCache(() => 0);
		const url = (n: number) => `https://a.example/${n}`;
		for (let i = 0; i < PAGE_CACHE_MAX_ENTRIES; i++) cache.set(url(i), raw(url(i)), 50_000, false);
		assert.notEqual(cache.get(url(0), 1), undefined, "先访问 0 让它变成最近使用");
		cache.set(url(PAGE_CACHE_MAX_ENTRIES), raw(url(PAGE_CACHE_MAX_ENTRIES)), 50_000, false);
		assert.notEqual(cache.get(url(0), 1), undefined, "刚访问过的 0 不该被淘汰");
		assert.equal(cache.get(url(1), 1), undefined, "最久未使用的 1 被淘汰");
	});

	test("总字符预算：条目数没满也会按最久未使用淘汰（条目数约束不住内存）", () => {
		const cache = new PageCache(() => 0);
		const url = (n: number) => `https://a.example/${n}`;
		const big = "x".repeat(PAGE_CACHE_MAX_CHARS);
		// 每条都顶到单页上限：8M / 200k = 40 条就会触到预算，远小于 200 条的条目上限。
		const count = Math.floor(PAGE_CACHE_MAX_TOTAL_CHARS / PAGE_CACHE_MAX_CHARS) + 5;
		for (let i = 0; i < count; i++) cache.set(url(i), { url: url(i), finalUrl: url(i), content: big }, 50_000, false);
		assert.ok(
			cache.charsInCache() <= PAGE_CACHE_MAX_TOTAL_CHARS,
			`总字符不该超预算：${cache.charsInCache()} > ${PAGE_CACHE_MAX_TOTAL_CHARS}`,
		);
		assert.equal(cache.get(url(0), 1), undefined, "最久未使用的 0 被淘汰");
		assert.notEqual(cache.get(url(count - 1), 1), undefined, "最近写入的仍在");
	});

	test("过期项在 set 时被顺手清掉（不必等再次访问，也不占预算）", () => {
		let now = 0;
		const cache = new PageCache(() => now);
		cache.set("https://a.example/old", { url: "https://a.example/old", finalUrl: "https://a.example/old", content: "old body" }, 50_000, false, 1_000);
		assert.equal(cache.charsInCache(), 8);
		now = 2_000; // 过期
		cache.set("https://a.example/new", { url: "https://a.example/new", finalUrl: "https://a.example/new", content: "new" }, 50_000, false, 1_000);
		assert.equal(cache.charsInCache(), 3, "过期项不该继续占预算");
	});

	test("get 返回缓存里实际存的字符数（呈现层的承诺靠它）", () => {
		const cache = new PageCache(() => 0);
		cache.set("https://a.example/1", raw("https://a.example/1"), 50_000, false);
		assert.equal(cache.get("https://a.example/1", 1_000)?.fetchedMaxChars, 50_000);
	});

	test("#9 本地截断时必须留下截断标记与下界 totalChars（不能当全文缓存）", () => {
		const cache = new PageCache(() => 0);
		const url = "https://a.example/big";
		const original = PAGE_CACHE_MAX_CHARS + 1_000;
		cache.set(url, { url, finalUrl: url, content: "x".repeat(original) }, 50_000, false);
		const hit = cache.get(url, 1_000);
		assert.equal(hit?.page.content.length, PAGE_CACHE_MAX_CHARS);
		assert.equal(hit?.page.truncated, true, "本地切片后必须标记 truncated");
		assert.equal(hit?.page.totalChars, original, "totalChars 要给出可判断的下界/精确值");
	});

	test("runFetch 透传 cachedChars：首次抓取与缓存命中都知道缓存里有多少", async () => {
		stub.set(KEENABLE, { body: keenableOk("cached body") });
		const first = await runFetch({ urls: ["https://a.example/1"], max_chars: 1_000 }, {}, fetchRuntime({ health, pageCache: cache }));
		assert.equal(first.pages[0]?.cachedChars, 50_000, "实际请求数是 FETCH_MIN_REQUEST_CHARS");
		const calls = stub.calls.length;
		const second = await runFetch({ urls: ["https://a.example/1"], max_chars: 5_000 }, {}, fetchRuntime({ health, pageCache: cache }));
		assert.equal(stub.calls.length, calls, "缓存够用，不该再抓");
		assert.equal(second.pages[0]?.cachedChars, 50_000);
	});

	test("provider 返回的 title 里的控制字符在入库前就被剥掉", async () => {
		stub.set(KEENABLE, {
			body: (req: { body: Record<string, unknown> | undefined }) => ({
				results: requested(req).map((url) => ({ url, content: "c", title: "T\u001b]52;c;Zm9v\u0007" })),
			}),
		});
		const outcome = await runFetch({ urls: ["https://a.example/1"] }, {}, fetchRuntime({ health, pageCache: cache }));
		assert.equal(outcome.pages[0]?.title, "T]52;c;Zm9v");
	});
});

describe("健康度：pages 与 engineFailure 同时出现（审计 B1）", () => {
	test("适配器内部再分块时，前几块成功 + 后面 429 → 限流闸门不能被 recordSuccess 抹掉", async () => {
		let call = 0;
		stub.set(KEENABLE, {
			body: (req: { body: Record<string, unknown> | undefined }) => {
				call += 1;
				if (call === 1) {
					// route 在每次调用开始时捕获，所以这里改的是**下一次**调用的响应。
					stub.set(KEENABLE, { status: 429, body: { error: "rate limited" } });
				}
				return { results: requested(req).map((url) => ({ url, content: "ok body" })) };
			},
		});
		// 不设 KEENABLE_API_KEY → 公共档：manifest 声明 maxBatch=20，适配器内部按 1 切块，
		// 于是同一次 runFetch 里会出现"pages 非空 + engineFailure"的适配器返回值。
		await withEnv({ KEENABLE_API_KEY: undefined }, async () => {
			const outcome = await runFetch(
				{ urls: ["https://a.example/1", "https://b.example/2"] },
				{}, fetchRuntime({ health, pageCache: cache, providers: () => ["keenable"] }));
			assert.equal(stub.calls.length, 2, "公共档内部按 1 切块 → 两次上游调用");
			assert.equal(outcome.pages[0]?.content, "ok body", "前一个 URL 仍然成功");
			assert.match(outcome.pages[1]?.reason ?? "", /rate limit/);
			assert.notEqual(
				health.gateFor("keenable"),
				undefined,
				"429 必须让 keenable 上闸：成功页不该抹掉限流闸门（否则公共档永远不冷却）",
			);
		});
	});
});
