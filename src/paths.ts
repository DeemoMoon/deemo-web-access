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

/** 运行时数据目录名；它位于 agent 目录下，不在包安装目录内。 */
export const WEB_ACCESS_DATA_DIR_NAME = "web-access-data";

/** 旧版放在扩展安装目录内的数据目录名，仅用于迁移。 */
export const LEGACY_WEB_ACCESS_DATA_DIR_NAME = ".web-access-data";

/**
 * 扩展自己的持久化目录。
 *
 * 默认放在 agent 目录而不是扩展安装目录内：通过 `pi install` 管理的 Git/npm 包
 * 会在更新时清理包目录、卸载时删除整个包目录，数据放在包里会被一并删除。
 * `PI_WEB_ACCESS_DATA_DIR` 仍可用于测试、开发或宿主明确指定数据位置。
 */
export function webAccessDataDir(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.PI_WEB_ACCESS_DATA_DIR?.trim();
	return configured || join(agentDir(env), WEB_ACCESS_DATA_DIR_NAME);
}

/** 旧版扩展安装目录内的数据文件路径，仅作为迁移来源。 */
export function legacyExtensionDataFile(fileName: string): string {
	return join(extensionRoot(), LEGACY_WEB_ACCESS_DATA_DIR_NAME, fileName);
}

/**
 * 将旧数据文件迁移到当前数据目录；按传入顺序尝试旧路径。
 * 当前文件已存在时不覆盖、不删除任何旧文件；迁移失败则保留并返回该旧路径。
 */
export function migrateLegacyFile(
	currentPath: string,
	legacyPath: string | readonly string[],
	mode: number,
): string {
	if (existsSync(currentPath)) return currentPath;
	const legacyPaths = typeof legacyPath === "string" ? [legacyPath] : legacyPath;
	for (const candidate of legacyPaths) {
		if (candidate === currentPath || !existsSync(candidate)) continue;

		const temporary = `${currentPath}.migrate-${process.pid}-${Date.now()}`;
		try {
			mkdirSync(dirname(currentPath), { recursive: true, mode: 0o700 });
			copyFileSync(candidate, temporary);
			chmodSync(temporary, mode);
			renameSync(temporary, currentPath);
			chmodSync(currentPath, mode);
		} catch {
			try {
				rmSync(temporary, { force: true });
			} catch {
				// 父路径本身不可写/不是目录时清理也可能失败；旧文件仍在，安全回退。
			}
			return candidate;
		}

		try {
			unlinkSync(candidate);
		} catch {
			// 新文件已完成原子落盘；旧文件清理失败不影响新路径继续使用。
		}
		return currentPath;
	}
	return currentPath;
}
