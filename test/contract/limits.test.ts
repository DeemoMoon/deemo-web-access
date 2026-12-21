/**
 * 跨层"同一约束的两个消费者"必须一致。
 *
 * 以前 manifest 的 `cap` 与引擎的校验常量是两份可以各自漂移的真相：把
 * `capabilities/tavily.ts` 的 `cap: 20` 改成 25，看起来只是"上游放开了"，实际会让
 * 引擎抛 `param` 错误 —— 而同一个参数错误在 exa 被归为 hard（熔断 10 分钟）、
 * 在 tavily 被归为 soft。抓取的批量上限同理有三处声明（manifest / adapter / engine）。
 *
 * 这个文件把它们钉在一起：任一处单独改动都会红。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  KEENABLE_FETCH_MAX_BATCH_KEYED,
  KEENABLE_FETCH_MAX_BATCH_UNKEYED,
} from "../../src/adapters/keenable.fetch.ts";
import { EXA_FETCH_MAX_BATCH } from "../../src/adapters/exa.fetch.ts";
import { TAVILY_FETCH_MAX_BATCH } from "../../src/adapters/tavily.fetch.ts";
import { MANIFESTS } from "../../src/contract/capabilities/index.ts";
import { DEEPSEEK_LIMITS } from "../../src/engines/deepseek.ts";
import { EXA_LIMITS } from "../../src/engines/exa.ts";
import { KEENABLE_LIMITS } from "../../src/engines/keenable.ts";
import { TAVILY_LIMITS } from "../../src/engines/tavily.ts";

/** `Support` 只有部分 kind 带 `cap`：取值顺便断言"这个字段确实声明了上限"。 */
function capOf(field: unknown, label: string): number {
	assert.ok(field && typeof field === "object" && "cap" in field, `${label} 没有声明 cap`);
	return (field as { cap: number }).cap;
}

describe("manifest.cap ↔ 引擎校验常量", () => {
  test("tavily", () => {
    const fields = MANIFESTS.tavily.fields;
    assert.equal(capOf(fields.limit, "tavily.limit"), TAVILY_LIMITS.results);
    assert.equal(capOf(fields.include_domains, "tavily.include_domains"), TAVILY_LIMITS.includeDomains);
    assert.equal(capOf(fields.exclude_domains, "tavily.exclude_domains"), TAVILY_LIMITS.excludeDomains);
  });

  test("exa", () => {
    const fields = MANIFESTS.exa.fields;
    assert.equal(capOf(fields.limit, "exa.limit"), EXA_LIMITS.count);
    assert.equal(capOf(fields.include_domains, "exa.include_domains"), EXA_LIMITS.domains);
    assert.equal(capOf(fields.exclude_domains, "exa.exclude_domains"), EXA_LIMITS.domains);
  });

  test("keenable", () => {
    assert.equal(capOf(MANIFESTS.keenable.fields.limit, "keenable.limit"), KEENABLE_LIMITS.count);
  });

  test("deepseek: query 长度上限", () => {
    assert.equal(MANIFESTS.deepseek.limits.maxQueryChars, DEEPSEEK_LIMITS.queryChars);
  });
});

describe("manifest.fetch.maxBatch ↔ adapter / engine 上限", () => {
  test("tavily：manifest = adapter ≤ engine", () => {
    const maxBatch = MANIFESTS.tavily.fetch?.maxBatch;
    assert.equal(maxBatch, TAVILY_FETCH_MAX_BATCH);
    assert.ok((maxBatch as number) <= TAVILY_LIMITS.extractUrls, "超过引擎上限会让 normalizeExtractUrls 抛 hard");
  });

  test("exa：manifest = adapter ≤ engine", () => {
    const maxBatch = MANIFESTS.exa.fetch?.maxBatch;
    assert.equal(maxBatch, EXA_FETCH_MAX_BATCH);
    assert.ok((maxBatch as number) <= EXA_LIMITS.contentsUrls);
  });

  test("keenable：manifest 声明的是带 key 的上限", () => {
    assert.equal(MANIFESTS.keenable.fetch?.maxBatch, KEENABLE_FETCH_MAX_BATCH_KEYED);
    assert.ok(KEENABLE_FETCH_MAX_BATCH_UNKEYED <= KEENABLE_FETCH_MAX_BATCH_KEYED);
  });

  test("deepseek 只有 1 条/次（adapter 逐个调用）", () => {
    assert.equal(MANIFESTS.deepseek.fetch?.maxBatch, 1);
  });
});
