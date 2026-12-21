import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { canonicalizeUrl, normalizeHits, stripControlChars, toIsoTimestamp } from "../../src/contract/normalize.ts";

describe("normalizeHits", () => {
	test("丢弃非 http(s) 与非法 URL，保留其余", () => {
		const hits = normalizeHits("keenable", [
			{ url: "https://a.example/x", title: "A" },
			{ url: "ftp://a.example/y", title: "ftp" },
			{ url: "not a url", title: "bad" },
			{ url: "https://a.example/z" },
		]);
		assert.equal(hits.length, 2);
		assert.deepEqual(hits[1]?.title, "https://a.example/z", "空标题回退为 URL");
	});

	test("URL 去 fragment、去跟踪参数，保留真实 query", () => {
		assert.equal(canonicalizeUrl("https://A.example/p?utm_source=x&id=1#frag"), "https://a.example/p?id=1");
		assert.equal(canonicalizeUrl("https://a.example/p?utm_source=x"), "https://a.example/p");
	});

	test("日期统一 ISO，解析失败不输出但保留原值到 debug", () => {
		const [ok] = normalizeHits("k", [{ url: "https://a/1", publishedAt: "2026-11-26T01:02:03Z" }]);
		assert.equal(ok?.publishedAt, "2026-11-26T01:02:03.000Z");
		const [bad] = normalizeHits("k", [{ url: "https://a/2", publishedAt: "前天" }]);
		assert.equal(bad?.publishedAt, undefined);
		assert.equal(bad?.debug?.publishedRaw, "前天");
		assert.equal(toIsoTimestamp("bad"), undefined);
	});

	test("#11 非法日历日期不能被静默滚动（与 resolveDateBound 同一校验）", () => {
		assert.equal(toIsoTimestamp("2025-02-31"), undefined);
		assert.equal(toIsoTimestamp("2025-02-30"), undefined);
		assert.equal(toIsoTimestamp("2025-13-01"), undefined);
		assert.equal(toIsoTimestamp("2024-02-29"), "2024-02-29T00:00:00.000Z", "闰日接受");
		assert.equal(toIsoTimestamp("2025-02-29"), undefined, "非闰年拒绝");
		// 审计 W2：带时区/偏移的形态也必须校验，不能漏给 Date.parse
		assert.equal(toIsoTimestamp("2025-02-31T10:00:00Z"), undefined);
		assert.equal(toIsoTimestamp("2025-02-30T00:00:00.000Z"), undefined);
		assert.equal(toIsoTimestamp("2025-02-31T10:00:00+08:00"), undefined);
		assert.equal(toIsoTimestamp("2025-02-31 10:00:00"), undefined);
		const [bad] = normalizeHits("k", [{ url: "https://a/3", publishedAt: "2025-02-31" }]);
		assert.equal(bad?.publishedAt, undefined);
		assert.equal(bad?.debug?.publishedRaw, "2025-02-31");
	});

	test("日期来源随日期一起流转", () => {
		const [hit] = normalizeHits("tavily", [{ url: "https://a/1", publishedAt: "2026-11-26", publishedAtSource: "estimated" }]);
		assert.equal(hit?.publishedAtSource, "estimated");
	});

	test("#10 换行两侧的单词不能被拼在一起（title 也要折叠）", () => {
		const [hit] = normalizeHits("k", [
			{ url: "https://a/1", title: "hello\nworld", snippet: "foo\nbar" },
		]);
		assert.equal(hit?.title, "hello world");
		assert.equal(hit?.snippet, "foo bar");
		const [tab] = normalizeHits("k", [{ url: "https://a/2", title: "a\tb" }]);
		assert.equal(tab?.title, "a b");
	});

	test("snippet 折叠空白并截断", () => {
		const [hit] = normalizeHits("k", [{ url: "https://a/1", snippet: "a\n\n b   c" }], { maxSnippet: 20 });
		assert.equal(hit?.snippet, "a b c");
		const [long] = normalizeHits("k", [{ url: "https://a/2", snippet: "x".repeat(500) }]);
		assert.equal(long?.snippet?.length, 300);
		assert.ok(long?.snippet?.endsWith("…"));
	});

	test("归一化字段幂等", () => {
		const pick = (h: { url: string; title: string; snippet?: string; publishedAt?: string }) => ({
			url: h.url,
			title: h.title,
			snippet: h.snippet,
			publishedAt: h.publishedAt,
		});
		const first = normalizeHits("k", [{ url: "https://a.example/x?utm_source=y#z", title: "t", snippet: "a\n b", publishedAt: "2026-11-26 01:02:03" }]);
		const second = normalizeHits(
			"k",
			first.map((h) => ({ url: h.url, title: h.title, snippet: h.snippet, publishedAt: h.publishedAt })),
		);
		assert.deepEqual(first.map(pick), second.map(pick));
	});
});

describe("stripControlChars：网页可控字段不能把终端控制序列带进来", () => {
	// title/snippet 完全由站点控制，而 TUI 会把它们直接写进终端：
	// OSC 52 能改写剪贴板，CSI 能清屏。归一化层是唯一收口点。
	test("title / snippet 里的 ESC 与 BEL 被剥掉", () => {
		const [hit] = normalizeHits("k", [
			{
				url: "https://a/1",
				title: "\u001b]52;c;Zm9v\u0007Tit\u001b[2Jle",
				snippet: "sn\u001bip\u0007pet",
			},
		]);
		assert.equal(hit?.title, "]52;c;Zm9vTit[2Jle", "只删控制字符，正文保留");
		assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(hit?.title ?? ""), false, "不能残留任何控制字符");
		assert.equal(hit?.snippet, "snippet", "snippet 同样清理后再折叠");
	});

	test("stripControlChars 本身：C0/C1 全删，正文不动", () => {
		assert.equal(stripControlChars("a\u0000b\u001bc\u007fd\u0085e"), "abcde");
		assert.equal(stripControlChars("正常 text — ok"), "正常 text — ok");
	});

	test("幂等：重复归一化不会改变已清理的值", () => {
		const once = normalizeHits("k", [{ url: "https://a/1", title: "A\u001b[1mB" }]);
		const twice = normalizeHits("k", once);
		assert.equal(once[0]?.title, "A[1mB");
		assert.equal(twice[0]?.title, once[0]?.title);
	});
});
