import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { classifyDeepSeekError, deepseekResultsToRawHits } from "../../src/adapters/deepseek.search.ts";
import { classifyExaError, exaResultsToRawHits } from "../../src/adapters/exa.search.ts";
import { DeepSeekError } from "../../src/engines/deepseek.ts";
import { ExaError } from "../../src/engines/exa.ts";

describe("DeepSeek adapter", () => {
	test("snippet 缺失时退回 summary；rerankScore 进 nativeScore", () => {
		const [hit] = deepseekResultsToRawHits([
			{ title: "T", url: "https://a/1", summary: "long summary", rerankScore: 1.8, publishedAt: "2026-11-26T00:00:00Z" },
		]);
		assert.equal(hit?.snippet, "long summary");
		assert.equal(hit?.nativeScore, 1.8);
		assert.equal(hit?.publishedAtSource, "structured");
	});

	test("错误分类", () => {
		assert.equal(classifyDeepSeekError(new DeepSeekError("x", { status: 429 })).kind, "rate-limit");
		assert.equal(classifyDeepSeekError(new DeepSeekError("x", { code: "insufficient_balance" })).kind, "hard");
		assert.equal(classifyDeepSeekError(new DeepSeekError("x", { param: "DEEPSEEK_API_KEY" })).kind, "hard");
		assert.equal(classifyDeepSeekError(new DeepSeekError("x", { status: 503 })).kind, "soft");
		assert.equal(classifyDeepSeekError(new DeepSeekError("x", { retryable: true })).kind, "soft");
		assert.equal(
			classifyDeepSeekError(new DeepSeekError("x", { status: 200, code: "INVALID_RESPONSE" })).kind,
			"soft",
			"200 + 脏结构不能按 hard 熔断 10 分钟（#12）",
		);
	});
});

describe("Exa adapter", () => {
	test("snippet 回退链：snippet → summary → text", () => {
		const [a, b] = exaResultsToRawHits([
			{ title: "A", url: "https://a/1", summary: "s", text: "t" },
			{ title: "B", url: "https://a/2", text: "t" },
		]);
		assert.equal(a?.snippet, "s");
		assert.equal(b?.snippet, "t");
	});

	test("错误分类", () => {
		assert.equal(classifyExaError(new ExaError("x", { status: 429 })).kind, "rate-limit");
		assert.equal(classifyExaError(new ExaError("x", { tag: "INVALID_API_KEY" })).kind, "hard");
		assert.equal(classifyExaError(new ExaError("x", { param: "numResults" })).kind, "hard");
		assert.equal(classifyExaError(new ExaError("x", { status: 502 })).kind, "soft");
		assert.equal(
			classifyExaError(new ExaError("x", { status: 200, tag: "INVALID_RESPONSE" })).kind,
			"soft",
			"200 + 脏结构不能按 hard 熔断 10 分钟（#12）",
		);
	});
});
