#!/usr/bin/env node
/**
 * 静态检查（`pnpm run check:static`），并入 `pnpm run check`。
 *
 * 检查四类「编译器/测试抓不到、但会让下一个读者/AI 踩坑」的问题：
 *   A. 相对导入路径是否真的存在（重命名/搬文件后的漏改）；
 *   B. 裸导入是否在 package.json 声明（未声明依赖，独立安装时会解析不到）；
 *   C. 未使用的具名 import（残留 imports）；
 *   D. 分层规则：核心层不得反向依赖 Pi / 上层（见 LAYER_BANS / PI_ALLOW）。
 *
 * 说明：只匹配**行首的 import/export-from 语句**（注释里的 "import …/from …" 不算），
 * 宁少报不多报，避免把正常代码判红。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SELF), "..");
const SCAN_DIRS = ["src", "extensions", "test"];
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage"]);

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const declared = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
/** 允许 import `@earendil-works/*` 的目录（Pi 交互层与测试）。 */
const PI_ALLOW = ["src/tools/", "src/commands/", "extensions/", "test/"];

/** 分层规则：目录前缀 → 禁止的相对导入前缀。 */
const LAYER_BANS = [
	{ area: "src/router/", bans: ["../present", "../tools", "../commands"] },
	{ area: "src/usage/", bans: ["../keys"] },
	{ area: "src/contract/", bans: ["../present", "../tools", "../commands"] },
	{ area: "src/engines/", bans: ["../present", "../tools", "../commands"] },
	{ area: "src/adapters/", bans: ["../present", "../tools", "../commands"] },
	{ area: "src/keys/", bans: ["../present", "../tools", "../commands"] },
];

// 行首 import 语句；group1=子句，group2=模块名
const IMPORT_RE = /(?:^|\n)[ \t]*import\s+(?:type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
// 行首 export-from（只匹配 `export {..} from` / `export * [as x] from`）
const EXPORT_FROM_RE = /(?:^|\n)[ \t]*export\s+(?:type\s+)?(?:\{[^}]*\}|\*)(?:\s+as\s+\w+)?\s+from\s+["']([^"']+)["']/g;

function* walk(dir) {
	if (!existsSync(dir)) return;
	for (const name of readdirSync(dir)) {
		if (SKIP_DIRS.has(name)) continue;
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) yield* walk(full);
		else if (name.endsWith(".ts")) yield full;
	}
}

const files = SCAN_DIRS.flatMap((d) => [...walk(join(ROOT, d))]);
const problems = [];
const add = (file, msg) => problems.push({ file: relative(ROOT, file), msg });

/** 从 import 子句里抽出本文件用到的本地名（含 default / namespace / 具名 / 别名）。 */
function localNames(clause) {
	const names = [];
	let s = clause.trim();
	if (!s) return names;
	const brace = s.indexOf("{");
	if (brace === -1) {
		const m = s.match(/(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)/);
		if (m) names.push(m[1]);
		return names;
	}
	const pre = s.slice(0, brace).replace(/,\s*$/, "").trim();
	if (pre) {
		const m = pre.match(/(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)/);
		if (m) names.push(m[1]);
	}
	const inner = s.slice(brace + 1, s.lastIndexOf("}"));
	for (let part of inner.split(",")) {
		part = part.replace(/^type\s+/, "").trim();
		if (!part) continue;
		const seg = part.split(/\s+as\s+/);
		const local = (seg[1] ?? seg[0]).trim();
		if (/^[A-Za-z_$][\w$]*$/.test(local)) names.push(local);
	}
	return names;
}

function basePackage(spec) {
	return spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
}

for (const file of files) {
	const rel = relative(ROOT, file);
	const text = readFileSync(file, "utf8");

	const importMatches = [...text.matchAll(IMPORT_RE)];
	const exportMatches = [...text.matchAll(EXPORT_FROM_RE)];
	const specs = [...importMatches.map((m) => m[2]), ...exportMatches.map((m) => m[1])];

	// A. 相对导入 / re-export 路径存在
	for (const spec of specs) {
		if (!spec.startsWith(".")) continue;
		const target = resolve(dirname(file), spec);
		if (!existsSync(target) && !existsSync(`${target}.ts`) && !existsSync(join(target, "index.ts"))) {
			add(file, `相对导入路径不存在：${spec}`);
		}
	}

	// B. 裸依赖已声明 + 分层（@earendil-works 只允许某些目录）
	for (const spec of specs) {
		if (spec.startsWith(".") || spec.startsWith("node:")) continue;
		const base = basePackage(spec);
		if (!declared.has(base)) add(file, `未在 package.json 声明依赖：${spec}`);
		// Pi 运行时 pi-coding-agent 只允许交互层/测试；纯工具库 pi-tui 允许（宽度等）。
		if (base === "@earendil-works/pi-coding-agent" && !PI_ALLOW.some((pre) => rel.startsWith(pre))) {
			add(file, `分层违规：${rel} 不得 import ${spec}（Pi 运行时仅限 tools/commands/extensions）`);
		}
	}

	// C. 未使用具名 import
	const body = text.replace(new RegExp(IMPORT_RE.source, "g"), "");
	for (const m of importMatches) {
		for (const n of localNames(m[1])) {
			if (n === "type") continue;
			if (!new RegExp(`\\b${n}\\b`).test(body)) add(file, `未使用的 import：${n}`);
		}
	}

	// D. 分层相对禁令
	const bans = LAYER_BANS.filter((r) => rel.startsWith(r.area)).flatMap((r) => r.bans);
	if (bans.length > 0) {
		for (const spec of specs) {
			if (bans.some((b) => spec === b || spec.startsWith(`${b}/`))) add(file, `分层违规：import ${spec}`);
		}
	}
}

if (problems.length === 0) {
	console.log(`✅ static check: ${files.length} 个文件，未发现路径/依赖/未用 import/分层问题`);
	process.exit(0);
}

const byFile = new Map();
for (const pr of problems) {
	if (!byFile.has(pr.file)) byFile.set(pr.file, []);
	byFile.get(pr.file).push(pr.msg);
}
console.error(`❌ static check 发现 ${problems.length} 个问题（${byFile.size} 个文件）\n`);
for (const [file, msgs] of [...byFile.entries()].sort()) {
	console.error(file);
	for (const msg of msgs) console.error(`  - ${msg}`);
}
process.exit(1);
