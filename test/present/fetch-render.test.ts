import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { classifyFetch, renderFetchResult, summarizeFetchDetails } from "../../src/present/fetch-result.ts";
import type { FetchOutcome } from "../../src/router/fetch.ts";

const opts = { maxChars: 1_000 };
const outcome = (partial: Partial<FetchOutcome> = {}): FetchOutcome => ({
	pages: [],
	degraded: [],
	elapsedMs: 5,
	...partial,
});

const page = (partial: Partial<FetchOutcome["pages"][number]> = {}) => ({
	url: "https://a.example/1",
	content: "body",
	finalUrl: "https://a.example/1",
	title: "A",
	engine: "keenable" as const,
	attempts: [],
	...partial,
});

const failed = (url: string, reason: string) => ({ url, reason, attempts: [] });

describe("classifyFetch", () => {
	test("4 种类型", () => {
		assert.equal(classifyFetch(outcome({ invalid: { reason: "r", fix: "f" } })), "invalid");
		assert.equal(classifyFetch(outcome({ pages: [page()] })), "ok");
		assert.equal(classifyFetch(outcome({ pages: [page(), failed("https://b/2", "404")] })), "partial");
		assert.equal(classifyFetch(outcome({ pages: [failed("https://b/2", "404")] })), "all-failed");
	});
});

