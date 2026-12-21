/**
 * manifest 的 `native` 字段名 ↔ 适配器期望键的**可执行约束**（审计 #26）。
 *
 * 背景：`compile` 产出 `Record<string, unknown>`，适配器按字面量读键，中间只有人工对码。
 * 把 manifest 里的 `startDate` 写成 `start_date` 不会报错，只会让日期过滤变成 `undefined`
 * —— 静默失效。这个测试把改名变成红灯。
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { FETCH_NATIVE_KEYS, SEARCH_NATIVE_KEYS } from "../../src/adapters/index.ts";

import { MANIFESTS, PROVIDER_IDS } from "../../src/contract/capabilities/index.ts";
import { compile } from "../../src/contract/compile.ts";
import { toCanonical } from "../../src/contract/canonical.ts";

const FAKE_NATIVE_KEYS = ["signal"];

describe("搜索：compile 产出的键必须被适配器认识", () => {
	test("最大请求产出的每个 native 键都在适配器的期望集合里", () => {
		const canonical = toCanonical({
			query: "rust async",
			limit: 50,
			include_domains: ["a.example.com"],
			exclude_domains: ["b.example.com"],
			published_after: "2025-01-01",
			published_before: "2026-01-01",
		});

		for (const id of PROVIDER_IDS) {
			const result = compile(MANIFESTS[id], canonical);
			assert.ok(result.ok, `${id} 应能编译`);
			const produced = Object.keys(result.request.native).filter((k) => !FAKE_NATIVE_KEYS.includes(k));
			const known = SEARCH_NATIVE_KEYS[id];
			for (const key of produced) {
				assert.ok(
					known.includes(key),
					`${id} 产出了适配器不认识的键 "${key}"（适配器只读 ${known.join(", ")}）—— manifest 的 native 名改错了？`,
				);
			}
		}
	});

	test("适配器声明的键都能被某个 manifest 用到（防止留下僵尸声明）", () => {
		for (const id of PROVIDER_IDS) {
			const manifest = MANIFESTS[id];
			const declared = new Set<string>([
				// 字段映射
				...Object.values(manifest.fields).flatMap((f) => ("native" in f ? [f.native] : [])),
				// 日期窗口的伴生布尔字段（Tavily 的 include/filter 就走这里）
				...(manifest.dateWindow ? [manifest.dateWindow.start, manifest.dateWindow.end] : []),
				...(manifest.dateWindow?.requiresFlag ? [manifest.dateWindow.requiresFlag] : []),
				...(manifest.dateWindow?.strictFlag ? [manifest.dateWindow.strictFlag] : []),
			]);
			for (const key of SEARCH_NATIVE_KEYS[id]) {
				assert.ok(declared.has(key), `${id} 的适配器声明了 "${key}"，但 manifest 里没有字段映射到它`);
			}
		}
	});
});

describe("抓取：适配器只吃 maxChars", () => {
	test("FETCH_NATIVE_KEYS 与实际传入的参数一致", () => {
		for (const id of PROVIDER_IDS) {
			const expected = FETCH_NATIVE_KEYS[id];
			assert.ok(expected.every((key: string) => key === "maxChars"), `${id} 声明了未传入的键：${expected.join(",")}`);
		}
	});

	test("没有 fetch 能力的引擎必须是空集合", () => {
		for (const id of PROVIDER_IDS) {
			if (MANIFESTS[id].fetch) continue;
			assert.deepEqual(FETCH_NATIVE_KEYS[id], [], `${id} 没有 fetch 能力，不该声明键`);
		}
	});
});
