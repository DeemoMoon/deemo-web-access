import assert from "node:assert/strict";
import { test } from "node:test";
import { isSearchDetailsV1, searchDisplayText } from "../../src/present/search-display.ts";
import { classifyOutcome, renderSearchResult } from "../../src/present/search-result.ts";

test("展示契约裁剪后总数与实际 hits 一致，不公开原始分数或 debug", () => {
	const rendered = renderSearchResult(classifyOutcome({
		hits: Array.from({ length: 50 }, (_, i) => ({
			title: `Result ${i}`,
			url: `https://example.com/${i}`,
			snippet: "s".repeat(300),
			engines: ["keenable"],
			debug: { nativeScore: { raw: "private" } },
		})),
		degraded: [], partialFailures: [], enginesUsed: ["keenable"], elapsedMs: 5,
		engines: [{ id: "keenable", label: "Keenable", status: "completed", resultCount: 50, elapsedMs: 3 }],
	}), { query: "q", limit: 50 });
	assert.ok(rendered.details.omitted > 0);
	assert.equal(rendered.details.resultCount, rendered.details.hits.length);
	assert.equal(rendered.details.resultCount + rendered.details.omitted, 50);
	assert.equal(rendered.details.engines[0]?.resultCount, 50);
	assert.ok(rendered.details.hits.every((hit) => !("debug" in hit)));
	assert.equal(isSearchDetailsV1(rendered.details), true);
});

test("公开数据先校验再渲染：未知状态、坏数组、非有限耗时和不一致条数均被拒绝", () => {
	const { details } = renderSearchResult({ kind: "cancelled" }, { query: "q", limit: 5 });
	for (const patch of [
		{ version: 2 }, { status: "future" }, { hits: null }, { resultCount: 1 }, { elapsedMs: Infinity },
		{ engines: [{ id: "x", label: "X", status: "future" }] },
		{ engines: [{ id: "x", label: "X", status: "completed", resultCount: -1 }] },
		{ partialFailures: [{ engine: "x", reason: "bad", kind: "future" }] },
		{ partialFailures: [{ engine: "x", reason: "bad", kind: { toString: null } }] },
	]) assert.equal(isSearchDetailsV1({ ...details, ...patch }), false);
	assert.equal(isSearchDetailsV1({ ...details, optionalFutureField: true }), true);
});

test("默认展示保留行布局，并剥除外部结果和引擎说明中的控制字符", () => {
	const { details } = renderSearchResult({ kind: "cancelled" }, { query: "q", limit: 5 });
	details.engines = [{ id: "x", label: "X\u001b[2J", status: "failed", reason: "bad\u0007" }];
	const text = searchDisplayText(details, false);
	assert.match(text, /\nX/);
	assert.doesNotMatch(text, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
});
