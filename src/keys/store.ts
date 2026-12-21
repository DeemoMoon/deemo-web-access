/**
 * key 文件的**纯文本层**：解析 / 编辑 / 原子写入 / 掩码显示。
 *
 * 这一层不碰 `process.env`（那是 `keys/load.ts` 的事），也不碰 pi 的 UI
 * （那是 `commands/web-access.ts` 的事）。所有函数都是纯的或只做单次文件读写，
 * 因此可以在没有 pi、没有网络、没有真 key 的条件下单测。
 *
 * 文件格式刻意选 dotenv 形状：`NAME=VALUE`，一行一个，`#` 开头是注释。
 * 理由是它和 `CapabilityManifest.requiresEnv` 的变量名**一一对应**，用户手改也不会
 * 出现"配置文件字段 ≠ 环境变量名"的第二套映射。
 *
 * 不支持的语法（刻意，而不是遗漏）：
 *   - 变量插值 `${OTHER}`：key 里出现 `$` 会被误读，风险大于收益；
 *   - 多行值 / 续行：key 不存在多行；
 *   - 内联注释仅在 `#` 前有空白时生效（`KEY=abc # 备注`），因为 key 本身可能含 `#`。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { agentDir, legacyExtensionDataFile, migrateLegacyFile, webAccessDataDir } from "../paths.ts";

export { agentDir } from "../paths.ts";

export const KEY_FILE_NAME = "web-access.env";
/** key 文件权限：只允许属主读写。 */
export const KEY_FILE_MODE = 0o600;

/** 当前版本的 key 文件路径：agent 数据目录下的 web-access.env。 */
export function defaultKeyFilePath(env: NodeJS.ProcessEnv = process.env): string {
	return join(webAccessDataDir(env), KEY_FILE_NAME);
}

/**
 * 迁移旧版 key 文件，并返回本次实际使用的路径。
 * 优先使用扩展安装目录内的旧数据，其次使用更早的 agent 根目录文件。
 */
export function resolveKeyFilePath(env: NodeJS.ProcessEnv = process.env): string {
	return migrateLegacyFile(
		defaultKeyFilePath(env),
		[legacyExtensionDataFile(KEY_FILE_NAME), join(agentDir(env), KEY_FILE_NAME)],
		KEY_FILE_MODE,
	);
}

export interface ParseProblem {
	/** 1 起的行号 */
	line: number;
	text: string;
	reason: string;
}

export interface ParsedKeyFile {
	/** 变量名 → 值（同名重复出现时后者生效，与 dotenv 一致） */
	values: Map<string, string>;
	/** 变量名 → 行号（1 起），供编辑时定位 */
	lines: Map<string, number>;
	/** 语法上不认识的行。**不阻断**加载：坏行原样保留在文件里，只是不生效。 */
	problems: ParseProblem[];
}

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENTRY_RE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

/** 某一行如果是 `NAME=VALUE`，返回名字；否则 undefined（注释/空行/坏行）。 */
export function keyNameOfLine(line: string): string | undefined {
	const raw = line.trim();
	if (!raw || raw.startsWith("#")) return undefined;
	const match = raw.match(ENTRY_RE);
	return match ? match[1] : undefined;
}

