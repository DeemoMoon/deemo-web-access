import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { dedupByTitle, fuseHits, tokenSetRatio, urlIdentityKey } from "../../src/contract/fusion.ts";
import type { Hit } from "../../src/contract/types.ts";

const hit = (title: string, url: string, engine = "k"): Hit => ({ title, url, engines: [engine] });

describe("urlIdentityKey", () => {
	test("忽略 scheme / www / 端口 / fragment / 尾斜杠，但保留 query", () => {
		assert.equal(urlIdentityKey("http://www.a.example/p/?q=1#x"), urlIdentityKey("https://a.example:8443/p?q=1"));
		assert.notEqual(urlIdentityKey("https://a.example/p?q=1"), urlIdentityKey("https://a.example/p?q=2"));
	});
});

describe("tokenSetRatio", () => {
	test("rapidfuzz 语义：子集视为 100", () => {
		assert.equal(tokenSetRatio("getting started guide", "getting started guide"), 100);
		assert.equal(tokenSetRatio("getting started guide", "getting started"), 100);
	});
	test("不同主题低于阈值 92", () => {
		assert.ok(tokenSetRatio("python documentation", "rust documentation") < 92);
		assert.ok(tokenSetRatio("Getting Started | Tokio", "Getting Started | Axum") < 92);
		assert.ok(tokenSetRatio("Releases · tokio-rs/tokio", "Issues · tokio-rs/tokio") < 92);
	});
});

describe("dedupByTitle", () => {
	test("同 host 近似标题合并", () => {
		assert.equal(dedupByTitle([hit("Getting Started Guide", "https://d.example/a"), hit("getting started guide", "https://d.example/b")]).length, 1);
	});
	test("数字串守卫：3.13 与 3.12 不合并", () => {
		assert.equal(dedupByTitle([hit("Python 3.13 docs", "https://d.example/13"), hit("Python 3.12 docs", "https://d.example/12")]).length, 2);
	});
	test("数字相同则合并", () => {
		assert.equal(dedupByTitle([hit("Release v1.0 notes", "https://x.example/a"), hit("Release v1.0 notes", "https://x.example/b")]).length, 1);
	});
	test("不同 host 不合并（转载）", () => {
		assert.equal(dedupByTitle([hit("Some News", "https://a.example/x"), hit("Some News", "https://b.example/y")]).length, 2);
	});
	test("空标题保留", () => {
		assert.equal(dedupByTitle([hit("", "https://x.example/a"), hit("", "https://x.example/b")]).length, 2);
	});
});

describe("fuseHits", () => {
	test("同一 URL 由两家命中时合并引擎归因", () => {
		const fused = fuseHits(
			[
				{ engine: "keenable", hits: [hit("A", "https://a.example/x", "keenable")] },
				{ engine: "tavily", hits: [hit("A", "https://www.a.example/x/", "tavily")] },
			],
			{ limit: 5 },
		);
		assert.equal(fused.length, 1);
		assert.deepEqual(fused[0]?.engines.sort(), ["keenable", "tavily"]);
	});

	test("RRF：两家都排第 1 的比只有一家排第 1 的更靠前", () => {
		const fused = fuseHits(
			[
				{ engine: "a", hits: [hit("both", "https://x.example/both", "a"), hit("only-a", "https://x.example/a", "a")] },
				{ engine: "b", hits: [hit("both", "https://x.example/both", "b"), hit("only-b", "https://x.example/b", "b")] },
			],
			{ limit: 5 },
		);
		assert.equal(fused[0]?.title, "both");
	});

	test("去重发生在切 limit 之前（否则条数会被挤少）", () => {
		const fused = fuseHits(
			[{ engine: "k", hits: [hit("Guide", "https://d.example/1"), hit("Guide (mobile)", "https://d.example/2"), hit("Other", "https://d.example/3")] }],
			{ limit: 3 },
		);
		assert.equal(fused.length, 2);
	});

	test("日期与可信度一起搬迁，structured 可覆盖 estimated", () => {
		const mk = (engine: string, date: string, source: "structured" | "estimated"): Hit => ({
			url: "https://a.example/x",
			title: "A",
			publishedAt: date,
			publishedAtSource: source,
			engines: [engine],
		});
		let fused = fuseHits([{ engine: "t", hits: [mk("t", "2026-01-01T00:00:00Z", "estimated")] }, { engine: "k", hits: [mk("k", "2026-02-02T00:00:00Z", "structured")] }], { limit: 5 });
		assert.equal(fused[0]?.publishedAtSource, "structured");
		assert.ok(fused[0]?.publishedAt?.startsWith("2026-02-02"));

		fused = fuseHits([{ engine: "k", hits: [mk("k", "2026-02-02T00:00:00Z", "structured")] }, { engine: "t", hits: [mk("t", "2026-01-01T00:00:00Z", "estimated")] }], { limit: 5 });
		assert.equal(fused[0]?.publishedAtSource, "structured", "estimated 不覆盖 structured");

		fused = fuseHits([{ engine: "t", hits: [mk("t", "2026-01-01T00:00:00Z", "estimated")] }, { engine: "t2", hits: [mk("t2", "2026-03-03T00:00:00Z", "estimated")] }], { limit: 5 });
		assert.equal(fused[0]?.publishedAtSource, "estimated", "同可信度时保留先入者");
	});
});

describe("dedupByTitle 规模与稳定性", () => {
	test("按 host 分桶不改变语义：不同 host 的近似标题不合并，同 host 的合并", () => {
		const items = [
			hit("Getting Started Guide", "https://a.example/1"),
			hit("Getting Started Guide", "https://b.example/1"),
			hit("getting started guide", "https://a.example/2"),
		];
		assert.deepEqual(
			dedupByTitle(items).map((item) => item.url),
			["https://a.example/1", "https://b.example/1"],
		);
	});

	test("200 条跨 4 个 host、标题都近似：结果只由同 host 比较决定", () => {
		const hosts = ["a.example", "b.example", "c.example", "d.example"];
		const items = Array.from({ length: 200 }, (_, i) => {
			const host = hosts[i % hosts.length] as string;
			// 同一 host 内标题完全相同 → 每个 host 只留第一条
			return hit("Shared Title", `https://${host}/${i}`);
		});
		const kept = dedupByTitle(items);
		assert.equal(kept.length, 4, kept.map((item) => item.url).join(","));
		assert.deepEqual(
			kept.map((item) => new URL(item.url).host),
			hosts,
		);
	});
});

test("dedupByTitle：跨窗口的完全同名仍去重 + 大量同 host 不退化", () => {
	const items = Array.from({ length: 300 }, (_, i) => hit(`Page ${i} alpha beta`, `https://same.example/${i}`));
	// 与第 0 条完全同名、且在模糊扫描 64 条窗口之外
	items.push(hit("Page 0 alpha beta", "https://same.example/dup"));
	const kept = dedupByTitle(items);
	const exact = kept.filter((it) => it.title.toLowerCase() === "page 0 alpha beta");
	assert.equal(exact.length, 1, "完全同名必须去重（靠精确集合，不受扫描窗口限制）");
	assert.equal(kept.length, 300, "300 个不同标题各留一条，重复被去掉");
});
