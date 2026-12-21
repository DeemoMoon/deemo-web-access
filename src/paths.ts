/**
 * 共享路径：pi 的 agent 目录解析。
 *
 * 独立成模块，避免 usage / keys 等模块为了一个路径函数而互相 import 内部实现。
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** pi 的 agent 目录（与 `PI_CODING_AGENT_DIR` 一致，缺省 `~/.pi/agent`）。 */
export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.PI_CODING_AGENT_DIR?.trim();
	return configured ? configured : join(homedir(), ".pi", "agent");
}

/** 扩展根目录：`src/paths.ts` 的上一级，部署后仍位于扩展安装目录内。 */
function extensionRoot(): string {
	return join(dirname(fileURLToPath(import.meta.url)), "..");
}

/** 运行时数据目录名；它不是代码，也不会进入 Git 仓库。 */
export const WEB_ACCESS_DATA_DIR_NAME = ".web-access-data";

/**
 * 扩展自己的持久化目录。
 *
 * `PI_WEB_ACCESS_DATA_DIR` 只用于测试、开发或宿主明确指定数据位置；默认值始终
 * 位于扩展安装目录内，避免在 agent 根目录留下散落的 web-access 文件。
 */
export function webAccessDataDir(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.PI_WEB_ACCESS_DATA_DIR?.trim();
	return configured || join(extensionRoot(), WEB_ACCESS_DATA_DIR_NAME);
}

/** 将旧版 agent 根目录文件迁移到扩展数据目录；迁移失败时保留并返回旧路径。 */
export function migrateLegacyFile(currentPath: string, legacyPath: string, mode: number): string {
	if (currentPath === legacyPath || existsSync(currentPath) || !existsSync(legacyPath)) return currentPath;

	const temporary = `${currentPath}.migrate-${process.pid}-${Date.now()}`;
	try {
		mkdirSync(dirname(currentPath), { recursive: true, mode: 0o700 });
		copyFileSync(legacyPath, temporary);
		chmodSync(temporary, mode);
		renameSync(temporary, currentPath);
	} catch {
		rmSync(temporary, { force: true });
		return legacyPath;
	}

	try {
		unlinkSync(legacyPath);
	} catch {
		// 新文件已完成原子落盘；旧文件清理失败不影响新路径继续使用。
	}
	return currentPath;
}