function stripInlineComment(raw: string): string {
	return raw.replace(/\s+#.*$/, "").trim();
}

function unquote(value: string): string {
	if (value.length >= 2) {
		const first = value[0];
		if ((first === '"' || first === "'") && value[value.length - 1] === first) {
			return value.slice(1, -1);
		}
	}
	return value;
}

/** 只解析，不判断值是否像 key —— 那是 `sanitizeKey()` 的职责。 */
export function parseKeyFile(text: string): ParsedKeyFile {
	const values = new Map<string, string>();
	const lines = new Map<string, number>();
	const problems: ParseProblem[] = [];

	text.split("\n").forEach((line, index) => {
		const raw = line.trim();
		if (!raw || raw.startsWith("#")) return;
		const match = raw.match(ENTRY_RE);
		const name = match?.[1];
		if (!match || !name) {
			problems.push({ line: index + 1, text: raw, reason: "不是 NAME=VALUE 形式" });
			return;
		}
		if (values.has(name)) {
			// 不阻断，但必须可见：重复定义只靠"后者生效"推测，用户很难自己发现。
			problems.push({ line: index + 1, text: raw, reason: "变量重复定义，后者生效" });
		}
		values.set(name, unquote(stripInlineComment(match[2] ?? "")));
		lines.set(name, index + 1);
	});

	return { values, lines, problems };
}

function trailingBlankTrimmed(lines: string[]): string[] {
	const kept = [...lines];
	while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
	return kept;
}

/** 写入/覆盖一个变量，保留其它行与注释，末尾恰好一个换行。 */
export function setKeyInText(text: string, name: string, value: string): string {
	if (!NAME_RE.test(name)) throw new Error(`不是合法的环境变量名：${name}`);
	const trimmed = value.trim();
	if (!trimmed) throw new Error("key 不能为空");
	if (/[\r\n]/.test(trimmed)) throw new Error("key 不能包含换行（会破坏文件结构）");

	const lines = trailingBlankTrimmed(text === "" ? [] : text.split("\n"));
	const rendered = `${name}=${trimmed}`;
	const indices: number[] = [];
	lines.forEach((line, index) => {
		if (keyNameOfLine(line) === name) indices.push(index);
	});
	if (indices.length === 0) {
		lines.push(rendered);
	} else {
		// 写入**最后一个**定义（与解析的 last-wins 一致），并删掉更早的重复行：
		// 否则更新完仍是旧的最后一行生效，用户会看到"保存成功但重载后恢复旧值"。
		const last = indices[indices.length - 1] as number;
		lines[last] = rendered;
		for (let i = indices.length - 2; i >= 0; i--) {
			lines.splice(indices[i] as number, 1);
		}
	}
	return `${lines.join("\n")}\n`;
}

/**
 * 显示用掩码：只露末 4 位。
 *
 * 不露前几位是有意的：`tvly-` / `sk-` 这类前缀对所有 key 都一样，露了既没有
 * 辨识度，也多泄一截。
 */
export function maskKey(value: string): string {
	const trimmed = value.trim();
	if (trimmed.length < 8) return "••••";
	return `••••${trimmed.slice(-4)}`;
}

export type KeyCheck = { ok: true; value: string } | { ok: false; reason: string };

/**
 * 输入体检。只拦"明显是粘贴事故"的形态（换行、空白、引号、过短），
 * **不做**前缀/长度/字符集的供应商校验 —— 那种校验只会把合法 key 挡在门外。
 */
export function sanitizeKey(input: string): KeyCheck {
	const value = input.trim();
	if (!value) return { ok: false, reason: "key 为空" };
	if (/[\s\u0000-\u001f\u007f]/.test(value)) {
		return { ok: false, reason: "key 不能含空白或控制字符（可能把换行/空格一起粘进来了）" };
	}
	if (/["']/.test(value)) return { ok: false, reason: "key 不能含引号" };
	if (value.length < 8) return { ok: false, reason: "长度不足 8 个字符，看起来不像完整的 key" };
	return { ok: true, value };
}

export interface KeyFileSnapshot {
	path: string;
	exists: boolean;
	text: string;
	/** 八进制权限位（例如 0o600）；文件不存在时为 undefined */
	mode?: number;
}

export function readKeyFile(path: string = resolveKeyFilePath()): KeyFileSnapshot {
	if (!existsSync(path)) return { path, exists: false, text: "" };
	const text = readFileSync(path, "utf8");
	let mode: number | undefined;
	try {
		mode = statSync(path).mode & 0o777;
	} catch {
		mode = undefined;
	}
	return { path, exists: true, text, mode };
}

/** 权限是否已经收紧到"只有属主可访问"。 */
export function isPrivateMode(mode: number): boolean {
	return (mode & 0o077) === 0;
}

/**
 * 原子写：先写同目录临时文件（0600），再 rename 覆盖。
 *
 * 为什么不是直接 writeFileSync：中途失败会留下半个文件，而 key 文件的半个内容
 * 既不可用也难排查（用户只看到"某家引擎突然不工作了"）。
 */
export function writeKeyFileAtomic(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
	try {
		writeFileSync(tmp, text, { mode: KEY_FILE_MODE });
		chmodSync(tmp, KEY_FILE_MODE);
		renameSync(tmp, path);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
	// 兜底：某些文件系统/挂载点上 rename 不保证保留临时文件模式
	chmodSync(path, KEY_FILE_MODE);
}
