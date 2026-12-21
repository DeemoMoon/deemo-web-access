/**
 * key 文件环境层（`src/keys/load.ts`）。
 *
 * 关键不变量：
 *   1. **shell 环境变量优先**，文件只填空缺（否则会悄悄改掉用户 CI 里的 key）；
 *   2. 只应用 manifest 声明过的变量（其它变量不往 `process.env` 里塞）；
 *   3. `WEB_ACCESS_NO_KEYFILE=1` 时完全不读文件（测试/CI 的隔离开关）。
 */

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

import {
	applyKeyToEnv,
	isShadowed,
	keySource,
	loadKeyFile,
	resetKeyState,
} from "../../src/keys/load.ts";
import { writeKeyFileAtomic } from "../../src/keys/store.ts";

let dir: string;
let path: string;

before(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-web-access-load-"));
});

after(() => {
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
	resetKeyState();
	rmSync(dir, { recursive: true, force: true });
	path = join(dir, "web-access.env");
});

describe("加载", () => {
	test("文件里的 key 填入空环境，并记录来源为 file", () => {
		writeKeyFileAtomic(path, "TAVILY_API_KEY=tvly-file\nEXA_API_KEY=exa-file\n");
		const env: NodeJS.ProcessEnv = {};
		const result = loadKeyFile({ path, env, enabled: true });

		assert.equal(result.exists, true);
		assert.deepEqual(result.loaded, ["TAVILY_API_KEY", "EXA_API_KEY"]);
		assert.equal(env.TAVILY_API_KEY, "tvly-file");
		assert.equal(keySource("TAVILY_API_KEY", env), "file");
		assert.equal(isShadowed("TAVILY_API_KEY"), false);
	});

	test("optionalEnv（KEENABLE_API_KEY）也能从文件加载，且不算未知变量", () => {
		writeKeyFileAtomic(path, "KEENABLE_API_KEY=keen-optional-key\n");
		const env: NodeJS.ProcessEnv = {};
		const result = loadKeyFile({ path, env, enabled: true });
		assert.deepEqual(result.loaded, ["KEENABLE_API_KEY"]);
		assert.deepEqual(result.ignored, []);
		assert.equal(env.KEENABLE_API_KEY, "keen-optional-key");
		assert.equal(keySource("KEENABLE_API_KEY", env), "file");
	});

	test("重载后值相同：仍算文件来源，不能误报成 shell 覆盖", () => {
		writeKeyFileAtomic(path, "TAVILY_API_KEY=tvly-file\n");
		const env: NodeJS.ProcessEnv = {};
		loadKeyFile({ path, env, enabled: true });
		assert.equal(keySource("TAVILY_API_KEY", env), "file");

		// 模拟 /reload：模块级来源集合被清空，但 process.env 里还留着刚才的值
		resetKeyState();
		const second = loadKeyFile({ path, env, enabled: true });

		assert.deepEqual(second.loaded, [], "值已在环境里，不需要重新写入");
		assert.deepEqual(second.shadowed, [], "值相同不算被 shell 覆盖");
		assert.equal(keySource("TAVILY_API_KEY", env), "file");
		assert.equal(isShadowed("TAVILY_API_KEY"), false);
	});

	test("环境变量优先：文件值被忽略并报告为 shadowed", () => {
		writeKeyFileAtomic(path, "TAVILY_API_KEY=tvly-file\n");
		const env: NodeJS.ProcessEnv = { TAVILY_API_KEY: "tvly-shell" };
		const result = loadKeyFile({ path, env, enabled: true });

		assert.equal(env.TAVILY_API_KEY, "tvly-shell");
		assert.deepEqual(result.loaded, []);
		assert.deepEqual(result.shadowed, ["TAVILY_API_KEY"]);
		assert.equal(isShadowed("TAVILY_API_KEY"), true);
		assert.equal(keySource("TAVILY_API_KEY", env), "env");
	});

	test("幂等：重复加载不会覆盖已有值", () => {
		writeKeyFileAtomic(path, "TAVILY_API_KEY=tvly-file\n");
		const env: NodeJS.ProcessEnv = {};
		loadKeyFile({ path, env, enabled: true });
		const second = loadKeyFile({ path, env, enabled: true });
		assert.deepEqual(second.loaded, []);
		assert.equal(env.TAVILY_API_KEY, "tvly-file");
	});

	test("只应用 manifest 声明过的变量，未知变量只报告不注入", () => {
		writeKeyFileAtomic(path, "TAVILY_API_KEY=t\nPATH_UNRELATED=x\n");
		const env: NodeJS.ProcessEnv = {};
		const result = loadKeyFile({ path, env, enabled: true });
		assert.deepEqual(result.ignored, ["PATH_UNRELATED"]);
		assert.equal(env.PATH_UNRELATED, undefined);
		assert.equal(env.TAVILY_API_KEY, "t");
	});

	test("空值与只含空白的值视同未配置", () => {
		writeKeyFileAtomic(path, "TAVILY_API_KEY=\nEXA_API_KEY=   \n");
		const env: NodeJS.ProcessEnv = {};
		const result = loadKeyFile({ path, env, enabled: true });
		assert.deepEqual(result.loaded, []);
		assert.equal(env.TAVILY_API_KEY, undefined);
	});

	test("坏行不阻断其它变量，problems 带行号", () => {
		writeKeyFileAtomic(path, "这不是一对\nTAVILY_API_KEY=t\n");
		const env: NodeJS.ProcessEnv = {};
		const result = loadKeyFile({ path, env, enabled: true });
		assert.equal(env.TAVILY_API_KEY, "t");
		assert.equal(result.problems.length, 1);
		assert.equal(result.problems[0]?.line, 1);
	});

	test("文件不存在：exists=false，不报错、不写环境", () => {
		const env: NodeJS.ProcessEnv = {};
		const result = loadKeyFile({ path, env, enabled: true });
		assert.equal(result.exists, false);
		assert.deepEqual(result.loaded, []);
		assert.deepEqual(result.problems, []);
	});

	test("权限过宽时给出警告（不阻断加载）", () => {
		writeKeyFileAtomic(path, "TAVILY_API_KEY=t\n");
		chmodSync(path, 0o644);
		const env: NodeJS.ProcessEnv = {};
		const result = loadKeyFile({ path, env, enabled: true });
		assert.equal(result.warnings.length, 1);
		assert.match(result.warnings[0] ?? "", /600/);
		assert.equal(env.TAVILY_API_KEY, "t");
	});

	test("WEB_ACCESS_NO_KEYFILE=1 时完全不读文件", () => {
		writeKeyFileAtomic(path, "TAVILY_API_KEY=t\n");
		const env: NodeJS.ProcessEnv = { WEB_ACCESS_NO_KEYFILE: "1" };
		const result = loadKeyFile({ path, env });
		assert.equal(result.enabled, false);
		assert.equal(result.exists, false);
		assert.equal(env.TAVILY_API_KEY, undefined);
	});

	test("enabled:true 可以覆盖 WEB_ACCESS_NO_KEYFILE", () => {
		writeKeyFileAtomic(path, "TAVILY_API_KEY=t\n");
		const env: NodeJS.ProcessEnv = { WEB_ACCESS_NO_KEYFILE: "1" };
		const result = loadKeyFile({ path, env, enabled: true });
		assert.equal(result.enabled, true);
		assert.equal(env.TAVILY_API_KEY, "t");
	});
});

describe("来源追踪", () => {
	test("applyKeyToEnv 把来源改成 file，并清掉 shadowed 标记", () => {
		writeKeyFileAtomic(path, "TAVILY_API_KEY=old\n");
		const env: NodeJS.ProcessEnv = { TAVILY_API_KEY: "shell" };
		loadKeyFile({ path, env, enabled: true });
		assert.equal(isShadowed("TAVILY_API_KEY"), true);

		applyKeyToEnv("TAVILY_API_KEY", "new", env);
		assert.equal(env.TAVILY_API_KEY, "new");
		assert.equal(keySource("TAVILY_API_KEY", env), "file");
		assert.equal(isShadowed("TAVILY_API_KEY"), false);
	});


	test("未配置的变量来源是 none", () => {
		assert.equal(keySource("TAVILY_API_KEY", {}), "none");
		assert.equal(keySource("TAVILY_API_KEY", { TAVILY_API_KEY: "  " }), "none");
	});
});
