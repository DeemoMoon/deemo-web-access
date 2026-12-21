/**
 * key 文件的**环境层**：启动时把文件读进 `process.env`，并记住"这个值是文件给的
 * 还是 shell 给的"。
 *
 * 为什么需要记住来源：
 *   1. 优先级是 **shell 环境变量 > key 文件**（`??=` 语义）。如果 shell 里已经有
 *      同名变量，文件里的值不生效 —— 命令层必须能告诉用户这件事，否则用户会以为
 *      自己写的 key 没生效是 bug。
 *   2. 命令保存后立即更新 `process.env`，并把来源标为文件，供面板准确显示。
 *
 * 这一层不读 UI、不写文件，只在进程内改 `process.env`，因此可单测。
 * 真正的真源仍是 `process.env`：`configuredProviders()` 的签名与语义**没有变**。
 */

import { MANIFESTS, PROVIDER_IDS } from "../contract/capabilities/index.ts";
import {
	defaultKeyFilePath,
	isPrivateMode,
	resolveKeyFilePath,
	type ParseProblem,
	parseKeyFile,
	readKeyFile,
} from "./store.ts";

/** 由本模块从文件（或命令）写进 `process.env` 的名字。 */
const fromFile = new Set<string>();
/** 文件里有值、但当时环境变量已存在因而被忽略的名字。 */
const shadowed = new Set<string>();

/** `requiresEnv` + `optionalEnv` 的并集 —— 文件里只应用这些名字，其它变量一律不动、只报告。 */
export function knownKeyNames(): string[] {
	const names = new Set<string>();
	for (const id of PROVIDER_IDS) {
		for (const name of [...(MANIFESTS[id].requiresEnv ?? []), ...(MANIFESTS[id].optionalEnv ?? [])]) {
			names.add(name);
		}
	}
	return [...names].sort();
}

export interface LoadKeysResult {
	path: string;
	/** 是否真的读了文件（`WEB_ACCESS_NO_KEYFILE=1` 或 `enabled: false` 时为 false） */
	enabled: boolean;
	exists: boolean;
	/** 本次从文件写进 `process.env` 的名字 */
	loaded: string[];
	/** 文件里有、但环境变量优先因而没生效的名字 */
	shadowed: string[];
	/** 语法不认识的行（不阻断，文件原文保留） */
	problems: ParseProblem[];
	/** 文件里有、但不是任何 manifest 声明的变量（被忽略） */
	ignored: string[];
	/** 非致命提示（权限过宽等） */
	warnings: string[];
}

function isTruthyFlag(value: string | undefined): boolean {
	if (value === undefined) return false;
	const normalized = value.trim().toLowerCase();
	return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no";
}

/**
 * 读 key 文件并填充 `process.env`（只填空缺）。
 *
 * 幂等：重复调用不会覆盖已有值，也不会把 shell 的值冲掉。
 * `options` 全部可注入，测试用临时目录与假 env，不碰开发机的真实 key。
 */
export function loadKeyFile(
	options: { path?: string; env?: NodeJS.ProcessEnv; enabled?: boolean } = {},
): LoadKeysResult {
	const env = options.env ?? process.env;
	const enabled = options.enabled ?? !isTruthyFlag(env.WEB_ACCESS_NO_KEYFILE);
	const path = options.path ?? (enabled ? resolveKeyFilePath(env) : defaultKeyFilePath(env));
	const result: LoadKeysResult = {
		path,
		enabled,
		exists: false,
		loaded: [],
		shadowed: [],
		problems: [],
		ignored: [],
		warnings: [],
	};
	if (!enabled) return result;

	const snapshot = readKeyFile(path);
	result.exists = snapshot.exists;
	if (snapshot.mode !== undefined && !isPrivateMode(snapshot.mode)) {
		result.warnings.push(
			`${path} 权限是 ${snapshot.mode.toString(8)}（期望 600）：同机的其它用户可能读到 key`,
		);
	}

	const parsed = parseKeyFile(snapshot.text);
	result.problems = parsed.problems;

	const known = new Set(knownKeyNames());
	for (const [name, value] of parsed.values) {
		if (!known.has(name)) {
			result.ignored.push(name);
			continue;
		}
		if (!value.trim()) continue; // 空值视同未配置，且不清掉 shell 里已有的值
		if (env[name]?.trim()) {
			// 值相同 → 视为"文件来源"。这不是猜：`/web-access` 保存后会把值写进
			// process.env，随后 `/reload` 会重新加载本模块（模块级来源集合被清空），
			// 但进程环境里仍留着刚才那条值。若一律判为 shadowed，用户会看到
			// "全都来自环境变量、文件值被忽略" —— 明明是自己刚配的 key。
			// 值不同才是真正的"shell 覆盖文件"。
			if (env[name]?.trim() === value.trim()) {
				fromFile.add(name);
				shadowed.delete(name);
			} else {
				shadowed.add(name);
				result.shadowed.push(name);
			}
			continue;
		}
		env[name] = value;
		fromFile.add(name);
		shadowed.delete(name);
		result.loaded.push(name);
	}

	return result;
}

/**
 * 命令写完文件后调用：把值放进当前进程，并标记来源为文件。
 *
 * 这是"配置完立即生效"的实现 —— `configuredProviders()` 是每次调用读
 * `process.env`，所以不需要 `/reload`。
 */
export function applyKeyToEnv(name: string, value: string, env: NodeJS.ProcessEnv = process.env): void {
	env[name] = value;
	fromFile.add(name);
	shadowed.delete(name);
}

export type KeySource = "file" | "env" | "none";

/** 当前值的来源（给 TUI 显示用）。 */
export function keySource(name: string, env: NodeJS.ProcessEnv = process.env): KeySource {
	if (!env[name]?.trim()) return "none";
	return fromFile.has(name) ? "file" : "env";
}

/** 文件里有该变量、但被环境变量盖住了吗。 */
export function isShadowed(name: string): boolean {
	return shadowed.has(name);
}

/** 仅测试用：清掉模块级来源记录与 shell 快照。 */
export function resetKeyState(): void {
	fromFile.clear();
	shadowed.clear();
}
