import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { clampMaxChars, DEFAULT_MAX_CHARS, normalizeUrl, toFetchRequest } from "../../src/contract/fetch.ts";

describe("toFetchRequest", () => {
	test("url 与 urls 折叠成同一列表（单 URL 不用另写参数）", () => {
		const single = toFetchRequest({ url: "https://a.example/1" });
		const list = toFetchRequest({ urls: ["https://a.example/1"] });
		assert.ok(single.ok && list.ok);
		assert.deepEqual(single.request.urls, list.request.urls);
	});

	test("去 fragment、去重、保序", () => {
		const result = toFetchRequest({
			urls: ["https://a.example/1#x", "https://a.example/1", "https://b.example/2"],
		});
		assert.ok(result.ok);
		assert.deepEqual(result.request.urls, ["https://a.example/1", "https://b.example/2"]);
	});

	test("保留 query（它是页面的一部分）", () => {
		assert.equal(normalizeUrl("https://a.example/p?q=1#frag"), "https://a.example/p?q=1");
	});

	test("非 http(s) 一律拒绝，并给出可执行的 fix", () => {
		for (const bad of ["mailto:a@b.c", "javascript:alert(1)", "file:///etc/passwd", "not a url"]) {
			assert.equal(normalizeUrl(bad), null, bad);
		}
		const result = toFetchRequest({ urls: ["ftp://a.example/x"] });
		assert.equal(result.ok, false);
		assert.ok(!result.ok && result.fix.includes("http"));
	});

	test("空输入与超过 10 个都给出 fix", () => {
		const empty = toFetchRequest({});
		assert.ok(!empty.ok && empty.fix.includes("url"));

		const tooMany = toFetchRequest({ urls: Array.from({ length: 11 }, (_, i) => `https://a.example/${i}`) });
		assert.ok(!tooMany.ok && tooMany.fix.includes("at most 10"));
	});

	test("max_chars 收敛到 [1000, 200000]，默认 20000", () => {
		assert.equal(clampMaxChars(undefined), DEFAULT_MAX_CHARS);
		assert.equal(clampMaxChars(10), 1_000);
		assert.equal(clampMaxChars(1_000_000), 200_000);
		assert.equal(clampMaxChars(5_000), 5_000);
	});
});
