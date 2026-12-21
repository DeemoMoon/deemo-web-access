import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { parseStringifiedArrays } from "../../src/tools/argument-coercion.ts";

describe("parseStringifiedArrays", () => {
	test("把 JSON 字符串还原成数组（部分模型会这样发数组参数）", () => {
		assert.deepEqual(parseStringifiedArrays({ include_domains: '["a.com","b.com"]' }, ["include_domains"]), {
			include_domains: ["a.com", "b.com"],
		});
	});

	test("不以 [ 开头的字符串原样交给 Pi 的单值包装", () => {
		const args = { include_domains: "a.com" };
		assert.equal(parseStringifiedArrays(args, ["include_domains"]), args);
	});

	test("已经是数组时不动", () => {
		const args = { include_domains: ["a.com"] };
		assert.equal(parseStringifiedArrays(args, ["include_domains"]), args);
	});

	test("以 [ 开头但 JSON 非法 → 抛可执行错误（而不是静默丢弃约束）", () => {
		assert.throws(
			() => parseStringifiedArrays({ include_domains: "[oops" }, ["include_domains"]),
			/must be an array of strings; the given value is not valid JSON/,
		);
	});

	test("JSON 合法但不是字符串数组 → 抛错", () => {
		assert.throws(
			() => parseStringifiedArrays({ exclude_domains: '[{"a":1}]' }, ["exclude_domains"]),
			/must be an array of strings/,
		);
	});
});
