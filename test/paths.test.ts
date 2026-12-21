import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import {
	LEGACY_WEB_ACCESS_DATA_DIR_NAME,
	legacyExtensionDataFile,
	migrateLegacyFile,
	WEB_ACCESS_DATA_DIR_NAME,
	webAccessDataDir,
} from "../src/paths.ts";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-web-access-paths-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("数据目录", () => {
	test("默认位于 agent 目录，可被 PI_WEB_ACCESS_DATA_DIR 覆盖", () => {
		assert.equal(
			webAccessDataDir({ PI_CODING_AGENT_DIR: dir }),
			join(dir, WEB_ACCESS_DATA_DIR_NAME),
		);
		assert.equal(
			webAccessDataDir({ PI_CODING_AGENT_DIR: dir, PI_WEB_ACCESS_DATA_DIR: join(dir, "custom") }),
			join(dir, "custom"),
		);
	});

	test("旧扩展目录路径作为迁移来源，不依赖新的 agent 数据目录", () => {
		const oldPath = legacyExtensionDataFile("web-access.env");
		assert.equal(basename(dirname(oldPath)), LEGACY_WEB_ACCESS_DATA_DIR_NAME);
		assert.equal(basename(oldPath), "web-access.env");
	});
});

describe("旧文件迁移", () => {
	test("按顺序尝试旧路径：先迁旧扩展目录，再迁更早的 agent 根目录", () => {
		const current = join(dir, "web-access-data", "web-access.env");
		const oldExtension = join(dir, "extension", ".web-access-data", "web-access.env");
		const oldAgent = join(dir, "web-access.env");
		mkdirSync(dirname(oldExtension), { recursive: true });
		writeFileSync(oldExtension, "A=extension\n", { mode: 0o600 });
		writeFileSync(oldAgent, "A=agent\n", { mode: 0o600 });

		assert.equal(migrateLegacyFile(current, [oldExtension, oldAgent], 0o600), current);
		assert.equal(readFileSync(current, "utf8"), "A=extension\n");
		assert.equal(statSync(current).mode & 0o777, 0o600);
		assert.equal(existsSync(oldExtension), false);
		assert.equal(existsSync(oldAgent), true, "只迁移找到的第一份旧数据");
	});

	test("第一份旧路径不存在时继续尝试下一份", () => {
		const current = join(dir, "web-access-data", "usage.json");
		const oldExtension = join(dir, "missing", "usage.json");
		const oldAgent = join(dir, "web-access-usage.json");
		writeFileSync(oldAgent, '{"schema":1,"providers":{}}\n', { mode: 0o600 });

		assert.equal(migrateLegacyFile(current, [oldExtension, oldAgent], 0o600), current);
		assert.equal(readFileSync(current, "utf8"), '{"schema":1,"providers":{}}\n');
		assert.equal(existsSync(oldAgent), false);
	});

	test("当前文件已存在时不覆盖，也不删除旧文件", () => {
		const current = join(dir, "web-access-data", "web-access.env");
		const oldExtension = join(dir, "old.env");
		mkdirSync(dirname(current), { recursive: true });
		writeFileSync(current, "A=current\n", { mode: 0o600 });
		writeFileSync(oldExtension, "A=old\n", { mode: 0o600 });

		assert.equal(migrateLegacyFile(current, [oldExtension], 0o600), current);
		assert.equal(readFileSync(current, "utf8"), "A=current\n");
		assert.equal(existsSync(oldExtension), true);
	});

	test("迁移失败时保留并返回旧路径", () => {
		const blocker = join(dir, "not-a-directory");
		const current = join(blocker, "web-access-data", "web-access.env");
		const oldExtension = join(dir, "old.env");
		writeFileSync(blocker, "block\n");
		writeFileSync(oldExtension, "A=old\n", { mode: 0o600 });

		assert.equal(migrateLegacyFile(current, [oldExtension], 0o600), oldExtension);
		assert.equal(existsSync(current), false);
		assert.equal(readFileSync(oldExtension, "utf8"), "A=old\n");
	});
});
