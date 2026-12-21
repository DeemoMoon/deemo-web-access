import assert from "node:assert/strict";
import { test } from "node:test";
import type { FetchDetailsV1, FetchPageV1 } from "../../src/contract/fetch-display.ts";
import {
	fetchDisplayText,
	isFetchDetailsV1,
	isLegacyFetchDetails,
} from "../../src/present/fetch-display.ts";
import {
	renderFetchCancelled,
	renderFetchProgress,
	renderFetchResult,
	summarizeFetchDetails,
} from "../../src/present/fetch-result.ts";
import type { FetchOutcome } from "../../src/router/fetch.ts";

const basePage = (partial: Partial<FetchPageV1> = {}): FetchPageV1 => ({
	url: "https://a.example/1",
	status: "completed",
	content: "body",
	title: "A",
	finalUrl: "https://a.example/1",
	attempts: [],
	...partial,
});

const baseDetails = (partial: Partial<FetchDetailsV1> = {}): FetchDetailsV1 => ({
	version: 1,
	maxChars: 20_000,
	status: "completed",
	pages: [basePage()],
	degraded: [],
	elapsedMs: 5,
	omitted: 0,
	...partial,
});

test("v1 校验：拒绝未知状态、坏页、坏 attempts 和不完整数据", () => {
	assert.equal(isFetchDetailsV1(baseDetails()), true);
	assert.equal(isFetchDetailsV1(baseDetails({ pages: [basePage({ status: "running", activeEngine: "keenable" })] })), true);
	for (const patch of [
		{ version: 2 }, { status: "future" }, { maxChars: -1 }, { elapsedMs: Infinity },
		{ omitted: -1 }, { pages: null }, { pages: [basePage({ status: "future" as never })] },
		{ pages: [basePage({ content: 1 as never })] }, { pages: [basePage({ attempts: null as never })] },
		{ pages: [basePage({ attempts: [{ engine: "x" }] as never })] }, { degraded: [1] },
		{ invalid: { reason: "r" } },
	] as Array<Record<string, unknown>>) {
		assert.equal(isFetchDetailsV1({ ...baseDetails(), ...patch }), false, JSON.stringify(patch));
	}
	assert.equal(isFetchDetailsV1({ ...baseDetails(), futureOptionalField: true }), true);
});

test("旧版无版本记录先校验；合法旧记录保留，不完整/损坏数据拒绝", () => {
	// 旧记录没有 status；构造时删掉该字段
	const { status: _status, ...oldPage } = basePage();
	const old = { maxChars: 20_000, pages: [oldPage], degraded: [], elapsedMs: 5, omitted: 0 };
	assert.equal(isLegacyFetchDetails(old), true);
	assert.equal(isLegacyFetchDetails({}), false);
	assert.equal(isLegacyFetchDetails({ hits: [] }), false);
	assert.equal(isLegacyFetchDetails({ ...old, version: 2 }), false);
	assert.equal(isLegacyFetchDetails({ ...old, pages: [{ url: 1 }] }), false);
	assert.equal(isLegacyFetchDetails({ ...old, pages: [{ ...oldPage, attempts: undefined }] }), false);
});

test("最终结果补齐 version/status/页状态，并支持工具测量的总耗时", () => {
	const outcome: FetchOutcome = {
		pages: [
			{ url: "https://a.example/1", content: "body", finalUrl: "https://a.example/1", engine: "keenable", attempts: [{ engine: "keenable", result: "ok" }] },
			{ url: "https://b.example/2", reason: "HTTP 404", attempts: [{ engine: "keenable", result: "failed", reason: "HTTP 404" }] },
		],
		degraded: [],
		elapsedMs: 5,
	};
	const rendered = renderFetchResult(outcome, { maxChars: 20_000, elapsedMs: 17 });
	assert.equal(rendered.details.version, 1);
	assert.equal(rendered.details.status, "completed");
	assert.equal(rendered.details.elapsedMs, 17);
	assert.deepEqual(rendered.details.pages.map((page) => page.status), ["completed", "failed"]);
	assert.equal(rendered.isError, false);
	assert.deepEqual(summarizeFetchDetails(rendered.details), { shown: 1, failed: 1, omitted: 0 });
});

test("进度只发布状态/来源/缓存标记，不发布正文和 attempts", () => {
	const details = renderFetchProgress({
		maxChars: 20_000,
		elapsedMs: 9,
		pages: [
			basePage({ status: "completed", cached: true, content: "secret body", title: "A", attempts: [{ engine: "cache", result: "ok" }] }),
			basePage({ url: "https://b.example/2", status: "running", activeEngine: "keenable", content: undefined, title: undefined, finalUrl: undefined }),
		],
	});
	assert.equal(details.version, 1);
	assert.equal(details.status, "running");
	assert.equal(details.elapsedMs, 9);
	assert.deepEqual(details.pages[0], { url: "https://a.example/1", status: "completed", cached: true, attempts: [] });
	assert.deepEqual(details.pages[1], { url: "https://b.example/2", status: "running", activeEngine: "keenable", attempts: [] });
	assert.equal(isFetchDetailsV1(details), true);
});

test("取消保留完成/失败页，把未完成页标为 cancelled，且不携带正文", () => {
	const details = renderFetchCancelled({
		maxChars: 20_000,
		elapsedMs: 11,
		pages: [
			basePage({ status: "completed", content: "done", engine: "keenable" }),
			basePage({ url: "https://b.example/2", status: "failed", reason: "404", content: undefined }),
			basePage({ url: "https://c.example/3", status: "running", activeEngine: "tavily", content: "partial" }),
		],
	});
	assert.equal(details.status, "cancelled");
	assert.deepEqual(details.pages.map((page) => page.status), ["completed", "failed", "cancelled"]);
	assert.ok(details.pages.every((page) => page.content === undefined));
	assert.equal(details.pages[2]?.activeEngine, undefined);
	assert.equal(details.pages[2]?.reason, "Cancelled.");
	assert.equal(isFetchDetailsV1(details), true);
});

test("默认展示使用状态统计失败页，剥除控制字符并区分省略页", () => {
	const details = baseDetails({
		pages: [
			basePage({ title: "A\u001b[2J", url: "https://a.example/\u0007", content: "body" }),
			basePage({ url: "https://b.example/2", status: "failed", content: undefined, title: undefined, finalUrl: undefined, reason: "bad\u0007" }),
			basePage({ url: "https://c.example/3", status: "completed", content: undefined, omitted: true, reason: "omitted (total output budget)" }),
		],
		omitted: 1,
	});
	const text = fetchDisplayText(details, false);
	assert.match(text, /1 页/);
	assert.match(text, /1 页失败/);
	assert.match(text, /省略 1/);
	assert.match(text, /等待|完成|失败/);
	assert.doesNotMatch(text, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
});
