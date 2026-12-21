import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { SearchEngineV1 } from "../../src/contract/search-display.ts";
import { SearchCache } from "../../src/router/cache.ts";
import { EngineHealth } from "../../src/router/health.ts";
import { ProviderLimiter } from "../../src/router/limiter.ts";
import { defaultRuntime, type Runtime } from "../../src/router/runtime.ts";
import { runSearch } from "../../src/router/search.ts";
import { installFetchStub } from "../helpers.ts";

let stub: ReturnType<typeof installFetchStub>;
let runtime: Runtime;
beforeEach(() => {
	stub = installFetchStub({ "api.keenable.ai": { body: { results: [{ title: "One", url: "https://one.example/1" }] } } });
	runtime = { ...defaultRuntime, providers: () => ["keenable"], searchCache: new SearchCache(), health: new EngineHealth(), limiter: new ProviderLimiter(1) };
});
afterEach(() => stub.restore());

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

test("共享搜索：晚加入者立即收到当前状态，双方得到独立最终记录且只请求一次", async () => {
	const response = deferred<unknown>();
	const started = deferred<void>();
	stub.set("api.keenable.ai", { body: () => { started.resolve(); return response.promise; } });
	const a: SearchEngineV1[][] = [];
	const b: SearchEngineV1[][] = [];
	const input = { query: "shared-progress", limit: 10 };
	const first = runSearch(input, { onProgress: (rows) => { a.push(rows); } }, runtime);
	await started.promise;
	const second = runSearch(input, { onProgress: (rows) => { b.push(rows); } }, runtime);
	assert.equal(b[0]?.[0]?.status, "running");
	const oldSnapshot = JSON.stringify(a);
	response.resolve({ results: [{ title: "One", url: "https://one.example/1" }] });
	const [left, right] = await Promise.all([first, second]);
	assert.equal(stub.calls.length, 1);
	assert.equal(left.engines?.[0]?.status, "completed");
	assert.equal(right.engines?.[0]?.resultCount, 1);
	assert.equal(b.at(-1)?.[0]?.status, "completed");
	assert.ok(JSON.stringify(a).startsWith(oldSnapshot.slice(0, -1)), "旧快照不能被后续更新修改");
	left.engines![0]!.label = "mutated";
	left.hits[0]!.title = "mutated";
	assert.notEqual(right.engines?.[0]?.label, "mutated");
	assert.equal(right.hits[0]?.title, "One");
});

test("缓存：结果保留来源，但不继承上次引擎执行记录", async () => {
	const input = { query: "cached-progress", limit: 10 };
	await runSearch(input, {}, runtime);
	const result = await runSearch(input, {}, runtime);
	assert.equal(result.cached, true);
	assert.deepEqual(result.engines, []);
	assert.deepEqual(result.hits[0]?.engines, ["keenable"]);
	assert.equal(stub.calls.length, 1);
});

test("观察者抛错或修改自己的数据，不改变搜索和另一个观察者的结果", async () => {
	const response = deferred<unknown>();
	const started = deferred<void>();
	stub.set("api.keenable.ai", { body: () => { started.resolve(); return response.promise; } });
	const input = { query: "observer-isolation", limit: 10 };
	const first = runSearch(input, { onProgress: async (rows) => {
		if (rows[0]) rows[0].status = "failed";
		throw new Error("UI failed");
	} }, runtime);
	await started.promise;
	const second = runSearch(input, {}, runtime);
	response.resolve({ results: [{ title: "One", url: "https://one.example/1" }] });
	const results = await Promise.all([first, second]);
	assert.ok(results.every((r) => r.engines?.[0]?.status === "completed"));
	assert.equal(runtime.health.gateFor("keenable"), undefined);
});

test("排队未开始时没有请求耗时；用户取消后没有悬挂的运行状态", async () => {
	const release = deferred<void>();
	const occupied = deferred<void>();
	const holder = runtime.limiter.run("keenable", undefined, () => { occupied.resolve(); return release.promise; });
	await occupied.promise;
	const controller = new AbortController();
	const snapshots: SearchEngineV1[][] = [];
	const planned = deferred<void>();
	const pending = runSearch({ query: "queued", limit: 10 }, { signal: controller.signal, onProgress: (rows) => {
		snapshots.push(rows);
		if (rows[0]?.status === "pending") planned.resolve();
	} }, runtime);
	await planned.promise;
	assert.equal(snapshots.at(-1)?.[0]?.status, "pending");
	assert.equal(snapshots.at(-1)?.[0]?.elapsedMs, undefined);
	controller.abort();
	await assert.rejects(pending, { name: "AbortError" });
	assert.equal(snapshots.at(-1)?.[0]?.status, "cancelled");
	assert.equal(snapshots.at(-1)?.[0]?.elapsedMs, undefined);
	assert.equal(stub.calls.length, 0);
	release.resolve();
	await holder;
});

