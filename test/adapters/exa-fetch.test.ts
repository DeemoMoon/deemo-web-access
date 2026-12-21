/**
 * Exa 抓取适配器（`fetchWithExa`）的契约测试。
 *
 * 两个不可回退的行为：
 *   1. 抓取只请求正文（`text`），**不再同时买 highlights**；没有正文的页面是
 *      per-URL soft failure，而不是把 snippet/summary 当成全文返回。
 *   2. `statuses[].id` 可能是文档 ID，必须能归因回请求时的 URL（见 2.0）。
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { fetchWithExa } from "../../src/adapters/exa.fetch.ts";
import { installFetchStub, withEnv } from "../helpers.ts";

const EXA = "api.exa.ai";
let stub: ReturnType<typeof installFetchStub>;

beforeEach(() => {
	stub = installFetchStub();
});
afterEach(() => stub.restore());

const contents = (payload: unknown) => ({ requestId: "req-1", ...(payload as object) });

/** `withEnv` 的异步重载要求回调返回 void，这里包一层把适配器结果带出来。 */
async function withExaKey<T>(fn: () => Promise<T>): Promise<T> {
	let result!: T;
	await withEnv({ EXA_API_KEY: "exa-key" }, async () => {
		result = await fn();
	});
	return result;
}

describe("fetchWithExa：只请求正文", () => {
	test("请求体带 highlights:false，只买 text 一种视图", async () => {
		stub.set(EXA, {
			body: contents({ results: [{ url: "https://a.example/1", title: "A", text: "full text" }], statuses: [] }),
		});
		await withEnv({ EXA_API_KEY: "exa-key" }, async () => {
			await fetchWithExa({ maxChars: 50_000 }, ["https://a.example/1"]);
		});
		assert.equal(stub.calls[0]?.body?.highlights, false, "不能继续默认买 highlights");
		assert.deepEqual(stub.calls[0]?.body?.text, { maxCharacters: 50_000 });
	});

	test("没有 text 但有 snippet/summary → soft failure，不能伪装成正文", async () => {
		stub.set(EXA, {
			body: contents({
				results: [
					{
						url: "https://a.example/1",
						title: "A",
						snippet: "highlight only",
						summary: "summary only",
					},
				],
				statuses: [{ id: "https://a.example/1", status: "success" }],
			}),
		});
		const outcome = await withExaKey(() => fetchWithExa({ maxChars: 50_000 }, ["https://a.example/1"]));
		assert.equal(outcome.pages.length, 0, "snippet/summary 不是正文");
		assert.equal(outcome.failures.length, 1, "必须显式产出 per-URL failure（不能静默丢页）");
		assert.equal(outcome.failures[0]?.url, "https://a.example/1");
		assert.equal(outcome.failures[0]?.failureKind, "soft");
		assert.match(outcome.failures[0]?.reason ?? "", /no text/i);
	});

	test("有 text 时正常返回，并按 maxChars 标记截断", async () => {
		stub.set(EXA, {
			body: contents({
				results: [{ url: "https://a.example/1", title: "A", text: "x".repeat(50_000) }],
				statuses: [{ id: "https://a.example/1", status: "success" }],
			}),
		});
		const outcome = await withExaKey(() => fetchWithExa({ maxChars: 50_000 }, ["https://a.example/1"]));
		assert.equal(outcome.pages.length, 1);
		assert.equal(outcome.pages[0]?.content.length, 50_000);
		assert.equal(outcome.pages[0]?.truncated, true);
	});
});

describe("fetchWithExa：statuses 归因", () => {
	test("多 URL 批次里无法归因的 status id 只发 note（不伪造 URL failure）", async () => {
		stub.set(EXA, {
			body: contents({
				results: [
					{ id: "doc-1", url: "https://a.example/1", title: "A", text: "ok" },
					{ id: "doc-2", url: "https://a.example/2", title: "B", text: "ok" },
				],
				statuses: [
					{ id: "https://a.example/1", status: "success" },
					// Exa 的类型注释明确说这里可能是文档 ID
					{ id: "doc-3", status: "error", error: { tag: "CRAWL_NOT_FOUND", httpStatusCode: 404 } },
				],
			}),
		});
		const outcome = await withExaKey(() =>
			fetchWithExa({ maxChars: 50_000 }, ["https://a.example/1", "https://a.example/2"]),
		);
		assert.equal(outcome.pages.length, 2);
		// doc-3 无法归因：多 URL 批次不能猜，只能作为批次 notes 上报（不能伪造 URL failure）
		assert.equal(outcome.failures.some((failure) => failure.url === "doc-3"), false);
		assert.ok(
			(outcome.notes ?? []).some((note) => note.includes("doc-3")),
			`无法归因的 status 必须可见，实际 notes=${JSON.stringify(outcome.notes)}`,
		);
	});

	test("防御性：同一文档 ID 同时出现在 results 与 error status 时按映射归因", async () => {
		// 真实上游不应出现这种矛盾响应；这里覆盖 docIdToUrl 映射的防御分支。
		stub.set(EXA, {
			body: contents({
				results: [{ id: "doc-1", url: "https://a.example/1", title: "A", text: "ok" }],
				statuses: [{ id: "doc-1", status: "error", error: { tag: "CRAWL_FAILED", httpStatusCode: 500 } }],
			}),
		});
		const outcome = await withExaKey(() => fetchWithExa({ maxChars: 50_000 }, ["https://a.example/1"]));
		assert.equal(outcome.failures[0]?.url, "https://a.example/1");
	});

	test("单 URL 批次里文档 ID 可直接归给唯一请求 URL", async () => {
		stub.set(EXA, {
			body: contents({
				results: [],
				statuses: [{ id: "doc-unknown", status: "error", error: { tag: "CRAWL_NOT_FOUND", httpStatusCode: 404 } }],
			}),
		});
		const outcome = await withExaKey(() => fetchWithExa({ maxChars: 50_000 }, ["https://a.example/1"]));
		assert.equal(outcome.failures.length, 1);
		assert.equal(outcome.failures[0]?.url, "https://a.example/1");
	});
});