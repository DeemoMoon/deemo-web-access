#!/usr/bin/env node
/**
 * 文档/注释一致性检查（`pnpm run check:docs`）。
 *
 * 为什么需要：重构目录或功能上线后，代码能编译、测试能过，但**文档和注释里的话
 * 已经过期**。这类问题不会让任何东西变红，却会让下一个读者（或下一个 AI）
 * 基于错误前提做决策 —— 审计中就出现过"注释说操作符解析尚未实现，实际早实现了"。
 *
 * 两类检查：
 *   A. 已知的过期表述（黑名单，正则）
 *   B. 文档/注释里引用的 `src/**` 路径是否真的存在（防重命名漏改）
 *
 * 豁免：在那一行加 `docs-check-ignore` 注释即可（用于"故意引用旧名字讲历史"的场合）。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SELF), "..");

const SCAN_DIRS = ["src", "test", "docs", "extensions", "scripts"];
const SCAN_EXT = new Set([".ts", ".md", ".html", ".mjs"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage"]);
const IGNORE_MARK = "docs-check-ignore";

/** A. 过期表述黑名单：新增条目请写清"为什么过期"。 */
const STALE = [
	{
		label: "旧路径 src/<engine>.ts（引擎客户端已移入 src/engines/）",
		pattern: /(?<!engines\/)src\/(?:deepseek|exa|keenable|tavily)\.ts/,
	},
	{ label: "`src/*.ts` 泛指（已改为 src/engines/*.ts）", pattern: /src\/\*\.ts/ },
	{ label: "旧适配器名 fetch-<engine>.ts（已改为 <engine>.fetch.ts）", pattern: /fetch-(?:deepseek|exa|keenable|tavily)\.ts/ },
	{ label: "旧的 fetch-types.ts / fetch-index.ts（已合并进 types.ts / index.ts）", pattern: /fetch-(?:types|index)\.ts/ },
	{ label: "声称操作符解析未实现（已实现：contract/parseQueryOperators.ts）", pattern: /操作符[^\n]{0,12}尚未实现/ },
	{ label: "声称没有测试框架（已有 node:test + 196 条）", pattern: /没有测试框架|没有测试驱动/ },
	{ label: "声称 web_fetch 尚未注册（已注册：tools/web-fetch.ts）", pattern: /P5 注册 web_fetch/ },
	{ label: "骨架阶段（已过时）", pattern: /骨架阶段/ },
	{ label: "「P1 落地后生效」（已落地）", pattern: /P1 落地后生效/ },
	{ label: "声称 manifest↔adapter 只靠人工对码（已有 NATIVE_KEYS + native_keys 测试）", pattern: /只靠人工对码|没有任何编译期或运行期校验/ },
];

function* walk(dir) {
	if (!existsSync(dir)) return;
	for (const name of readdirSync(dir)) {
		if (SKIP_DIRS.has(name)) continue;
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) yield* walk(full);
		// 跳过校验器自身：它必然包含所有黑名单正则的字面量
		else if (resolve(full) !== SELF && SCAN_EXT.has(name.slice(name.lastIndexOf(".")))) yield full;
	}
}

const files = SCAN_DIRS.flatMap((d) => [...walk(join(ROOT, d))]);

/** 收集问题：{ file, line, label, text } */
const problems = [];

for (const file of files) {
	const text = readFileSync(file, "utf8");
	const lines = text.split("\n");

	lines.forEach((line, i) => {
		if (line.includes(IGNORE_MARK)) return;

		// A. 过期表述
		for (const { label, pattern } of STALE) {
			if (pattern.test(line)) {
				problems.push({ kind: "stale", file, line: i + 1, label, text: line.trim() });
			}
		}

		// B. 引用的 src/** 路径必须存在（跳过 glob / 占位符）
		for (const m of line.matchAll(/src\/[A-Za-z0-9_./-]+\.(?:ts|mjs)/g)) {
			const token = m[0];
			if (token.includes("{") || token.includes("*")) continue;
			if (!existsSync(join(ROOT, token))) {
				problems.push({
					kind: "missing",
					file,
					line: i + 1,
					label: `引用的路径不存在：${token}`,
					text: line.trim(),
				});
			}
		}
	});
}

if (problems.length === 0) {
	console.log(`✅ docs check: ${files.length} 个文件，未发现过期表述或失效路径`);
	process.exit(0);
}

const byFile = new Map();
for (const p of problems) {
	if (!byFile.has(p.file)) byFile.set(p.file, []);
	byFile.get(p.file).push(p);
}

console.error(`❌ docs check 发现 ${problems.length} 个问题（${byFile.size} 个文件）\n`);
for (const [file, list] of [...byFile.entries()].sort()) {
	console.error(relative(ROOT, file));
	for (const p of list) {
		console.error(`  ${String(p.line).padStart(5)}  ${p.label}`);
		console.error(`         ${p.text.slice(0, 120)}`);
	}
}
console.error(`\n如果某处是"故意引用旧名字讲历史"，在该行加注释 ${IGNORE_MARK} 即可。`);
process.exit(1);
