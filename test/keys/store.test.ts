/**
 * key 文件文本层（`src/keys/store.ts`）。
 *
 * 这一层的失败模式都是"静默但致命"的：解析错一行 → 某家引擎永远不进候选池；
 * 写入不是原子的 → key 文件半截；权限没收紧 → 同机其它用户能读。所以用例集中在
 * 这四类，而不是覆盖率数字。
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

import {
	agentDir,
	defaultKeyFilePath,
	isPrivateMode,
	keyNameOfLine,
	maskKey,
	parseKeyFile,
	readKeyFile,
	resolveKeyFilePath,
	sanitizeKey,
	setKeyInText,
	writeKeyFileAtomic,
} from "../../src/keys/store.ts";
import { withEnv } from "../helpers.ts";

let dir: string;

before(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-web-access-keys-"));
});

after(() => {
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
});

describe("解析", () => {
	test("注释、空行、export 前缀、引号都能识别", () => {
		const parsed = parseKeyFile(
			[
				"# 这是注释",
				"",
				"TAVILY_API_KEY=tvly-abc",
				"export EXA_API_KEY='exa-123'",
				'DEEPSEEK_API_KEY="sk-xyz"',
				"   ",
			].join("\n"),
		);
		assert.deepEqual([...parsed.values.entries()], [
			["TAVILY_API_KEY", "tvly-abc"],
			["EXA_API_KEY", "exa-123"],
			["DEEPSEEK_API_KEY", "sk-xyz"],
		]);
		assert.deepEqual(parsed.problems, []);
		assert.equal(parsed.lines.get("EXA_API_KEY"), 4);
	});

	test("同名重复出现时后者生效，行号指向最后一次", () => {
		const parsed = parseKeyFile("A_KEY=first\nA_KEY=second\n");
		assert.equal(parsed.values.get("A_KEY"), "second");
		assert.equal(parsed.lines.get("A_KEY"), 2);
	});

	test("#5 重复定义记入 problems（后者生效，不阻断）", () => {
		const parsed = parseKeyFile("EXA_API_KEY=old\nEXA_API_KEY=older\n");
		assert.equal(parsed.values.get("EXA_API_KEY"), "older");
		assert.ok(
			parsed.problems.some((problem) => problem.line === 2 && /重复/.test(problem.reason)),
			`重复定义必须可见：${JSON.stringify(parsed.problems)}`,
		);
	});

	test("内联注释只在 # 前有空白时被去掉（key 本身可以含 #）", () => {
		const parsed = parseKeyFile("A_KEY=abc#def\nB_KEY=abc # 备注\n");
		assert.equal(parsed.values.get("A_KEY"), "abc#def");
		assert.equal(parsed.values.get("B_KEY"), "abc");
	});

	test("坏行不阻断：报告行号，同时保留已解析的变量", () => {
		const parsed = parseKeyFile("A_KEY=1\n这不是一对\nB_KEY=2\n");
		assert.equal(parsed.values.get("A_KEY"), "1");
		assert.equal(parsed.values.get("B_KEY"), "2");
		assert.equal(parsed.problems.length, 1);
		assert.equal(parsed.problems[0]?.line, 2);
		assert.equal(parsed.problems[0]?.text, "这不是一对");
	});

	test("keyNameOfLine 只认赋值行", () => {
		assert.equal(keyNameOfLine("A_KEY=1"), "A_KEY");
		assert.equal(keyNameOfLine("export A_KEY=1"), "A_KEY");
		assert.equal(keyNameOfLine("# A_KEY=1"), undefined);
		assert.equal(keyNameOfLine(""), undefined);
		assert.equal(keyNameOfLine("1_KEY=1"), undefined);
	});

});

describe("编辑", () => {
	test("追加新变量：保留注释、末尾恰好一个换行", () => {
		const out = setKeyInText("# 头部\n\n", "TAVILY_API_KEY", "tvly-1");
		assert.equal(out, "# 头部\nTAVILY_API_KEY=tvly-1\n");
	});

	test("覆盖已有变量：就地替换、不产生重复行", () => {
		const input = "# 头部\nEXA_API_KEY=e1\nTAVILY_API_KEY=t1\n";
		const out = setKeyInText(input, "EXA_API_KEY", "e2");
		assert.equal(out, "# 头部\nEXA_API_KEY=e2\nTAVILY_API_KEY=t1\n");
		assert.equal(out.match(/EXA_API_KEY=/g)?.length, 1);
	});

	test("#5 更新重复定义：只留唯一一行，且重新加载拿到新值", () => {
		const input = "EXA_API_KEY=old\n# 注释\nEXA_API_KEY=older\nOTHER=1\n";
		const out = setKeyInText(input, "EXA_API_KEY", "new");
		assert.equal(out.match(/EXA_API_KEY=/g)?.length, 1, "不能留下多个定义");
		assert.equal(parseKeyFile(out).values.get("EXA_API_KEY"), "new", "重新加载必须是新值");
		assert.match(out, /# 注释/);
		assert.match(out, /OTHER=1/);
	});

	test("空文件写入后可以直接再解析", () => {
		const out = setKeyInText("", "A_KEY", "v");
		assert.equal(out, "A_KEY=v\n");
		assert.equal(parseKeyFile(out).values.get("A_KEY"), "v");
	});

	test("非法输入被拒绝（而不是写坏文件）", () => {
		assert.throws(() => setKeyInText("", "1BAD", "v"), /合法的环境变量名/);
		assert.throws(() => setKeyInText("", "A_KEY", "   "), /不能为空/);
		assert.throws(() => setKeyInText("", "A_KEY", "a\nb"), /不能包含换行/);
	});

});

describe("显示与输入体检", () => {
	test("maskKey 只露末 4 位", () => {
		assert.equal(maskKey("tvly-1234567890abcd"), "••••abcd");
		assert.equal(maskKey("short"), "••••");
	});

	test("sanitizeKey 放过正常 key、拦住粘贴事故", () => {
		assert.deepEqual(sanitizeKey("  tvly-1234567890  "), { ok: true, value: "tvly-1234567890" });
		assert.equal(sanitizeKey("").ok, false);
		assert.equal(sanitizeKey("a b c d e f g h").ok, false);
		assert.equal(sanitizeKey('a"bcdefgh').ok, false);
		assert.equal(sanitizeKey("short").ok, false);
	});
});

describe("文件读写", () => {
	test("原子写：自动建目录、0600、内容可回读", () => {
		const path = join(dir, "nested/deeper", "web-access.env");
		writeKeyFileAtomic(path, "A_KEY=v\n");
		assert.equal(readFileSync(path, "utf8"), "A_KEY=v\n");
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.equal(isPrivateMode(statSync(path).mode & 0o777), true);

		const snapshot = readKeyFile(path);
		assert.equal(snapshot.exists, true);
		assert.equal(snapshot.mode, 0o600);
		assert.equal(snapshot.text, "A_KEY=v\n");
	});

	test("覆盖写：替换内容并保持 0600", () => {
		const path = join(dir, "web-access.env");
		writeKeyFileAtomic(path, "A_KEY=1\n");
		writeKeyFileAtomic(path, "A_KEY=2\nB_KEY=3\n");
		assert.equal(readFileSync(path, "utf8"), "A_KEY=2\nB_KEY=3\n");
		assert.equal(statSync(path).mode & 0o777, 0o600);
	});

	test("不存在时 readKeyFile 返回空快照而不抛", () => {
		const snapshot = readKeyFile(join(dir, "missing.env"));
		assert.deepEqual(snapshot, { path: join(dir, "missing.env"), exists: false, text: "" });
	});
});

describe("路径解析", () => {
	test("尊重 PI_CODING_AGENT_DIR 与扩展数据目录覆盖", () => {
		withEnv({ PI_CODING_AGENT_DIR: "/tmp/custom-agent", PI_WEB_ACCESS_DATA_DIR: "/tmp/custom-data" }, () => {
			assert.equal(agentDir(), "/tmp/custom-agent");
			assert.equal(defaultKeyFilePath(), "/tmp/custom-data/web-access.env");
		});
		withEnv({ PI_CODING_AGENT_DIR: undefined }, () => {
			assert.match(agentDir(), /\.pi[\\/]agent$/);
		});
	});

	test("默认数据目录位于 agent 目录下的 web-access-data", () => {
		const agent = join(dir, "agent");
		withEnv({ PI_CODING_AGENT_DIR: agent, PI_WEB_ACCESS_DATA_DIR: undefined }, () => {
			assert.equal(defaultKeyFilePath(), join(agent, "web-access-data", "web-access.env"));
		});
	});

	test("空白的 PI_CODING_AGENT_DIR 视为未设置", () => {
		withEnv({ PI_CODING_AGENT_DIR: "   " }, () => {
			assert.match(agentDir(), /\.pi[\\/]agent$/);
		});
	});

	test("旧版 agent 根目录 key 文件迁移到扩展数据目录", () => {
		const dataDir = join(dir, "web-access-data");
		const legacy = join(dir, "web-access.env");
		writeFileSync(legacy, "TAVILY_API_KEY=legacy-value\n", { mode: 0o600 });
		withEnv({ PI_CODING_AGENT_DIR: dir, PI_WEB_ACCESS_DATA_DIR: dataDir }, () => {
			assert.equal(resolveKeyFilePath(), join(dataDir, "web-access.env"));
		});
		assert.equal(readFileSync(join(dataDir, "web-access.env"), "utf8"), "TAVILY_API_KEY=legacy-value\n");
		assert.equal(statSync(join(dataDir, "web-access.env")).mode & 0o777, 0o600);
		assert.equal(existsSync(legacy), false);
	});
});

test("写出后能被测试里的临时文件系统看到（防止路径拼错）", () => {
	const path = join(dir, "sanity.env");
	writeFileSync(path, "A_KEY=v\n", { mode: 0o600 });
	assert.equal(readKeyFile(path).text, "A_KEY=v\n");
});
