import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { parseQueryOperators, stripOperators } from "../../src/contract/parseQueryOperators.ts";
import { toCanonical } from "../../src/contract/canonical.ts";

const now = new Date("2026-11-26T00:00:00Z");

describe("parseQueryOperators: 文法", () => {
	test("site: / -site: 被剥离成域名", () => {
		const { query, operators } = parseQueryOperators("rust async site:tokio.rs -site:spam.com", now);
		assert.equal(query, "rust async");
		assert.deepEqual(operators.siteInclude.map((d) => d.host), ["tokio.rs"]);
		assert.deepEqual(operators.siteExclude.map((d) => d.host), ["spam.com"]);
	});

	test("保留路径（site:github.com/microsoft）", () => {
		const { operators } = parseQueryOperators("x site:github.com/microsoft", now);
		assert.equal(operators.siteInclude[0]?.path, "/microsoft");
	});

	test("after: / before: 支持 YYYY / YYYY-MM / YYYY-MM-DD / 相对简写", () => {
		assert.equal(parseQueryOperators("x after:2025", now).operators.after, "2025");
		assert.equal(parseQueryOperators("x after:2025-03", now).operators.after, "2025-03");
		assert.equal(parseQueryOperators("x before:2026-01-31", now).operators.before, "2026-01-31");
		assert.equal(parseQueryOperators("x after:7d", now).operators.after, "7d");
	});

	test("无法解析的操作符：保留在 query 里并记冲突（不静默吞掉）", () => {
		const { query, operators } = parseQueryOperators("x after:2025-02-31", now);
		assert.equal(query, "x after:2025-02-31", "留在 query 里，行为与解析前一致");
		assert.equal(operators.after, undefined);
		assert.ok(operators.conflicts.some((c) => c.kind === "unparsed"));
	});

	test("lang: 列表解析与去重", () => {
		assert.deepEqual(parseQueryOperators("x lang:zh,en", now).operators.lang, ["zh", "en"]);
		assert.deepEqual(parseQueryOperators("x lang:ZH lang:zh", now).operators.lang, ["zh"]);
	});

	test("引号内不解析；精确短语与 -词 留在 query", () => {
		const { query, operators } = parseQueryOperators('"site:fake.com" rust -wip', now);
		assert.equal(query, '"site:fake.com" rust -wip');
		assert.equal(operators.siteInclude.length, 0);
	});

	test("大小写不敏感且幂等", () => {
		const first = parseQueryOperators("Rust SITE:Tokio.rs AFTER:2025", now);
		assert.equal(first.query, "Rust");
		assert.equal(first.operators.siteInclude[0]?.host, "tokio.rs");
		const second = parseQueryOperators(first.query, now);
		assert.equal(second.query, first.query);
		assert.equal(second.operators.siteInclude.length, 0);
	});

	test("stripOperators：只剩操作符时返回空串", () => {
		assert.equal(stripOperators("site:a.com", now), "");
		assert.equal(stripOperators("site:a.com rust", now), "rust");
	});
});

describe("toCanonical: 字段与操作符合并", () => {
	test("域名取并集", () => {
		const canonical = toCanonical(
			{ query: "rust site:from-op.com", limit: 5, include_domains: ["from-field.com"] },
			now,
		);
		assert.deepEqual(canonical.includeDomains.map((d) => d.host).sort(), ["from-field.com", "from-op.com"]);
		assert.equal(canonical.query, "rust");
	});

	test("时间窗：字段与操作符都给出时取更严格的一侧，并记冲突", () => {
		const canonical = toCanonical({ query: "x after:2025-01-01", limit: 5, published_after: "2025-06-01" }, now);
		assert.equal(canonical.publishedAfter, "2025-06-01", "更晚的一侧更严格");
		assert.ok(canonical.conflicts.some((c) => c.includes("kept the tighter one")));
	});

	test("before 取更早的一侧", () => {
		const canonical = toCanonical({ query: "x before:2026-01-01", limit: 5, published_before: "2026-06-01" }, now);
		assert.equal(canonical.publishedBefore, "2026-01-01");
	});

	test("lang 进入 canonical", () => {
		assert.deepEqual(toCanonical({ query: "x lang:zh", limit: 5 }, now).lang, ["zh"]);
	});
});