describe("renderFetchResult", () => {
	test("ok：标题 + 最终 URL + 正文 + 来源", () => {
		const rendered = renderFetchResult(outcome({ pages: [page()] }), opts);
		assert.equal(rendered.isError, false);
		assert.ok(rendered.content.includes("# A"));
		assert.ok(rendered.content.includes("https://a.example/1"));
		assert.ok(rendered.content.includes("body"));
		assert.ok(rendered.content.includes("Fetched by: keenable"));
	});

	test("全文只在展示时被截断：按实际全文长度续读，不误报会重抓", () => {
		const rendered = renderFetchResult(
			outcome({ pages: [page({ content: "x".repeat(24_000), totalChars: 24_000, cachedChars: 50_000 })] }),
			{ maxChars: 20_000 },
		);
		assert.match(rendered.content, /Truncated: 20000 of 24000 chars/);
		assert.match(rendered.content, /max_chars=24000 to read the full fetched text/);
		assert.match(rendered.content, /cached copy is still available/);
		assert.doesNotMatch(rendered.content, /would fetch the page again|no re-fetch/);
	});

	test("上游未报告截断状态和总长度：显示下界，仍可续读已取得的正文", () => {
		const rendered = renderFetchResult(
			outcome({ pages: [page({ engine: "tavily", content: "x".repeat(24_000), cachedChars: 50_000 })] }),
			{ maxChars: 20_000 },
		);
		assert.match(rendered.content, /Truncated: 20000 of 24000\+ chars/);
		assert.match(rendered.content, /max_chars=24000 to read the fetched portion/);
		assert.doesNotMatch(rendered.content, /read the full|fetch the page again/);
	});

	test("上游没有给足正文且已全部显示：续读跨过原请求上限，并明确会重抓", () => {
		const rendered = renderFetchResult(
			outcome({ pages: [page({ content: "x".repeat(19_000), truncated: true, totalChars: 60_000, cachedChars: 50_000 })] }),
			{ maxChars: 20_000 },
		);
		assert.match(rendered.content, /Truncated: 19000 of 60000 chars/);
		assert.match(rendered.content, /max_chars=60000 to fetch the page again/);
		assert.doesNotMatch(rendered.content, /no re-fetch|read the full/);
	});

	test("上游报告小数长度时，显示下界并给出有效的整数 max_chars", () => {
		const rendered = renderFetchResult(
			outcome({ pages: [page({ content: "x".repeat(19_000), truncated: true, totalChars: 60_000.5, cachedChars: 50_000 })] }),
			{ maxChars: 20_000 },
		);
		assert.match(rendered.content, /Truncated: 19000 of 19000\+ chars/);
		assert.match(rendered.content, /max_chars=60001 to fetch the page again/);
	});

	test("provider 封顶也能续读已取得的正文，但不承诺读完整页", () => {
		const capped = page({ content: "x".repeat(5_000), truncated: true, cappedByProvider: true, cachedChars: 5_000 });
		const rendered = renderFetchResult(outcome({ pages: [capped] }), opts);
		assert.match(rendered.content, /max_chars=5000 to read the fetched portion/);
		assert.match(rendered.content, /This source cannot return more text for this page/);
		assert.doesNotMatch(rendered.content, /read the full/);

		const atCap = renderFetchResult(outcome({ pages: [capped] }), { maxChars: 5_000 });
		assert.match(atCap.content, /This source cannot return more text for this page/);
		assert.doesNotMatch(atCap.content, /call web_fetch again/);
	});

	test("已用最大抓取额度但上游仍截断：不建议再调用", () => {
		const rendered = renderFetchResult(
			outcome({ pages: [page({ content: "x".repeat(800), truncated: true, cachedChars: 200_000 })] }),
			opts,
		);
		assert.match(rendered.content, /no larger request is available with max_chars/);
		assert.doesNotMatch(rendered.content, /call web_fetch again/);
	});

	test("上游截断且没有回报 totalChars 时使用下界（5000+）", () => {
		const rendered = renderFetchResult(outcome({ pages: [page({ content: "x".repeat(5_000), truncated: true })] }), opts);
		assert.match(rendered.content, /of 5000\+ chars/);
	});

	test("details 里的网页可控字段剥掉控制字符（TUI 直接写终端）", () => {
		const rendered = renderFetchResult(
			outcome({
				pages: [
					page({
						title: "# \u001b]52;c;Zm9v\u0007T",
						finalUrl: "https://a.example/\u001b[2J",
						reason: undefined,
					}),
				],
				degraded: ["tavily: skipped (\u0007bell)"],
			}),
			opts,
		);
		const flat = JSON.stringify(rendered.details) + rendered.content;
		assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(flat), false, flat);
	});

	test("缓存命中标注", () => {
		const rendered = renderFetchResult(outcome({ pages: [page({ cached: true })] }), opts);
		assert.ok(rendered.content.includes("served from cache"));
	});

	test("partial：成功页正文 + 失败清单", () => {
		const rendered = renderFetchResult(
			outcome({ pages: [page(), failed("https://b.example/2", "HTTP 404")] }),
			opts,
		);
		assert.equal(rendered.isError, false);
		assert.ok(rendered.content.includes("body"));
		assert.ok(rendered.content.includes("Failed:\n- https://b.example/2: HTTP 404"), rendered.content);
	});

	test("all-failed 才是 isError，并逐 URL 列出原因", () => {
		const rendered = renderFetchResult(
			outcome({ pages: [failed("https://b.example/2", "HTTP 403 (blocked)"), failed("https://c.example/3", "timed out")] }),
			opts,
		);
		assert.equal(rendered.isError, true);
		assert.ok(rendered.content.includes("Could not fetch any"));
		assert.ok(rendered.content.includes("https://b.example/2: HTTP 403 (blocked)"));
		assert.ok(rendered.content.includes("https://c.example/3: timed out"));
	});

	test("invalid：reason + fix，且 isError", () => {
		const rendered = renderFetchResult(outcome({ invalid: { reason: "no URL given", fix: "pass url" } }), opts);
		assert.equal(rendered.isError, true);
		assert.ok(rendered.content.includes("Invalid request: no URL given"));
		assert.ok(rendered.content.includes("Fix: pass url"));
	});

	test("总预算 30k：超出时省略后续页并说明", () => {
		// 每页 20k 且 max_chars=20k（不触发单页截断）→ 第二页会撞上 30k 总预算
		const big = (n: number) => page({ url: `https://a.example/${n}`, content: "z".repeat(20_000), totalChars: 20_000 });
		const rendered = renderFetchResult(outcome({ pages: [big(1), big(2)] }), { maxChars: 20_000 });
		assert.equal(rendered.details.omitted, 1, `omitted=${rendered.details.omitted}`);
		assert.ok(rendered.content.includes("1 page(s) omitted"));
		assert.ok(rendered.content.includes("Request fewer URLs per call or lower max_chars"));
	});

	test("#4 单页 max_chars 大于总预算：第一页必须可见（不能被整页省略）", () => {
		const rendered = renderFetchResult(
			outcome({ pages: [page({ content: "z".repeat(40_000), totalChars: 40_000 })] }),
			{ maxChars: 40_000 },
		);
		assert.equal(rendered.details.omitted, 0, "单页不该被总预算省略");
		assert.ok(rendered.content.includes("z".repeat(1_000)), "正文必须出现");
		assert.equal(rendered.content.includes("page(s) omitted"), false);
		assert.equal(rendered.details.pages[0]?.content?.length, 40_000, "details 与输出对齐");
	});

	test("#4 多页：第一页给足，后续页省略；details 里省略页不带正文", () => {
		const big = (n: number) =>
			page({ url: `https://a.example/${n}`, content: `${n}`.repeat(20_000), totalChars: 20_000 });
		const rendered = renderFetchResult(outcome({ pages: [big(1), big(2), big(3)] }), { maxChars: 20_000 });
		assert.equal(rendered.details.omitted, 2);
		assert.ok(rendered.content.includes("1".repeat(1_000)), "第一页正文必须出现");
		assert.equal(rendered.details.pages[0]?.content?.length, 20_000);
		assert.equal(rendered.details.pages[1]?.content, undefined, "省略页不应在 details 里保留正文");
		assert.equal(rendered.details.pages[1]?.omitted, true);
	});

	test("审计 W1：被总预算省略的页不算失败（TUI 统计）", () => {
		const big = (n: number) =>
			page({ url: `https://a.example/${n}`, content: `${n}`.repeat(20_000), totalChars: 20_000 });
		const rendered = renderFetchResult(outcome({ pages: [big(1), big(2), big(3)] }), { maxChars: 20_000 });
		const summary = summarizeFetchDetails(rendered.details);
		assert.deepEqual(summary, { shown: 1, failed: 0, omitted: 2 });
	});

	test("降级信息附在尾部", () => {
		const rendered = renderFetchResult(
			outcome({ pages: [page()], degraded: ["tavily: skipped (rate limit, retry in 60s)"] }),
			opts,
		);
		assert.ok(rendered.content.includes("Degraded: tavily: skipped"));
	});
});