test("正常零命中与闸门跳过分开表示，不伪造条数或耗时", async () => {
	stub.set("api.keenable.ai", { body: { results: [] } });
	const empty = await runSearch({ query: "empty", limit: 10 }, {}, runtime);
	assert.equal(empty.engines?.[0]?.status, "completed");
	assert.equal(empty.engines?.[0]?.resultCount, 0);
	runtime.health.recordFailure("keenable", "hard", "blocked");
	const skipped = await runSearch({ query: "skipped", limit: 10 }, {}, runtime);
	assert.equal(skipped.engines?.[0]?.status, "skipped");
	assert.equal(skipped.engines?.[0]?.resultCount, undefined);
	assert.equal(skipped.engines?.[0]?.elapsedMs, undefined);
});

test("请求超时显示失败与已耗时，排队超时没有上游耗时", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const started = deferred<void>();
	stub.set("api.keenable.ai", { body: () => { started.resolve(); return new Promise(() => {}); } });
	const first = runSearch({ query: "timeout-running", limit: 10 }, {}, runtime);
	await started.promise;
	t.mock.timers.tick(8_001);
	const failed = await first;
	assert.equal(failed.engines?.[0]?.status, "failed");
	assert.match(failed.engines?.[0]?.reason ?? "", /timed out/);
	assert.ok(failed.engines?.[0]?.elapsedMs !== undefined);

	const release = deferred<void>();
	const occupied = deferred<void>();
	const holder = runtime.limiter.run("keenable", undefined, () => { occupied.resolve(); return release.promise; });
	await occupied.promise;
	const planned = deferred<void>();
	const queued = runSearch({ query: "timeout-queued", limit: 10 }, { onProgress: (rows) => {
		if (rows[0]?.status === "pending") planned.resolve();
	} }, runtime);
	await planned.promise;
	t.mock.timers.tick(8_001);
	const result = await queued;
	assert.equal(result.engines?.[0]?.status, "failed");
	assert.equal(result.engines?.[0]?.elapsedMs, undefined);
	assert.match(result.engines?.[0]?.reason ?? "", /not started/);
	release.resolve();
	await holder;
});

test("引擎耗时不含排队；总耗时按各自调用计算", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const release = deferred<void>();
	const occupied = deferred<void>();
	const started = deferred<void>();
	const response = deferred<unknown>();
	const holder = runtime.limiter.run("keenable", undefined, () => { occupied.resolve(); return release.promise; });
	await occupied.promise;
	stub.set("api.keenable.ai", { body: () => { started.resolve(); return response.promise; } });
	const pending = runSearch({ query: "timing", limit: 10 }, {}, runtime);
	now = 100;
	release.resolve();
	await holder;
	await started.promise;
	now = 340;
	response.resolve({ results: [] });
	const result = await pending;
	assert.equal(result.engines?.[0]?.elapsedMs, 240);
	assert.equal(result.elapsedMs, 340);
});

test("统计经过本地过滤；自适应扩展只追加真实参与的引擎", async () => {
	runtime.providers = () => ["keenable", "exa", "tavily", "deepseek"];
	stub.set("api.exa.ai", { body: { results: [
		{ title: "Allowed", url: "https://good.example/1", snippet: "good" },
		{ title: "Filtered", url: "https://evil.example/1", snippet: "bad" },
	] } });
	const snapshots: SearchEngineV1[][] = [];
	const { withEnv } = await import("../helpers.ts");
	await withEnv({ EXA_API_KEY: "test-key", TAVILY_API_KEY: "test-key" }, async () => {
		const result = await runSearch({ query: "filtered-expansion", limit: 10, include_domains: ["good.example"] }, { onProgress: (rows) => { snapshots.push(rows); } }, runtime);
		assert.equal(result.engines?.find((e) => e.id === "exa")?.resultCount, 1);
		assert.deepEqual(result.engines?.map((e) => e.id), ["keenable", "exa", "tavily"]);
		assert.equal(result.engines?.some((e) => e.id === "deepseek"), false);
		assert.ok(snapshots.some((rows) => rows.length === 2));
		assert.ok(snapshots.some((rows) => rows.length === 3));
	});
});
