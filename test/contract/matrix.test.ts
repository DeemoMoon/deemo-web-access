/**
 * 矩阵测试：**每个 canonical 字段 × 每个引擎都必须有显式声明**。
 *
 * 这是 manifest 抽象的地基 —— 新增字段或新增引擎时，忘记声明会在这里立刻失败，
 * 而不是等到某个引擎的某个参数静默失效。
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { MANIFESTS, PROVIDER_IDS } from "../../src/contract/capabilities/index.ts";
import type { CanonicalField } from "../../src/contract/capabilities/types.ts";
import { compile } from "../../src/contract/compile.ts";
import { toCanonical } from "../../src/contract/canonical.ts";

const CANONICAL_FIELDS: CanonicalField[] = [
	"query",
	"limit",
	"include_domains",
	"exclude_domains",
	"published_after",
	"published_before",
];

describe("能力矩阵", () => {
	test("每个引擎都声明了全部 canonical 字段", () => {
		for (const id of PROVIDER_IDS) {
			for (const field of CANONICAL_FIELDS) {
				const support = MANIFESTS[id].fields[field];
				assert.ok(support, `${id} 缺少字段 ${field} 的声明`);
				assert.ok(
					["native", "native-or-postfilter", "translate", "query-syntax", "postfilter"].includes(support.kind),
					`${id}.${field} 的 kind 非法：${support.kind}`,
				);
			}
		}
	});

	test("每个引擎的 fetch 能力自洽（有 fetch 段则 maxBatch ≥ 1）", () => {
		for (const id of PROVIDER_IDS) {
			const fetch = MANIFESTS[id].fetch;
			if (!fetch) continue;
			assert.ok(fetch.maxBatch >= 1, `${id}.fetch.maxBatch 必须 ≥ 1`);
		}
	});

	test("最大请求可以编译：每家都能产出 native，且 query 上限被正确处理", () => {
		const canonical = toCanonical({
			query: "rust async",
			limit: 50,
			include_domains: ["a.example.com", "b.example.com"],
			exclude_domains: ["spam.example.com"],
			published_after: "2025-01-01",
			published_before: "2026-01-01",
		});

		for (const id of PROVIDER_IDS) {
			const result = compile(MANIFESTS[id], canonical);
			assert.ok(result.ok, `${id} 应能编译最大请求：${JSON.stringify(!result.ok && result.issues)}`);
			assert.equal(typeof result.request.native.query, "string");
			const limitSupport = MANIFESTS[id].fields.limit;
			assert.equal(limitSupport.kind, "native", `${id} 的 limit 必须是 native 映射`);
			const nativeName = (limitSupport as { native: string }).native;
			const count = result.request.native[nativeName];
			assert.equal(typeof count, "number", `${id} 应产出条数参数`);
			assert.ok((count as number) >= 1 && (count as number) <= canonical.limit, `${id} 条数应收敛`);
		}
	});
});
