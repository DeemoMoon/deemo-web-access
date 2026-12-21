import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import { assertSurfaceBudget, resetSurfaceBudget, SURFACE_BUDGET_CHARS, surfaceBudgetUsed } from "../../src/tools/surface-budget.ts";
import { registerWebFetch } from "../../src/tools/web-fetch.ts";
import { registerWebSearch } from "../../src/tools/web-search.ts";

beforeEach(() => resetSurfaceBudget());

describe("注册面预算", () => {
	test("同名单工具重复注册是幂等的（/reload 不会凭空超预算）", () => {
		assertSurfaceBudget("a", "d".repeat(2_000), {});
		const first = surfaceBudgetUsed();
		assertSurfaceBudget("a", "d".repeat(2_000), {});
		assert.equal(surfaceBudgetUsed(), first);
	});

	test("合计超预算时抛错，且错误信息指出是谁撑爆的", () => {
		assertSurfaceBudget("a", "d".repeat(2_000), {});
		assert.throws(
			() => assertSurfaceBudget("b", "d".repeat(2_000), {}),
			(error: Error) => error.message.includes("over the") && error.message.includes("last added: b"),
		);
		assert.ok(SURFACE_BUDGET_CHARS >= 3_000 && SURFACE_BUDGET_CHARS <= 4_000);
	});
});

describe("真实注册面（数字的唯一来源）", () => {
	test("系统提示只列两条工具摘要，不追加全局规则", () => {
		const entries: unknown[] = [];
		const pi = {
			registerTool({ name, promptSnippet, promptGuidelines }: { name: string; promptSnippet?: string; promptGuidelines?: string[] }) {
				entries.push([name, promptSnippet, promptGuidelines]);
			},
		} as never;
		registerWebSearch(pi);
		registerWebFetch(pi);
		assert.deepEqual(entries, [
			["web_search", "Search the web", []],
			["web_fetch", "Read web pages by URL", []],
		]);
	});

	test("web_search 1 289 + web_fetch 676，合计 1 965", () => {
		// 这个用例是 docs/design/{01,02} 与 surface-budget.ts 注释里数字的唯一来源。
		// 改 DESCRIPTION / schema 后它会红 —— 先看新值，再同步那三处文案。
		const pi = { registerTool: () => undefined, on: () => undefined, registerCommand: () => undefined } as never;
		resetSurfaceBudget();
		registerWebSearch(pi);
		const search = surfaceBudgetUsed();
		registerWebFetch(pi);
		const total = surfaceBudgetUsed();
		assert.equal(search, 1_289, `web_search 现在是 ${search}`);
		assert.equal(total - search, 676, `web_fetch 现在是 ${total - search}`);
		assert.equal(total, 1_965);
		assert.ok(total <= SURFACE_BUDGET_CHARS);
	});
});
