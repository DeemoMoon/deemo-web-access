import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { queryUsage, type FetchLike } from "../../src/usage/query.ts";
import { deepseekManifest } from "../../src/contract/capabilities/deepseek.ts";
import { tavilyManifest } from "../../src/contract/capabilities/tavily.ts";
import { keenableManifest } from "../../src/contract/capabilities/keenable.ts";

const okFetch = (body: unknown): FetchLike => async () => ({ ok: true, json: async () => body });

describe("queryUsage: DeepSeek 余额", () => {
	test("未声明 usageApi → undefined", async () => {
		const manifest = { ...deepseekManifest, usageApi: undefined };
		const r = await queryUsage("deepseek", manifest, { env: { DEEPSEEK_API_KEY: "k" } as NodeJS.ProcessEnv });
		assert.equal(r, undefined);
	});

	test("缺 key → undefined 且不发请求", async () => {
		let called = false;
		const fetchStub: FetchLike = async () => {
			called = true;
			return { ok: true, json: async () => ({}) };
		};
		const r = await queryUsage("deepseek", deepseekManifest, { env: {} as NodeJS.ProcessEnv, fetch: fetchStub });
		assert.equal(r, undefined);
		assert.equal(called, false);
	});

	test("成功解析余额", async () => {
		const r = await queryUsage("deepseek", deepseekManifest, {
			env: { DEEPSEEK_API_KEY: "k" } as NodeJS.ProcessEnv,
			fetch: okFetch({ balance_infos: [{ currency: "CNY", total_balance: "42.18" }] }),
			now: () => 123,
		});
		assert.deepEqual(r, { providerId: "deepseek", at: 123, source: "api", unit: "CNY", remaining: 42.18 });
	});
});

describe("queryUsage: Tavily 用量", () => {
	test("账户套餐 → used/total/remaining", async () => {
		const r = await queryUsage("tavily", tavilyManifest, {
			env: { TAVILY_API_KEY: "t" } as NodeJS.ProcessEnv,
			fetch: okFetch({ account: { plan_usage: 124, plan_limit: 1000 } }),
			now: () => 1,
		});
		assert.deepEqual(r, { providerId: "tavily", at: 1, source: "api", unit: "credits", used: 124, total: 1000, remaining: 876 });
	});

	test("账户缺 limit → 退到按 key", async () => {
		const r = await queryUsage("tavily", tavilyManifest, {
			env: { TAVILY_API_KEY: "t" } as NodeJS.ProcessEnv,
			fetch: okFetch({ account: { plan_usage: 5, plan_limit: null }, key: { usage: 5, limit: 50 } }),
			now: () => 1,
		});
		assert.deepEqual(r, { providerId: "tavily", at: 1, source: "api", unit: "credits", used: 5, total: 50, remaining: 45 });
	});

	test("只有 used 无 limit → 只报 used", async () => {
		const r = await queryUsage("tavily", tavilyManifest, {
			env: { TAVILY_API_KEY: "t" } as NodeJS.ProcessEnv,
			fetch: okFetch({ key: { usage: 7, limit: null } }),
			now: () => 1,
		});
		assert.deepEqual(r, { providerId: "tavily", at: 1, source: "api", unit: "credits", used: 7 });
	});
});

describe("queryUsage: Keenable 本月请求（权威 /v1/usage）", () => {
	test("求和 keys.total → unit req, used", async () => {
		const r = await queryUsage("keenable", keenableManifest, {
			env: { KEENABLE_API_KEY: "k" } as NodeJS.ProcessEnv,
			fetch: okFetch({ keys: [{ total: 100 }, { total: 53 }] }),
			now: () => Date.UTC(2026, 11, 15),
		});
		assert.deepEqual(r, {
			providerId: "keenable",
			at: Date.UTC(2026, 11, 15),
			source: "api",
			unit: "req",
			total: 100000,
			used: 153,
			remaining: 99847,
		});
	});

	test("响应无 keys → undefined", async () => {
		const r = await queryUsage("keenable", keenableManifest, {
			env: { KEENABLE_API_KEY: "k" } as NodeJS.ProcessEnv,
			fetch: okFetch({ object: "billing" }),
		});
		assert.equal(r, undefined);
	});
});

describe("queryUsage: 通用失败处理", () => {
	test("非 2xx → undefined", async () => {
		const r = await queryUsage("tavily", tavilyManifest, {
			env: { TAVILY_API_KEY: "t" } as NodeJS.ProcessEnv,
			fetch: async () => ({ ok: false, json: async () => ({}) }),
		});
		assert.equal(r, undefined);
	});

	test("fetch 抛错 → undefined（不冒泡）", async () => {
		const r = await queryUsage("tavily", tavilyManifest, {
			env: { TAVILY_API_KEY: "t" } as NodeJS.ProcessEnv,
			fetch: async () => {
				throw new Error("boom");
			},
		});
		assert.equal(r, undefined);
	});
});
