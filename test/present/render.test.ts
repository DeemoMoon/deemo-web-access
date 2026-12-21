import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { classifyOutcome, OUTPUT_BUDGET_CHARS, renderSearchResult } from "../../src/present/search-result.ts";
import type { SearchOutcome } from "../../src/router/types.ts";

const opts = { query: "q", limit: 5 };

const outcome = (partial: Partial<SearchOutcome> = {}): SearchOutcome => ({
	hits: [],
	degraded: [],
	partialFailures: [],
	enginesUsed: [],
	elapsedMs: 1,
	...partial,
});

describe("empty 分支", () => {
	test("无降级时只有固定提示", () => {
		const rendered = renderSearchResult(classifyOutcome(outcome()), opts);
		assert.equal(rendered.content, "No results. Try different wording, or relax include_domains / published_after.");
		assert.equal(rendered.isError, false);
	});

	test("有引擎失败时也要说出来（一家 0 命中 + 一家超时仍是 empty，不是 all-failed）", () => {
		const rendered = renderSearchResult(
			classifyOutcome(
				outcome({
					enginesUsed: ["keenable"],
					partialFailures: [
						{ engine: "tavily", reason: "timed out", kind: "soft" },
						{ engine: "exa", reason: "exa request failed (HTTP 502)", kind: "soft" },
					],
				}),
			),
			opts,
		);
		assert.equal(rendered.isError, false, "有一家正常应答（0 命中）就不是执行失败");
		assert.ok(rendered.content.includes("No results"));
		assert.ok(rendered.content.includes("(failed: tavily timed out; exa exa request failed (HTTP 502))"), rendered.content);
	});

	test("控制字符进不了 details / content（旧 session 的外部构造也不放过）", () => {
		const rendered = renderSearchResult(
			classifyOutcome(
				outcome({
					degraded: ["keenable: \u001b]52;c;Zm9v\u0007skipped"],
					partialFailures: [{ engine: "tavily", reason: "bad\u001b[2J", kind: "soft" }],
				}),
			),
			{ query: "q\u001b[1m", limit: 5 },
		);
		const flat = JSON.stringify(rendered.details) + rendered.content;
		assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(flat), false, flat);
	});

	test("有降级时把原因说出来（不能只说『换个说法』）", () => {
		const rendered = renderSearchResult(
			classifyOutcome(
				outcome({
					degraded: ["keenable: skipped (rate limit hit, retry in 60s)", "tavily: local domain filter 4 results -> 0"],
				}),
			),
			opts,
		);
		assert.ok(rendered.content.includes("No results"));
		assert.ok(rendered.content.includes("Degraded: keenable: skipped"), rendered.content);
		assert.ok(rendered.content.includes("tavily: local domain filter"), rendered.content);
	});
});

describe("hits 渲染", () => {
	const hit = (source?: "structured" | "estimated") => ({
		url: "https://a.example/1",
		title: "A",
		snippet: "s",
		publishedAt: "2026-11-25T00:00:00.000Z",
		...(source ? { publishedAtSource: source } : {}),
		engines: ["keenable"],
	});

	test("structured 日期不加标注", () => {
		const rendered = renderSearchResult(classifyOutcome(outcome({ hits: [hit("structured")] })), opts);
		assert.ok(rendered.content.includes("published: 2026-11-25T00:00:00.000Z"));
		assert.equal(rendered.content.includes("(estimated)"), false);
	});

	test("estimated 日期标注 (estimated)", () => {
		const rendered = renderSearchResult(classifyOutcome(outcome({ hits: [hit("estimated")] })), opts);
		assert.ok(rendered.content.includes("published: 2026-11-25T00:00:00.000Z (estimated)"), rendered.content);
	});
});

