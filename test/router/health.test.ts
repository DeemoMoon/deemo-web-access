import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { EngineHealth, formatRemaining } from "../../src/router/health.ts";
import { recordLaneHealth } from "../../src/router/search.ts";
import type { Lane } from "../../src/router/types.ts";

const lane = (kind: Lane["outcome"], id = "keenable"): Lane =>
	({ id, outcome: kind, notes: [] }) as Lane;

describe("EngineHealth", () => {
	test("硬错误一次上闸，冷却 10 分钟", () => {
		const health = new EngineHealth(() => 0);
		health.recordFailure("k", "hard", "bad key");
		assert.equal(health.gateFor("k")?.remainingMs, 600_000);
	});

	test("限流按 Retry-After，未给则 60s", () => {
		const a = new EngineHealth(() => 0);
		a.recordFailure("k", "rate-limit", "429", 30_000);
		assert.equal(a.gateFor("k")?.remainingMs, 30_000);
		const b = new EngineHealth(() => 0);
		b.recordFailure("k", "rate-limit", "429");
		assert.equal(b.gateFor("k")?.remainingMs, 60_000);
	});

	test("软错误累计 2 次才上闸，一次成功即清零", () => {
		const health = new EngineHealth(() => 0);
		health.recordFailure("k", "soft", "timeout");
		assert.equal(health.gateFor("k"), undefined, "1 次不上闸");
		health.recordFailure("k", "soft", "timeout");
		assert.equal(health.gateFor("k")?.remainingMs, 60_000, "第 2 次上闸");
		health.recordSuccess("k");
		assert.equal(health.gateFor("k"), undefined);
	});

	test("冷却结束后闸门自动失效，且反复上闸时冷却翻倍（有上限）", () => {
		let now = 0;
		const health = new EngineHealth(() => now);

		// 软错误基准 60s → 第二次 120s（能看清翻倍）
		health.recordFailure("k", "soft", "x");
		health.recordFailure("k", "soft", "x");
		assert.equal(health.gateFor("k")?.remainingMs, 60_000);
		now = 60_001;
		assert.equal(health.gateFor("k"), undefined, "冷却结束自动失效");
		health.recordFailure("k", "soft", "x");
		health.recordFailure("k", "soft", "x");
		assert.equal(health.gateFor("k")?.remainingMs, 120_000, "第二次翻倍");

		// 硬错误基准 600s，翻倍后会被 15 分钟上限截住
		const hard = new EngineHealth(() => 0);
		hard.recordFailure("h", "hard", "x");
		assert.equal(hard.gateFor("h")?.remainingMs, 600_000);
	});
});

describe("recordLaneHealth", () => {
	test("超时计入软错误（否则慢引擎永不被闸门挡下）", () => {
		const health = new EngineHealth(() => 0);
		recordLaneHealth(lane({ kind: "timed-out" }), health);
		assert.equal(health.gateFor("keenable"), undefined, "1 次不上闸");
		recordLaneHealth(lane({ kind: "timed-out" }), health);
		assert.equal(health.gateFor("keenable")?.reason, "timed out");
	});

	test("empty / benched 不记账", () => {
		const health = new EngineHealth(() => 0);
		recordLaneHealth(lane({ kind: "empty" }), health);
		recordLaneHealth(lane({ kind: "benched", reason: "x" }), health);
		assert.equal(health.gateFor("keenable"), undefined);
	});

	test("成功清零", () => {
		const health = new EngineHealth(() => 0);
		recordLaneHealth(lane({ kind: "failed", reason: "x", failureKind: "hard" }), health);
		recordLaneHealth(lane({ kind: "answered", hits: [] }), health);
		assert.equal(health.gateFor("keenable"), undefined);
	});
});

describe("formatRemaining", () => {
	test("分钟与秒的人话", () => {
		assert.equal(formatRemaining(0), "now");
		assert.equal(formatRemaining(30_000), "30s");
		assert.equal(formatRemaining(600_000), "10m");
	});
});

describe("#19 退避上限真的生效", () => {
	test("反复上闸时冷却翻倍，但被 15 分钟上限截住", () => {
		let now = 0;
		const health = new EngineHealth(() => now);
		const waits: number[] = [];
		for (let i = 0; i < 6; i++) {
			health.recordFailure("k", "hard", "x");
			waits.push(health.gateFor("k")?.remainingMs ?? 0);
			now += 901_000; // 冷却结束
			health.gateFor("k");
		}
		assert.deepEqual(waits, [600_000, 900_000, 900_000, 900_000, 900_000, 900_000], `实际：${waits.join(",")}`);
	});
});

describe("internal 失败：本进程缺陷不是上游故障", () => {
	test("recordFailure(internal) 不上闸、不累计软错误", () => {
		const health = new EngineHealth(() => 0);
		for (let i = 0; i < 5; i++) health.recordFailure("k", "internal", "TypeError: boom");
		assert.equal(health.gateFor("k"), undefined, "代码缺陷绝不能熔断引擎");
	});

	test("recordLaneHealth 跳过 internal 的 lane", () => {
		const health = new EngineHealth(() => 0);
		for (let i = 0; i < 3; i++) {
			recordLaneHealth(lane({ kind: "failed", reason: "unexpected failure: boom", failureKind: "internal" }), health);
		}
		assert.equal(health.gateFor("keenable"), undefined);
	});
});

test("resetProvider：清除闸门与软失败计数（换 key 场景），不影响其它引擎", () => {
	let now = 0;
	const health = new EngineHealth(() => now);
	health.recordFailure("k", "rate-limit", "429");
	health.recordFailure("other", "hard", "bad");
	assert.notEqual(health.gateFor("k"), undefined);
	health.resetProvider("k");
	assert.equal(health.gateFor("k"), undefined, "resetProvider 后 k 的闸门应清除");
	assert.notEqual(health.gateFor("other"), undefined, "不应影响其它引擎");
	// 软失败计数也应被清：resetProvider 后再软失败 1 次不应直接上闸
	health.resetProvider("k");
	health.recordFailure("k", "soft", "x");
	assert.equal(health.gateFor("k"), undefined, "计数清零后 1 次软失败不上闸");
});
