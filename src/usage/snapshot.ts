/**
 * 额度快照的持久化层（agent 数据目录下的 `web-access-data/usage.json`）。
 *
 * 存在的意义：额度/用量主要靠引擎 API 实时查询，但保留"上次查到的值"能给出
 * **自上次消耗**（以及 API 失败时的"陈旧值"）。这里只做纯解析/序列化 + 原子读写，
 * 不碰网络、不碰 UI，可离线单测。
 *
 * 位置在扩展安装目录之外：`pi install` 更新时会清理包目录，卸载时删除包目录，
 * 放在包内会导致 Key/用量丢失。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { agentDir, legacyExtensionDataFile, migrateLegacyFile, webAccessDataDir } from "../paths.ts";
import type { CostMap } from "./cost-ledger.ts";
import type { UsageReading } from "./view.ts";

export const USAGE_FILE_NAME = "usage.json";
export const LEGACY_USAGE_FILE_NAME = "web-access-usage.json";
export const USAGE_FILE_MODE = 0o600;

/** 一家引擎的额度快照 = 去掉 `providerId` / `stale` 的读数（按 provider id 作 map 键）。 */
export type UsageSnapshotEntry = Omit<UsageReading, "providerId" | "stale">;

export interface UsageSnapshotFile {
	schema: 1;
	providers: Record<string, UsageSnapshotEntry>;
	/** 本地成本账本（按 provider + UTC 月份累计的估算 USD 花费）。 */
	cost?: CostMap;
}

export function emptySnapshot(): UsageSnapshotFile {
	return { schema: 1, providers: {} };
}

/** 当前版本的额度文件路径：agent 数据目录下的 usage.json。 */
export function defaultUsageFilePath(env: NodeJS.ProcessEnv = process.env): string {
	return join(webAccessDataDir(env), USAGE_FILE_NAME);
}

/**
 * 迁移旧版额度文件，并返回本次实际使用的路径。
 * 优先使用扩展安装目录内的旧数据，其次使用更早的 agent 根目录文件。
 */
export function resolveUsageFilePath(env: NodeJS.ProcessEnv = process.env): string {
	return migrateLegacyFile(
		defaultUsageFilePath(env),
		[legacyExtensionDataFile(USAGE_FILE_NAME), join(agentDir(env), LEGACY_USAGE_FILE_NAME)],
		USAGE_FILE_MODE,
	);
}

/** 宽容解析：坏 JSON / schema 不符 / 单项字段不全 → 安全降级（丢该项或返回空），绝不抛。 */
export function parseUsageSnapshot(text: string): UsageSnapshotFile {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return emptySnapshot();
	}
	if (!raw || typeof raw !== "object") return emptySnapshot();
	const obj = raw as { schema?: unknown; providers?: unknown; cost?: unknown };
	if (obj.schema !== 1) return emptySnapshot();

	const providers: Record<string, UsageSnapshotEntry> = {};
	if (obj.providers && typeof obj.providers === "object") {
		for (const [id, value] of Object.entries(obj.providers as Record<string, unknown>)) {
			if (!value || typeof value !== "object") continue;
			const e = value as Partial<UsageSnapshotEntry>;
			if (typeof e.at !== "number" || typeof e.unit !== "string") continue;
			const entry: UsageSnapshotEntry = { at: e.at, source: "api", unit: e.unit };
			if (typeof e.total === "number") entry.total = e.total;
			if (typeof e.used === "number") entry.used = e.used;
			if (typeof e.remaining === "number") entry.remaining = e.remaining;
			providers[id] = entry;
		}
	}

	const cost: CostMap = {};
	if (obj.cost && typeof obj.cost === "object") {
		for (const [provider, value] of Object.entries(obj.cost as Record<string, unknown>)) {
			if (!value || typeof value !== "object") continue;
			const record = value as { month?: unknown; usd?: unknown };
			if (typeof record.month === "string" && typeof record.usd === "number") {
				cost[provider] = { month: record.month, usd: record.usd };
			}
		}
	}
	return { schema: 1, providers, ...(Object.keys(cost).length > 0 ? { cost } : {}) };
}

export function serializeUsageSnapshot(file: UsageSnapshotFile): string {
	return `${JSON.stringify(file, null, 2)}\n`;
}

export function readUsageSnapshot(path: string = resolveUsageFilePath()): UsageSnapshotFile {
	if (!existsSync(path)) return emptySnapshot();
	try {
		return parseUsageSnapshot(readFileSync(path, "utf8"));
	} catch {
		return emptySnapshot();
	}
}

/** 原子写：同目录临时文件（0600）→ rename，避免半个文件。 */
export function writeUsageSnapshotAtomic(path: string, file: UsageSnapshotFile): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
	try {
		writeFileSync(tmp, serializeUsageSnapshot(file), { mode: USAGE_FILE_MODE });
		chmodSync(tmp, USAGE_FILE_MODE);
		renameSync(tmp, path);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
	// 某些文件系统 rename 不保留临时文件模式，兜底再 chmod 一次
	chmodSync(path, USAGE_FILE_MODE);
}

/**
 * "自上次消耗"：优先用已用量的增量，其次用剩余量的减少；单位不一致或无重叠 → undefined。
 * 返回值语义：正=消耗了这么多，负=补进来了这么多。
 */
export function computeConsumed(prev?: UsageSnapshotEntry, next?: UsageSnapshotEntry): number | undefined {
	if (!prev || !next || prev.unit !== next.unit) return undefined;
	if (prev.used !== undefined && next.used !== undefined) return next.used - prev.used;
	if (prev.remaining !== undefined && next.remaining !== undefined) return prev.remaining - next.remaining;
	return undefined;
}