describe("其余结果类型", () => {
	test("ok + 输出预算：超出时省略并提示，不诱导提高 limit", () => {
		const hit = (i: number) => ({
			url: `https://a.example/${i}`,
			title: `T${i}`,
			snippet: "s".repeat(300),
			engines: ["keenable"],
		});
		const many = Array.from({ length: 50 }, (_, i) => hit(i));
		const rendered = renderSearchResult(classifyOutcome(outcome({ hits: many, enginesUsed: ["keenable"] })), {
			query: "q",
			limit: 50,
		});
		assert.equal(rendered.isError, false);
		assert.ok(rendered.details.omitted > 0);
		assert.ok(rendered.content.includes("results omitted"));
		assert.ok(rendered.content.includes("instead of raising limit"), "要给出替代动作");
		assert.equal(rendered.details.hits.length, many.length - rendered.details.omitted, "details 与 content 一致");
	});

	test("all-failed：逐引擎原因 + 不要原样重试", () => {
		const rendered = renderSearchResult(
			classifyOutcome(
				outcome({ partialFailures: [{ engine: "keenable", reason: "rate limit hit", kind: "rate-limit" }] }),
			),
			opts,
		);
		assert.equal(rendered.isError, true);
		assert.ok(rendered.content.includes("keenable: rate limit hit"));
		assert.ok(rendered.content.includes("Do not retry the same query"));
	});

	test("invalid：isError，且带 fix", () => {
		const rendered = renderSearchResult({ kind: "invalid", message: "query is empty." }, opts);
		assert.equal(rendered.isError, true);
		assert.equal(rendered.content, "query is empty.");
	});

	test("cancelled 与 error 都产出同一形状的 details", () => {
		const cancelled = renderSearchResult({ kind: "cancelled" }, opts);
		assert.equal(cancelled.isError, false);
		assert.equal(cancelled.content, "Cancelled.");

		const errored = renderSearchResult({ kind: "error", message: "web_search failed: boom" }, opts);
		assert.equal(errored.isError, true);
		for (const key of ["query", "limit", "hits", "omitted", "degraded", "partialFailures", "enginesUsed", "elapsedMs"]) {
			assert.ok(key in cancelled.details && key in errored.details, `details 缺少 ${key}`);
		}
	});
});

describe("输出预算：尾部按真实长度预留", () => {
	test("50 条结果 + 长 degraded + 长失败原因：content 仍不超过预算", () => {
		const hits = Array.from({ length: 50 }, (_, i) => ({
			url: `https://a.example/${i}`,
			title: `Result ${i}`,
			snippet: "s".repeat(300),
			engines: ["keenable"],
		}));
		const degraded = Array.from({ length: 12 }, (_, i) => `keenable: note ${i} ${"x".repeat(60)}`);
		const partialFailures = Array.from({ length: 4 }, (_, i) => ({
			engine: `e${i}`,
			reason: "r".repeat(200),
			kind: "soft" as const,
		}));
		const rendered = renderSearchResult(
			classifyOutcome(outcome({ hits, degraded, partialFailures, enginesUsed: ["keenable"] })),
			{ query: "q", limit: 50 },
		);
		assert.ok(rendered.content.length <= OUTPUT_BUDGET_CHARS, `content=${rendered.content.length}`);
		assert.ok(rendered.details.omitted > 0, "装不下就该报 omitted");
		assert.ok(rendered.content.includes("…and 4 more"), "debraded 超过 8 条要折叠并报剩余数");
	});
});

test("超长单条 degraded 被截断，不挤光正文结果", () => {
	const hits = Array.from({ length: 5 }, (_, i) => ({ url: `https://a.example/${i}`, title: `R${i}`, engines: ["keenable"] }));
	const degraded = [`keenable: ${"x".repeat(20000)}`];
	const rendered = renderSearchResult(
		classifyOutcome(outcome({ hits, degraded, enginesUsed: ["keenable"] })),
		{ query: "q", limit: 5 },
	);
	assert.ok(rendered.content.length <= OUTPUT_BUDGET_CHARS, `content=${rendered.content.length}`);
	assert.ok(rendered.content.includes("1. R0"), "正文结果应照常渲染，而不是被超长 degraded 挤成 0 条");
});
