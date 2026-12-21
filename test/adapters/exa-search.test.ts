/**
 * Exa 搜索适配器：引擎层解析的 `notices` 必须随结果给模型。
 *
 * 引擎注释明确写着 "notices：执行说明，应随结果一起给模型"；
 * 适配器之前固定返回 `warnings: []`，等于把 RESTRICTIONS_RELAXED 静默丢掉。
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { searchWithExa } from "../../src/adapters/exa.search.ts";
import type { AdapterResult } from "../../src/adapters/types.ts";
import { installFetchStub, withEnv } from "../helpers.ts";

const EXA = "api.exa.ai";
let stub: ReturnType<typeof installFetchStub>;

beforeEach(() => {
	stub = installFetchStub();
});
afterEach(() => stub.restore());

async function withExaKey(fn: () => Promise<AdapterResult>): Promise<AdapterResult> {
	let result!: AdapterResult;
	await withEnv({ EXA_API_KEY: "exa-key" }, async () => {
		result = await fn();
	});
	return result;
}

describe("searchWithExa：notices", () => {
	test("RESTRICTIONS_RELAXED 进入模型可见的 warnings", async () => {
		stub.set(EXA, {
			body: {
				results: [{ url: "https://a.example/1", title: "A" }],
				notices: [{ code: "RESTRICTIONS_RELAXED", message: "includeDomains was relaxed" }],
			},
		});
		const result = await withExaKey(() => searchWithExa({ query: "x", count: 3 }));
		assert.deepEqual(result.warnings, ["RESTRICTIONS_RELAXED: includeDomains was relaxed"]);
	});

	test("Exa 的 warnings 字段不进入 AdapterResult.warnings（后者是模型可见通道）", async () => {
		stub.set(EXA, {
			body: {
				results: [{ url: "https://a.example/1", title: "A" }],
				warnings: [{ code: "IGNORED_FIELD", message: "developer only" }],
			},
		});
		const result = await withExaKey(() => searchWithExa({ query: "x", count: 3 }));
		assert.equal(result.warnings.some((warning) => warning.includes("developer only")), false);
	});

	test("costDollars.total → AdapterResult.costUsd（供本地成本账本）", async () => {
		stub.set(EXA, {
			body: { results: [{ url: "https://a.example/1", title: "A" }], costDollars: { total: 0.0123 } },
		});
		const result = await withExaKey(() => searchWithExa({ query: "x", count: 3 }));
		assert.equal(result.costUsd, 0.0123);
	});
});
