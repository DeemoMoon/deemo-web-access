import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import type { SearchDetailsV1 } from "../../src/contract/search-display.ts";

type SearchTool = ToolDefinition<TSchema, SearchDetailsV1>;

import { registerWebSearch } from "../../src/tools/web-search.ts";
import { searchCache } from "../../src/router/cache.ts";
import { engineHealth } from "../../src/router/health.ts";
import { installFetchStub, withEnv } from "../helpers.ts";

let stub: ReturnType<typeof installFetchStub>;
beforeEach(() => {
	searchCache.clear();
	engineHealth.reset();
	stub = installFetchStub();
});
afterEach(() => stub.restore());

function searchTool(): SearchTool {
	let tool: SearchTool | undefined;
	registerWebSearch({ registerTool: (definition: ToolDefinition) => { tool = definition as SearchTool; } } as ExtensionAPI);
	assert.ok(tool);
	return tool;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

test("独立渲染器可读取双引擎运行、单家完成与最终去重结果的完整快照", { timeout: 2000 }, async () => {
	const tavily = deferred<unknown>();
	stub.set("api.keenable.ai", { body: { results: [
		{ title: "Shared", url: "https://shared.example/a", snippet: "shared" },
		{ title: "Keenable result", url: "https://keenable.example/b" },
	] } });
	stub.set("api.tavily.com", { body: tavily.promise });
	await withEnv({ TAVILY_API_KEY: "test-key" }, async () => {
		const tool = searchTool();
		const updates: SearchDetailsV1[] = [];
		const firstCompleted = deferred<void>();
		const pending = tool.execute("display-1", { query: "display contract", limit: 10 }, undefined, (result) => {
			updates.push(result.details);
			if (result.details.engines.some((e) => e.id === "keenable" && e.status === "completed")) {
				firstCompleted.resolve();
			}
		}, {} as never);
		await firstCompleted.promise;
		tavily.resolve({ results: [
			{ title: "Shared", url: "https://shared.example/a", content: "shared" },
			{ title: "Tavily result", url: "https://tavily.example/c" },
		] });
		const result = await pending;
		assert.ok(updates.some((d) => d.engines.some((e) => e.id === "tavily" && e.status === "running")));
		assert.ok(updates.some((d) => d.engines.some((e) => e.id === "keenable" && e.status === "completed") && d.engines.some((e) => e.id === "tavily" && e.status === "running")));
		for (const d of updates) {
			assert.equal(d.version, 1);
			assert.equal(d.status, "running");
			assert.equal(d.resultCount, 0);
			assert.deepEqual(d.hits, []);
			assert.deepEqual(JSON.parse(JSON.stringify(d)), d);
		}
		const d = result.details;
		assert.equal(d.version, 1);
		assert.equal(d.status, "completed");
		assert.equal(d.resultCount, 3);
		assert.equal(d.hits.length, 3);
		assert.deepEqual(d.engines.map((e) => [e.id, e.status, e.resultCount]), [
			["keenable", "completed", 2], ["tavily", "completed", 2],
		]);
		assert.ok(d.engines.every((e) => e.elapsedMs !== undefined && e.elapsedMs >= 0));
		assert.ok(d.elapsedMs >= 0);
		assert.equal(result.isError, undefined);
	});
});

test("默认渲染器用相同契约展示逐引擎进度和最终统计", async () => {
	const tool = searchTool();
	const renderer = tool.renderResult!;
	const theme = { fg: (_: string, text: string) => text } as Parameters<typeof renderer>[2];
	const context = { isError: false } as Parameters<typeof renderer>[3];
	const result = await tool.execute("render-display", { query: "render display" }, undefined, undefined, {} as never);
	const details = { ...result.details, status: "running" as const, engines: [
		{ id: "keenable", label: "Keenable", status: "completed" as const, resultCount: 2, elapsedMs: 10 },
		{ id: "tavily", label: "Tavily", status: "running" as const, elapsedMs: 20 },
	] };
	const text = renderer({ content: [], details }, { expanded: false, isPartial: true }, theme, context).render(120).join("\n");
	assert.match(text, /Keenable.*2.*10ms/);
	assert.match(text, /Tavily.*运行中/);
	const finalText = renderer(result, { expanded: true, isPartial: false }, theme, context).render(120).join("\n");
	assert.match(finalText, /搜索完成.*0 条结果/);
});

test("正常零命中、部分失败和全部失败保持既有错误语义", async () => {
	const tool = searchTool();
	const empty = await tool.execute("empty", { query: "empty" }, undefined, undefined, {} as never);
	assert.equal(empty.details.status, "completed");
	assert.equal(empty.details.engines[0]?.resultCount, 0);
	assert.equal(empty.details.resultCount, 0);
	assert.equal(empty.isError, undefined);

	stub.set("api.tavily.com", { status: 500, body: {} });
	await withEnv({ TAVILY_API_KEY: "test-key" }, async () => {
		const partial = await tool.execute("partial", { query: "partial" }, undefined, undefined, {} as never);
		assert.equal(partial.details.status, "completed");
		assert.equal(partial.details.engines.find((e) => e.id === "tavily")?.status, "failed");
		assert.equal(partial.details.engines.find((e) => e.id === "tavily")?.resultCount, undefined);
		assert.equal(partial.isError, undefined);
	});

	stub.set("api.keenable.ai", { status: 500, body: {} });
	const failed = await tool.execute("failed", { query: "failed" }, undefined, undefined, {} as never);
	assert.equal(failed.details.status, "failed");
	assert.equal(failed.isError, true);
	assert.ok(failed.details.engines.every((e) => e.status === "failed"));
});

test("工具内参数拒绝仍返回完整 v1 数据且不联网", async () => {
	const tool = searchTool();
	for (const params of [{ query: " " }, { query: "site:example.com" }, { query: "x", published_after: "2026-12-01", published_before: "2025-01-01" }]) {
		const result = await tool.execute("invalid", params, undefined, undefined, {} as never);
		assert.equal(result.details.version, 1);
		assert.equal(result.details.status, "failed");
		assert.deepEqual(result.details.engines, []);
		assert.equal(result.details.resultCount, 0);
		assert.equal(result.isError, true);
		assert.ok(result.details.error);
	}
	assert.equal(stub.calls.length, 0);
});

test("取消保留已完成引擎，运行引擎变为 cancelled，快照不被反向修改", { timeout: 2000 }, async () => {
	const ready = deferred<void>();
	stub.set("api.keenable.ai", { body: { results: [] } });
	stub.set("api.tavily.com", { body: new Promise(() => {}) });
	await withEnv({ TAVILY_API_KEY: "test-key" }, async () => {
		const tool = searchTool();
		const controller = new AbortController();
		const updates: SearchDetailsV1[] = [];
		const pending = tool.execute("cancel", { query: "cancel" }, controller.signal, ({ details }) => {
			updates.push(details);
			if (details.engines.some((e) => e.id === "keenable" && e.status === "completed") && details.engines.some((e) => e.id === "tavily" && e.status === "running")) ready.resolve();
		}, {} as never);
		await ready.promise;
		const saved = updates.map((d) => JSON.stringify(d));
		controller.abort();
		const result = await pending;
		assert.equal(result.details.status, "cancelled");
		assert.equal(result.details.engines.find((e) => e.id === "keenable")?.status, "completed");
		assert.equal(result.details.engines.find((e) => e.id === "tavily")?.status, "cancelled");
		assert.equal(result.isError, undefined);
		assert.deepEqual(updates.slice(0, saved.length).map((d) => JSON.stringify(d)), saved);
	});
});

test("onUpdate 同步发起相同查询仍共享执行和最终统计", { timeout: 2000 }, async () => {
	stub.set("api.keenable.ai", { body: { results: [{ title: "Shared", url: "https://shared.example/1" }] } });
	const tool = searchTool();
	let nested: ReturnType<SearchTool["execute"]> | undefined;
	let reentered = false;
	const updates: SearchDetailsV1[] = [];
	const first = tool.execute("outer", { query: "reentrant-progress" }, undefined, ({ details }) => {
		if (reentered || !details.engines.some((engine) => engine.status === "pending")) return;
		reentered = true;
		nested = tool.execute("nested", { query: "reentrant-progress" }, undefined, ({ details: snapshot }) => {
			updates.push(snapshot);
		}, {} as never);
	}, {} as never);
	const left = await first;
	assert.ok(nested, "必须从 pending 更新同步发起第二次搜索");
	const right = await nested;
	assert.equal(stub.calls.length, 1, "相同查询不能重复消耗上游请求");
	assert.equal(left.details.status, "completed");
	assert.equal(right.details.status, "completed");
	assert.equal(left.details.resultCount, 1);
	assert.deepEqual(right.details.engines, left.details.engines);
	assert.ok(updates.some((snapshot) => snapshot.engines.some((engine) => engine.status === "completed")));
});

test("首个进度回调重入也保留首个调用者的取消信号", async () => {
	const tool = searchTool();
	const controller = new AbortController();
	let nested: ReturnType<SearchTool["execute"]> | undefined;
	let reentered = false;
	const first = tool.execute("outer-cancel", { query: "reentrant-initial" }, controller.signal, ({ details }) => {
		if (reentered || details.engines.length !== 0) return;
		reentered = true;
		nested = tool.execute("nested-cancel", { query: "reentrant-initial" }, undefined, undefined, {} as never);
		controller.abort();
	}, {} as never);
	const left = await first;
	assert.ok(nested);
	const right = await nested;
	assert.equal(left.details.status, "cancelled");
	assert.equal(right.details.status, "cancelled");
	assert.equal(stub.calls.length, 0);
});

test("工具缓存返回最终结果与来源，没有虚构的引擎耗时", async () => {
	stub.set("api.keenable.ai", { body: { results: [{ title: "Cached", url: "https://cached.example/1" }] } });
	const tool = searchTool();
	await tool.execute("first", { query: "cached" }, undefined, undefined, {} as never);
	const result = await tool.execute("cached", { query: "cached" }, undefined, undefined, {} as never);
	assert.equal(result.details.cached, true);
	assert.deepEqual(result.details.engines, []);
	assert.equal(result.details.status, "completed");
	assert.equal(result.details.resultCount, 1);
	assert.deepEqual(result.details.hits[0]?.engines, ["keenable"]);
	assert.equal(stub.calls.length, 1);
});

test("onUpdate 抛错不改变工具结果或引擎健康度", async () => {
	const tool = searchTool();
	const result = await tool.execute("broken-ui", { query: "broken-ui" }, undefined, () => { throw new Error("broken UI"); }, {} as never);
	assert.equal(result.details.status, "completed");
	assert.equal(result.details.engines[0]?.status, "completed");
	assert.equal(engineHealth.gateFor("keenable"), undefined);
});

test("无版本的不完整或损坏结果安全回退全部文本正文", () => {
	const renderer = searchTool().renderResult!;
	const theme = { fg: (_: string, text: string) => text } as Parameters<typeof renderer>[2];
	const context = { isError: false } as Parameters<typeof renderer>[3];
	const legacy = { query: "legacy", limit: 10, hits: [], omitted: 0, degraded: [], partialFailures: [], enginesUsed: ["keenable"], elapsedMs: 10 };
	for (const details of [
		{}, { hits: [] }, { ...legacy, hits: "invalid" },
		{ ...legacy, hits: [{ title: 42, url: "https://example.com/", engines: ["keenable"] }] },
		{ ...legacy, partialFailures: [{}] }, { ...legacy, degraded: [{}] },
		{ ...legacy, enginesUsed: null }, { ...legacy, elapsedMs: Infinity },
	]) {
		const text = renderer({ content: [{ type: "text", text: "fallback first" }, { type: "text", text: "fallback second" }], details: details as never }, { expanded: false, isPartial: false }, theme, context).render(80).join("\n");
		assert.match(text, /fallback first/);
		assert.match(text, /fallback second/);
	}
});

test("合法旧记录保留结果、零命中和取消的原布局", () => {
	const renderer = searchTool().renderResult!;
	const theme = { fg: (_: string, text: string) => text } as Parameters<typeof renderer>[2];
	const context = { isError: false } as Parameters<typeof renderer>[3];
	const legacy = { query: "legacy", limit: 10, hits: [], omitted: 0, degraded: [], partialFailures: [], enginesUsed: ["keenable"], elapsedMs: 10 };
	for (const { details, expected } of [
		{ details: { ...legacy, hits: [{ title: "Legacy title", url: "https://legacy.example/1", engines: ["keenable"] }] }, expected: /✓ 1 条结果[\s\S]*Legacy title[\s\S]*https:\/\/legacy.example\/1/ },
		{ details: legacy, expected: /无结果/ },
		{ details: { ...legacy, error: "Cancelled." }, expected: /Cancelled\./ },
	]) {
		const text = renderer({ content: [{ type: "text", text: "legacy fallback" }], details: details as never }, { expanded: false, isPartial: false }, theme, context).render(120).join("\n");
		assert.match(text, expected);
		assert.doesNotMatch(text, /legacy fallback/);
	}
});

test("未知版本或损坏数据回退正文；旧版无版本数据仍能显示", async () => {
	const tool = searchTool();
	const result = await tool.execute("fallback", { query: "fallback" }, undefined, undefined, {} as never);
	const renderer = tool.renderResult!;
	const theme = { fg: (_: string, text: string) => text } as Parameters<typeof renderer>[2];
	const context = { isError: false } as Parameters<typeof renderer>[3];
	for (const details of [{ version: 2 }, { version: 1, hits: "invalid" }, undefined]) {
		const text = renderer({ content: [{ type: "text", text: "fallback text" }], details: details as never }, { expanded: false, isPartial: false }, theme, context).render(80).join("\n");
		assert.match(text, /fallback text/);
	}
	const { version: _version, status: _status, engines: _engines, resultCount: _resultCount, cached: _cached, ...legacy } = result.details;
	const text = renderer({ content: [], details: legacy as never }, { expanded: false, isPartial: false }, theme, context).render(80).join("\n");
	assert.match(text, /无结果/);
});
