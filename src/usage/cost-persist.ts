/**
 * 成本账本的持久化桥：把内存账本与 agent 数据目录 `web-access-data/usage.json` 的 `cost` 段对接。
 *
 * 落盘时机：`agent_end`（见扩展入口）与打开面板时；启动时读回。
 * `WEB_ACCESS_NO_KEYFILE=1`（测试/CI）下直接跳过，绝不碰真实 agent 目录。
 */

import { hydrate, toCostMap } from "./cost-ledger.ts";
import { readUsageSnapshot, resolveUsageFilePath, writeUsageSnapshotAtomic } from "./snapshot.ts";

function disabled(): boolean {
	return process.env.WEB_ACCESS_NO_KEYFILE === "1";
}

export function loadCostLedger(path?: string): void {
	if (disabled()) return;
	hydrate(readUsageSnapshot(path ?? resolveUsageFilePath()).cost);
}

export function flushCostLedger(path?: string): void {
	if (disabled()) return;
	const resolvedPath = path ?? resolveUsageFilePath();
	const snapshot = readUsageSnapshot(resolvedPath);
	try {
		writeUsageSnapshotAtomic(resolvedPath, { ...snapshot, cost: toCostMap() });
	} catch {
		// 写账本失败不该影响任何主流程：静默降级，下次再试
	}
}
