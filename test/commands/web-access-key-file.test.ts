/**
 * `saveKeyToFile`（`src/commands/web-access.ts` 导出）的回归测试。
 *
 * 这是 `/web-access` 面板 `Enter` 编辑的写入路径，覆盖文件权限、立即生效、
 * 来源追踪和非法输入不落盘。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";

import { saveKeyToFile } from "../../src/commands/web-access.ts";
import { configuredProviders } from "../../src/contract/capabilities/index.ts";
import { keySource, resetKeyState } from "../../src/keys/load.ts";
import { readKeyFile } from "../../src/keys/store.ts";
import { withEnv } from "../helpers.ts";

const SAVED_KEY = "tvly" + "-fake-" + "0001";
const SHELL_KEY = "tvly" + "-shell-" + "0042";

const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => resetKeyState());

function newAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-web-access-manage-"));
	tempDirs.push(dir);
	return dir;
}

const NO_PROVIDER_KEYS: Record<string, undefined> = {
	TAVILY_API_KEY: undefined,
	EXA_API_KEY: undefined,
	DEEPSEEK_API_KEY: undefined,
	KEENABLE_API_KEY: undefined,
};

/** 每个用例独立的 agent 目录，绝不碰开发机真实的 `~/.pi/agent`。 */
function inTempAgent(fn: (agentDir: string) => Promise<void> | void): Promise<void> {
	const dir = newAgentDir();
	return withEnv(
		{ PI_CODING_AGENT_DIR: dir, PI_WEB_ACCESS_DATA_DIR: join(dir, ".web-access-data"), WEB_ACCESS_NO_KEYFILE: "1", ...NO_PROVIDER_KEYS },
		async () => {
			await fn(dir);
		},
	);
}

describe("saveKeyToFile", () => {
	test("保存：写文件 0600、立即生效、进入候选池、提示不含完整 key", async () => {
		await inTempAgent((agentDir) => {
			const msg = saveKeyToFile("tavily", "TAVILY_API_KEY", SAVED_KEY);
			assert.match(msg, /已保存/);
			const snapshot = readKeyFile(join(agentDir, ".web-access-data", "web-access.env"));
			assert.equal(snapshot.exists, true);
			assert.equal(snapshot.mode, 0o600);
			assert.match(snapshot.text, new RegExp(`^TAVILY_API_KEY=${SAVED_KEY}$`, "m"));
			assert.equal(process.env.TAVILY_API_KEY, SAVED_KEY);
			assert.equal(keySource("TAVILY_API_KEY"), "file");
			assert.ok(configuredProviders().includes("tavily"), "保存后应进入候选池");
			assert.doesNotMatch(msg, new RegExp(SAVED_KEY), "提示里不得出现完整 key");
		});
	});

	test("非法输入：不写文件、不改环境", async () => {
		await inTempAgent((agentDir) => {
			const msg = saveKeyToFile("tavily", "TAVILY_API_KEY", "bad key with space");
			assert.match(msg, /未保存/);
			assert.equal(readKeyFile(join(agentDir, ".web-access-data", "web-access.env")).exists, false);
			assert.equal(process.env.TAVILY_API_KEY, undefined);
		});
	});

	test("shell 值：保存覆盖且来源标为文件", async () => {
		const dir = newAgentDir();
		await withEnv(
			{
				PI_CODING_AGENT_DIR: dir,
				PI_WEB_ACCESS_DATA_DIR: join(dir, ".web-access-data"),
				WEB_ACCESS_NO_KEYFILE: "1",
				...NO_PROVIDER_KEYS,
				TAVILY_API_KEY: SHELL_KEY,
			},
			() => {
				saveKeyToFile("tavily", "TAVILY_API_KEY", SAVED_KEY);
				assert.equal(process.env.TAVILY_API_KEY, SAVED_KEY);
				assert.equal(keySource("TAVILY_API_KEY"), "file");
			},
		);
	});
});
