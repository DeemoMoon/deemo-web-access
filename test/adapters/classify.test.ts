import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { classifyKeenableError } from "../../src/adapters/keenable.search.ts";
import { classifyTavilyError } from "../../src/adapters/tavily.search.ts";
import { KeenableError } from "../../src/engines/keenable.ts";
import { TavilyError } from "../../src/engines/tavily.ts";

/**
 * 这些用例守的是"上游已经算好答案、我们不要把它丢掉"：
 * 分类错一次，健康度就是 10 分钟硬熔断。
 */
describe("classifyKeenableError", () => {
	test("429 无论走 code / type / status 都算限流", () => {
		assert.equal(classifyKeenableError(new KeenableError("x", { code: "rate_limit_per_second" })).kind, "rate-limit");
		assert.equal(classifyKeenableError(new KeenableError("x", { type: "rate_limit_error" })).kind, "rate-limit");
		assert.equal(classifyKeenableError(new KeenableError("x", { status: 429 })).kind, "rate-limit");
	});

	test("Retry-After 被带出来", () => {
		const result = classifyKeenableError(new KeenableError("x", { status: 429, retryAfterSeconds: 30 }));
		assert.equal(result.retryAfterMs, 30_000);
	});

	test("5xx / retryable / 网络都算软错误", () => {
		assert.equal(classifyKeenableError(new KeenableError("x", { status: 500 })).kind, "soft");
		assert.equal(classifyKeenableError(new KeenableError("x", { status: 503, retryable: true })).kind, "soft");
		assert.equal(classifyKeenableError(new KeenableError("x", { code: "network_error" })).kind, "soft");
		assert.equal(classifyKeenableError(new KeenableError("x", { code: "invalid_response" })).kind, "soft");
	});

	test("凭据/额度是硬错误", () => {
		assert.equal(classifyKeenableError(new KeenableError("x", { status: 401 })).kind, "hard");
		assert.equal(classifyKeenableError(new KeenableError("x", { code: "insufficient_credits" })).kind, "hard");
	});
});

describe("classifyTavilyError", () => {
	test("429 限流、432 额度、401/403 凭据", () => {
		assert.equal(classifyTavilyError(new TavilyError("x", { status: 429 })).kind, "rate-limit");
		assert.equal(classifyTavilyError(new TavilyError("x", { status: 432 })).kind, "hard");
		assert.equal(classifyTavilyError(new TavilyError("x", { status: 401 })).kind, "hard");
	});

	test("434（容量，可重试）与 200+脏响应体算软错误（不能变成 10 分钟熔断）", () => {
		assert.equal(classifyTavilyError(new TavilyError("x", { status: 434, retryable: true })).kind, "soft");
		assert.equal(classifyTavilyError(new TavilyError("x", { status: 200, retryable: true })).kind, "soft");
	});

	test("5xx 算软错误", () => {
		assert.equal(classifyTavilyError(new TavilyError("x", { status: 502 })).kind, "soft");
	});
});
