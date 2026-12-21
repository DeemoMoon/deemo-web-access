import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import type { FetchDetailsV1 } from "../../src/contract/fetch-display.ts";
import { pageCache } from "../../src/router/page-cache.ts";
import { engineHealth } from "../../src/router/health.ts";
import { registerWebFetch } from "../../src/tools/web-fetch.ts";
import { installFetchStub, withEnv } from "../helpers.ts";

type FetchTool = ToolDefinition<TSchema, FetchDetailsV1>;

let stub: ReturnType<typeof installFetchStub>;
beforeEach(() => {
	pageCache.clear();
	engineHealth.reset();
	stub = installFetchStub();
});
afterEach(() => stub.restore());

function fetchTool(): FetchTool {
	let tool: FetchTool | undefined;
	registerWebFetch({ registerTool: (definition: ToolDefinition) => { tool = definition as FetchTool; } } as ExtensionAPI);
	assert.ok(tool);
	return tool;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

function seedCached(url: string, title: string, content: string): void {
	pageCache.set(url, { url, finalUrl: url, content, title }, 50_000, true);
}

const requested = (req: { body: Record<string, unknown> | undefined }): string[] =>
	(req.body?.urls as string[] | undefined) ?? [];

function textOf(result: { content?: Array<{ type: string; text?: string }> }): string {
	return (result.content ?? [])
		.filter((item): item is { type: string; text: string } => item.type === "text" && typeof item.text === "string")
		.map((item) => item.text)
		.join("\n");
}

test("独立渲染器可读取缓存命中、首引擎成功和换引擎成功的完整逐 URL 快照", { timeout: 2000 }, async () => {
	const a = "https://a.example/cached";
	const b = "https://b.example/ok";
	const c = "https://c.example/fallback";
	seedCached(a, "Cached A", "cached body");
	stub.set("api.keenable.ai", {
		body: (req: { body: Record<string, unknown> | undefined }) => ({
			results: requested(req).map((url) =>
				url === b
					? { url, content: "keenable body", title: "B" }
					: { url, error: { status: 500, message: "boom" } },
			),
		}),
	});
	stub.set("api.tavily.com", {
		body: (req: { body: Record<string, unknown> | undefined }) => ({
			results: requested(req).map((url) => ({ url, raw_content: "tavily body", title: "C" })),
			failed_results: [],
		}),
	});
	await withEnv({ TAVILY_API_KEY: "test-key" }, async () => {
		const tool = fetchTool();
		const updates: FetchDetailsV1[] = [];
		const result = await tool.execute("fetch-display", { urls: [a, b, c], max_chars: 20_000 }, undefined, (update) => {
			updates.push(update.details);
		}, {} as never);

		for (const details of updates) {
			assert.equal(details.version, 1);
			assert.equal(details.status, "running");
			assert.equal(details.omitted, 0);
			assert.deepEqual(details.pages.map((page) => page.url), [a, b, c]);
			assert.ok(details.pages.every((page) => page.content === undefined));
			assert.ok(details.pages.every((page) => page.title === undefined));
			assert.ok(details.pages.every((page) => page.attempts.length === 0));
			assert.deepEqual(JSON.parse(JSON.stringify(details)), details);
		}
		assert.ok(updates.some((details) => details.pages[0]?.status === "completed" && details.pages[0]?.cached === true && details.pages[1]?.status === "pending"));
		assert.ok(updates.some((details) => details.pages[1]?.status === "running" && details.pages[1]?.activeEngine === "keenable"));
		assert.ok(updates.some((details) => details.pages[1]?.status === "completed" && details.pages[1]?.engine === "keenable" && details.pages[2]?.status === "pending" && details.pages[2]?.activeEngine === undefined));
		assert.ok(updates.some((details) => details.pages[2]?.status === "running" && details.pages[2]?.activeEngine === "tavily"));

		const details = result.details;
		assert.equal(details.status, "completed");
		assert.equal(details.pages.length, 3);
		assert.deepEqual(details.pages.map((page) => [page.url, page.status]), [
			[a, "completed"], [b, "completed"], [c, "completed"],
		]);
		assert.equal(details.pages[0]?.cached, true);
		assert.equal(details.pages[0]?.engine, undefined);
		assert.equal(details.pages[1]?.engine, "keenable");
		assert.equal(details.pages[2]?.engine, "tavily");
		assert.equal(details.omitted, 0);
		assert.equal(result.isError, undefined);
		assert.match(textOf(result), /cached body/);
		assert.match(textOf(result), /keenable body/);
		assert.match(textOf(result), /tavily body/);
		assert.deepEqual(details.pages[0]?.attempts, [{ engine: "cache", result: "ok" }]);
		assert.deepEqual(details.pages[1]?.attempts, [{ engine: "keenable", result: "ok" }]);
		assert.deepEqual(details.pages[2]?.attempts.map((attempt) => `${attempt.engine}:${attempt.result}`), ["keenable:failed", "tavily:ok"]);
		assert.ok(stub.calls.every((call) => !JSON.stringify(call.body).includes(a)), "缓存页不应请求上游");
		assert.equal(stub.calls.filter((call) => call.url.includes("api.tavily.com")).length, 1);
	});
});

test("默认渲染器使用同一契约展示运行状态、缓存、来源与最终页数", async () => {
	seedCached("https://a.example/1", "A", "body");
	stub.set("api.keenable.ai", { body: (req: { body: Record<string, unknown> | undefined }) => ({ results: requested(req).map((url) => ({ url, content: "body", title: "B" })) }) });
	const tool = fetchTool();
	const updates: FetchDetailsV1[] = [];
	const result = await tool.execute("fetch-render", { urls: ["https://a.example/1", "https://b.example/2"] }, undefined, (update) => { updates.push(update.details); }, {} as never);
	const renderer = tool.renderResult!;
	const theme = { fg: (_: string, text: string) => text } as Parameters<typeof renderer>[2];
	const context = { isError: false } as Parameters<typeof renderer>[3];
	const running = updates.find((details) => details.pages.some((page) => page.status === "running"));
	assert.ok(running);
	const progressText = renderer({ content: [], details: running }, { expanded: false, isPartial: true }, theme, context).render(120).join("\n");
	assert.match(progressText, /抓取中/);
	assert.match(progressText, /keenable/);
	const finalText = renderer(result, { expanded: true, isPartial: false }, theme, context).render(120).join("\n");
	assert.match(finalText, /抓取完成.*2 页/);
	assert.match(finalText, /缓存/);
	assert.match(finalText, /A/);
	assert.match(finalText, /B/);
});

test("输出预算省略的页仍为 completed 且不算失败", async () => {
	stub.set("api.keenable.ai", {
		body: (req: { body: Record<string, unknown> | undefined }) => ({
			results: requested(req).map((url) => ({ url, content: "z".repeat(20_000), title: "Big" })),
		}),
	});
	const tool = fetchTool();
	const result = await tool.execute("fetch-budget", { urls: ["https://a.example/1", "https://b.example/2"], max_chars: 20_000 }, undefined, undefined, {} as never);
	const details = result.details;
	assert.equal(details.status, "completed");
	assert.equal(details.omitted, 1);
	assert.equal(details.pages[0]?.status, "completed");
	assert.equal(details.pages[1]?.status, "completed");
	assert.equal(details.pages[1]?.omitted, true);
	assert.equal(details.pages[1]?.content, undefined);
	assert.equal(result.isError, undefined);
	assert.match(textOf(result), /1 page\(s\) omitted/);
});

test("参数错误和全部失败保持 failed/isError，全部失败页逐 URL 记录", async () => {
	const tool = fetchTool();
	const invalid = await tool.execute("fetch-invalid", { url: "ftp://bad.example/x" }, undefined, undefined, {} as never);
	assert.equal(invalid.details.version, 1);
	assert.equal(invalid.details.status, "failed");
	assert.equal(invalid.details.pages.length, 0);
	assert.ok(invalid.details.invalid);
	assert.equal(invalid.isError, true);
	assert.equal(stub.calls.length, 0);

	stub.set("api.keenable.ai", {
		body: (req: { body: Record<string, unknown> | undefined }) => ({
			results: requested(req).map((url) => ({ url, error: { status: 404, message: "gone" } })),
		}),
	});
	const failed = await tool.execute("fetch-failed", { url: "https://gone.example/1" }, undefined, undefined, {} as never);
	assert.equal(failed.details.status, "failed");
	assert.equal(failed.details.pages[0]?.status, "failed");
	assert.match(failed.details.pages[0]?.reason ?? "", /gone/);
	assert.equal(failed.isError, true);
});

test("取消保留已完成/缓存页状态，未完成页为 cancelled，且不交付部分正文", { timeout: 2000 }, async () => {
	const cachedUrl = "https://cached.example/1";
	const slowUrl = "https://slow.example/1";
	seedCached(cachedUrl, "Cached", "cached body");
	stub.set("api.keenable.ai", { body: new Promise(() => {}) });
	const tool = fetchTool();
	const controller = new AbortController();
	const ready = deferred<void>();
	const pending = tool.execute("fetch-cancel", { urls: [cachedUrl, slowUrl] }, controller.signal, ({ details }) => {
		if (details.pages[0]?.status === "completed" && details.pages[1]?.status === "running") ready.resolve();
	}, {} as never);
	await ready.promise;
	controller.abort();
	const result = await pending;
	assert.equal(result.details.status, "cancelled");
	assert.equal(result.details.pages[0]?.status, "completed");
	assert.equal(result.details.pages[0]?.cached, true);
	assert.equal(result.details.pages[1]?.status, "cancelled");
	assert.equal(result.details.pages[1]?.reason, "Cancelled.");
	assert.ok(result.details.pages.every((page) => page.content === undefined));
	assert.equal(result.isError, undefined);
	assert.equal(textOf(result), "Cancelled.");
});

test("onUpdate 同步发起相同请求只共享一次上游执行，最终结果相互独立", async () => {
	const url = "https://shared.example/1";
	stub.set("api.keenable.ai", { body: (req: { body: Record<string, unknown> | undefined }) => ({ results: requested(req).map((item) => ({ url: item, content: "shared body", title: "Shared" })) }) });
	const tool = fetchTool();
	let nested: ReturnType<FetchTool["execute"]> | undefined;
	let reentered = false;
	const first = tool.execute("outer", { urls: [url] }, undefined, ({ details }) => {
		if (reentered || details.pages[0]?.status !== "pending") return;
		reentered = true;
		nested = tool.execute("nested", { urls: [url] }, undefined, undefined, {} as never);
	}, {} as never);
	const left = await first;
	assert.ok(nested);
	const right = await nested;
	assert.equal(stub.calls.length, 1);
	assert.equal(left.details.status, "completed");
	assert.equal(right.details.status, "completed");
	assert.equal(left.details.pages[0]?.content, "shared body");
	left.details.pages[0]!.content = "mutated";
	assert.equal(right.details.pages[0]?.content, "shared body");
});

test("观察回调抛错不影响抓取结果或引擎健康度", async () => {
	const url = "https://broken-ui.example/1";
	stub.set("api.keenable.ai", { body: (req: { body: Record<string, unknown> | undefined }) => ({ results: requested(req).map((item) => ({ url: item, content: "ok", title: "OK" })) }) });
	const tool = fetchTool();
	const result = await tool.execute("broken-ui", { urls: [url] }, undefined, () => { throw new Error("broken UI"); }, {} as never);
	assert.equal(result.details.status, "completed");
	assert.equal(result.details.pages[0]?.status, "completed");
	assert.equal(engineHealth.gateFor("keenable"), undefined);
});

test("旧版无版本记录走旧布局，损坏或未知版本回退正文", async () => {
	const tool = fetchTool();
	const renderer = tool.renderResult!;
	const theme = { fg: (_: string, text: string) => text } as Parameters<typeof renderer>[2];
	const context = { isError: false } as Parameters<typeof renderer>[3];
	const legacy = {
		maxChars: 20_000,
		pages: [{ url: "https://legacy.example/1", content: "body", title: "Legacy", attempts: [] }],
		degraded: [],
		elapsedMs: 5,
		omitted: 0,
	};
	const legacyText = renderer({ content: [{ type: "text", text: "fallback" }], details: legacy as never }, { expanded: false, isPartial: false }, theme, context).render(120).join("\n");
	assert.match(legacyText, /1 页/);
	assert.match(legacyText, /Legacy/);
	for (const details of [{ version: 2 }, { version: 1, pages: "broken" }, {}, { hits: [] }, undefined]) {
		const text = renderer({ content: [{ type: "text", text: "fallback text" }], details: details as never }, { expanded: false, isPartial: false }, theme, context).render(80).join("\n");
		assert.match(text, /fallback text/);
	}
});
