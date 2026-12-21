import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import webAccessExtension from "../index.ts";

test("Pi 包声明根入口，入口注册工具、面板和快捷键", () => {
	const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.deepEqual(pkg.pi.extensions, ["./index.ts"]);

	const tools: string[] = [];
	const commands: string[] = [];
	const shortcuts: string[] = [];
	const events: string[] = [];
	webAccessExtension({
		registerTool: ({ name }: { name: string }) => tools.push(name),
		registerCommand: (name: string) => commands.push(name),
		registerShortcut: (name: string) => shortcuts.push(name),
		on: (name: string) => events.push(name),
	} as unknown as ExtensionAPI);

	assert.deepEqual(tools, ["web_search", "web_fetch"]);
	assert.deepEqual(commands, ["web-access"]);
	assert.deepEqual(shortcuts, ["alt+w"]);
	assert.ok(events.includes("agent_end"));
});
