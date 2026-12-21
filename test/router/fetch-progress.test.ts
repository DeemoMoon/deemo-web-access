import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { FetchPageV1 } from "../../src/contract/fetch-display.ts";
import { EngineHealth } from "../../src/router/health.ts";
import { ProviderLimiter } from "../../src/router/limiter.ts";
import { PageCache } from "../../src/router/page-cache.ts";
import { runFetch } from "../../src/router/fetch.ts";
import { fetchRuntime, installFetchStub } from "../helpers.ts";

const KEENABLE = "api.keenable.ai";
let stub: ReturnType<typeof installFetchStub>;
let health: EngineHealth;
let cache: PageCache;

beforeEach(() => {
	stub = installFetchStub();
	health = new EngineHealth(() => 0);
	cache = new PageCache(() => 0);
});
afterEach(() => stub.restore());

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

test("共享抓取：晚加入者立即收到当前状态，双方得到独立最终记录且只请求一次", async () => {
	const response = deferred<unknown>();
	stub.set(KEENABLE, {
		body: () => {
			return response.promise;
		},
	});
	const url = "https://shared.example/1";
	const firstUpdates: FetchPageV1[][] = [];
	const secondUpdates: FetchPageV1[][] = [];
	const first = runFetch({ urls: [url] }, { onProgress: (pages) => { firstUpdates.push(pages); } }, fetchRuntime({ health, pageCache: cache }));
	// 等首个上游调用真正开始
	while (!firstUpdates.some((pages) => pages[0]?.status === "running")) await new Promise<void>((resolve) => setTimeout(resolve, 0));
	const second = runFetch({ urls: [url] }, { onProgress: (pages) => { secondUpdates.push(pages); } }, fetchRuntime({ health, pageCache: cache }));
	assert.equal(secondUpdates[0]?.[0]?.status, "running");
	const oldSnapshot = JSON.stringify(firstUpdates);
	response.resolve({ results: [{ url, title: "Shared", content: "shared body" }] });
	const [left, right] = await Promise.all([first, second]);
	assert.equal(stub.calls.length, 1);
	assert.equal(left.pages[0]?.content, "shared body");
	assert.equal(right.pages[0]?.content, "shared body");
	assert.ok(firstUpdates.some((pages) => pages[0]?.status === "completed" && pages[0]?.engine === "keenable"));
	assert.ok(JSON.stringify(firstUpdates).startsWith(oldSnapshot.slice(0, -1)), "旧快照不能被后续更新修改");
	left.pages[0]!.content = "mutated";
	assert.equal(right.pages[0]?.content, "shared body");
});

test("观察者抛错或修改自己的数据，不改变抓取和另一个观察者的结果", async () => {
	const response = deferred<unknown>();
	const url = "https://observer.example/1";
	stub.set(KEENABLE, { body: () => response.promise });
	const first = runFetch({ urls: [url] }, { onProgress: (pages) => {
		if (pages[0]) pages[0].status = "failed";
		throw new Error("UI failed");
	} }, fetchRuntime({ health, pageCache: cache }));
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
	const second = runFetch({ urls: [url] }, {}, fetchRuntime({ health, pageCache: cache }));
	response.resolve({ results: [{ url, title: "OK", content: "body" }] });
	const results = await Promise.all([first, second]);
	assert.ok(results.every((outcome) => outcome.pages[0]?.content === "body"));
	assert.equal(health.gateFor("keenable"), undefined);
});

test("缓存命中立即 completed/cached，不伪造引擎执行记录", async () => {
	const url = "https://cached.example/1";
	cache.set(url, { url, finalUrl: url, title: "Cached", content: "cached body" }, 50_000, true);
	const snapshots: FetchPageV1[][] = [];
	const outcome = await runFetch({ urls: [url] }, { onProgress: (pages) => { snapshots.push(pages); } }, fetchRuntime({ health, pageCache: cache }));
	assert.equal(stub.calls.length, 0);
	assert.equal(outcome.pages[0]?.cached, true);
	assert.equal(outcome.pages[0]?.engine, undefined);
	assert.deepEqual(outcome.pages[0]?.attempts, [{ engine: "cache", result: "ok" }]);
	assert.ok(snapshots.some((pages) => pages[0]?.status === "completed" && pages[0]?.cached === true));
	assert.ok(snapshots.every((pages) => pages.every((page) => page.attempts.length === 0 && page.content === undefined)));
});

test("排队未开始时没有 activeEngine；取消后没有悬挂运行态", async () => {
	const release = deferred<void>();
	const occupied = deferred<void>();
	const limiter = new ProviderLimiter(1);
	const holder = limiter.run("keenable", undefined, () => { occupied.resolve(); return release.promise; });
	await occupied.promise;
	const controller = new AbortController();
	const snapshots: FetchPageV1[][] = [];
	const planned = deferred<void>();
	const pending = runFetch(
		{ urls: ["https://queued.example/1"] },
		{ signal: controller.signal, onProgress: (pages) => {
			snapshots.push(pages);
			if (pages[0]?.status === "pending") planned.resolve();
		} },
		fetchRuntime({ health, pageCache: cache, limiter }),
	);
	await planned.promise;
	assert.equal(snapshots.at(-1)?.[0]?.status, "pending");
	assert.equal(snapshots.at(-1)?.[0]?.activeEngine, undefined);
	controller.abort();
	await assert.rejects(pending, { name: "AbortError" });
	assert.equal(snapshots.at(-1)?.[0]?.status, "cancelled");
	assert.equal(snapshots.at(-1)?.[0]?.activeEngine, undefined);
	assert.equal(stub.calls.length, 0);
	release.resolve();
	await holder;
});

test("请求超时显示 failed 与原因，进度先 running 后 failed", async () => {
	stub.set(KEENABLE, { body: new Promise(() => {}) });
	const snapshots: FetchPageV1[][] = [];
	const outcome = await runFetch(
		{ urls: ["https://timeout.example/1"] },
		{ onProgress: (pages) => { snapshots.push(pages); } },
		fetchRuntime({ health, pageCache: cache, deadlineMs: 20 }),
	);
	assert.equal(outcome.pages[0]?.content, undefined);
	assert.match(outcome.pages[0]?.reason ?? "", /timed out/);
	assert.ok(snapshots.some((pages) => pages[0]?.status === "running" && pages[0]?.activeEngine === "keenable"));
	assert.equal(snapshots.at(-1)?.[0]?.status, "failed");
	assert.equal(snapshots.at(-1)?.[0]?.activeEngine, undefined);
});

test("健康度闸门跳过页保持 pending，最终失败而不是伪造成功", async () => {
	health.recordFailure("keenable", "hard", "blocked");
	const snapshots: FetchPageV1[][] = [];
	const outcome = await runFetch(
		{ urls: ["https://gated.example/1"] },
		{ onProgress: (pages) => { snapshots.push(pages); } },
		fetchRuntime({ health, pageCache: cache, providers: () => ["keenable"] }),
	);
	assert.equal(outcome.pages[0]?.content, undefined);
	assert.ok(outcome.degraded.some((note) => note.includes("keenable: skipped")));
	assert.equal(snapshots.some((pages) => pages[0]?.status === "running"), false);
	assert.equal(snapshots.at(-1)?.[0]?.status, "failed");
});
