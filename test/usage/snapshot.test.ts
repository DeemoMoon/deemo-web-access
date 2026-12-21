import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";

import {
	computeConsumed,
	emptySnapshot,
	parseUsageSnapshot,
	readUsageSnapshot,
	resolveUsageFilePath,
	serializeUsageSnapshot,
	type UsageSnapshotEntry,
	writeUsageSnapshotAtomic,
} from "../../src/usage/snapshot.ts";

const entry = (over: Partial<UsageSnapshotEntry> = {}): UsageSnapshotEntry => ({
	at: 1000,
	source: "api",
	unit: "credits",
	...over,
});

describe("usage snapshot: parse/serialize", () => {
	test("合法文件往返", () => {
		const file = { schema: 1 as const, providers: { exa: entry({ used: 12, total: 100 }) } };
		const parsed = parseUsageSnapshot(serializeUsageSnapshot(file));
		assert.deepEqual(parsed, file);
	});

	test("坏 JSON → 空快照（不抛）", () => {
		assert.deepEqual(parseUsageSnapshot("{not json"), emptySnapshot());
	});

	test("schema 不符 → 空快照", () => {
		assert.deepEqual(parseUsageSnapshot(JSON.stringify({ schema: 2, providers: {} })), emptySnapshot());
	});

	test("cost 账本往返", () => {
		const file = { schema: 1 as const, providers: {}, cost: { exa: { month: "2026-12", usd: 1.5 } } };
		assert.deepEqual(parseUsageSnapshot(serializeUsageSnapshot(file)), file);
	});

	test("丢弃字段不全的条目，保留合法的", () => {
		const text = JSON.stringify({
			schema: 1,
			providers: {
				good: { at: 5, unit: "c", used: 1 },
				badNoAt: { unit: "c" },
				badNoUnit: { at: 5 },
			},
		});
		const parsed = parseUsageSnapshot(text);
		assert.deepEqual(Object.keys(parsed.providers), ["good"]);
		assert.deepEqual(parsed.providers.good, { at: 5, source: "api", unit: "c", used: 1 });
	});
});

describe("usage snapshot: 读写", () => {
	let dir: string | undefined;
	afterEach(() => {
		dir = undefined;
	});

	test("不存在的文件 → 空快照", () => {
		assert.deepEqual(readUsageSnapshot(join(tmpdir(), "definitely-missing-xyz.json")), emptySnapshot());
	});

	test("默认额度文件位于 agent 目录下的 web-access-data", () => {
		dir = mkdtempSync(join(tmpdir(), "usage-default-"));
		const resolved = resolveUsageFilePath({ PI_CODING_AGENT_DIR: dir });
		assert.equal(resolved, join(dir, "web-access-data", "usage.json"));
	});

	test("旧版 agent 根目录额度文件迁移到扩展数据目录", () => {
		dir = mkdtempSync(join(tmpdir(), "usage-migrate-"));
		const legacy = join(dir, "web-access-usage.json");
		writeFileSync(legacy, serializeUsageSnapshot({ schema: 1, providers: {}, cost: { exa: { month: "2026-12", usd: 1 } } }), { mode: 0o600 });
		const resolved = resolveUsageFilePath({ PI_CODING_AGENT_DIR: dir, PI_WEB_ACCESS_DATA_DIR: join(dir, "web-access-data") });
		assert.equal(resolved, join(dir, "web-access-data", "usage.json"));
		assert.deepEqual(readUsageSnapshot(resolved).cost, { exa: { month: "2026-12", usd: 1 } });
		assert.equal(existsSync(legacy), false);
	});

	test("原子写：落盘内容可读回、权限 0600", () => {
		dir = mkdtempSync(join(tmpdir(), "usage-"));
		const path = join(dir, "web-access-usage.json");
		const file = { schema: 1 as const, providers: { deepseek: entry({ unit: "CNY", remaining: 42.18 }) } };
		writeUsageSnapshotAtomic(path, file);

		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), file);
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.deepEqual(readUsageSnapshot(path), file);
	});
});

describe("computeConsumed", () => {
	test("已用量增量优先", () => {
		assert.equal(computeConsumed(entry({ used: 10, total: 100 }), entry({ used: 25, total: 100 })), 15);
	});

	test("无 used 时用剩余减少量", () => {
		assert.equal(computeConsumed(entry({ remaining: 100 }), entry({ remaining: 88 })), 12);
	});

	test("单位不一致 / 缺一侧 → undefined", () => {
		assert.equal(computeConsumed(entry({ unit: "c", used: 1 }), entry({ unit: "CNY", used: 2 })), undefined);
		assert.equal(computeConsumed(undefined, entry({ used: 2 })), undefined);
		assert.equal(computeConsumed(entry({ used: 1 }), undefined), undefined);
	});

	test("补充（余额增加）→ 负数", () => {
		assert.equal(computeConsumed(entry({ remaining: 50 }), entry({ remaining: 120 })), -70);
	});
});
