/**
 * `/web-access` —— 合并面板：上半「配置」（key 状态 / 本会话次数 / 更新 / docsUrl，
 * 可编辑 key），下半「用量」（两行、`▰▱` 额度进度条、自上次消耗）。
 *
 * 交互：
 *   - `↑↓` 选中引擎、`Enter` 在当前弹窗内编辑 key。
 *   - 编辑态直接替换当前引擎行的 API key 单元格；`pi-tui` Input 接管输入/光标/粘贴/IME，保存或取消后回到同一面板。
 *   - `PgUp`/`PgDn`/`g`/`G` 滚动、`r` 重查、`Esc`/`q` 关闭
 *
 * **打开即渲染**，额度请求后台异步，完成后刷新——不把 UI 挡在 IO 后面。
 */

import { Input } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { MANIFESTS, PROVIDER_IDS, configuredProviders, type ProviderId } from "../contract/capabilities/index.ts";
import { applyKeyToEnv, keySource } from "../keys/load.ts";
import {
	maskKey,
	readKeyFile,
	resolveKeyFilePath,
	sanitizeKey,
	setKeyInText,
	writeKeyFileAtomic,
} from "../keys/store.ts";
import { engineHealth } from "../router/health.ts";
import { monthKey, spentThisMonth, toCostMap } from "../usage/cost-ledger.ts";
import { FRAME_EXTRA, type FrameStyle, frameUsagePanel } from "../usage/frame.ts";
import { queryUsage } from "../usage/query.ts";
import { readSessionStat } from "../usage/session-stats.ts";
import {
	computeConsumed,
	readUsageSnapshot,
	resolveUsageFilePath,
	type UsageSnapshotEntry,
	writeUsageSnapshotAtomic,
} from "../usage/snapshot.ts";
import {
	buildConfigView,
	buildUsageView,
	CONFIG_KEY_WIDTH,
	formatAgo,
	type ConfigRow,
	type Tone,
	type UsageReading,
	type UsageRow,
	type UsageViewLine,
} from "../usage/view.ts";

type PanelAction = { kind: "close" } | { kind: "refresh" };

const INNER_WIDTH = 84;
const TITLE = "◔ 引擎 · 配置与用量";
const HINT = "↑↓ 选择 · Enter 编辑 key · PgUp/PgDn 滚动 · r 重查 · Esc 关闭";

/** 表头橘黄（truecolor）。 */
const ORANGE: readonly [number, number, number] = [230, 150, 60];
/** 进度条米黄。 */
const BEIGE: readonly [number, number, number] = [232, 214, 170];
function fgRgb(rgb: readonly [number, number, number], text: string): string {
	return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}\x1b[39m`;
}

/** 进度条/告警配色：天青 / 橘黄 / 胭脂红。 */
const TONE_RGB: Record<Tone, readonly [number, number, number]> = {
	ok: [135, 206, 235], // 天青
	warn: [230, 150, 60], // 橘黄
	danger: [199, 44, 72], // 胭脂红
};

function envNamesOf(id: ProviderId): string[] {
	return [...(MANIFESTS[id].requiresEnv ?? []), ...(MANIFESTS[id].optionalEnv ?? [])];
}

function clearHealthForEnv(name: string): void {
	for (const id of PROVIDER_IDS) {
		if (envNamesOf(id).includes(name)) engineHealth.resetProvider(id);
	}
}

/** 读文件 → 变换 → 原子写；失败返回错误文案，成功返回 undefined。 */
function updateKeyFile(transform: (text: string) => string): string | undefined {
	const path = resolveKeyFilePath();
	try {
		writeKeyFileAtomic(path, transform(readKeyFile(path).text));
		return undefined;
	} catch (error) {
		return `写入 ${path} 失败：${error instanceof Error ? error.message : String(error)}`;
	}
}

/** 写 key 文件并立即生效；返回一行状态文案。导出以便单测。 */
export function saveKeyToFile(id: ProviderId, envName: string, value: string): string {
	const check = sanitizeKey(value);
	if (!check.ok) return `未保存：${check.reason}`;
	const error = updateKeyFile((text) => setKeyInText(text, envName, check.value));
	if (error) return error;
	applyKeyToEnv(envName, check.value);
	clearHealthForEnv(envName);
	const optional = (MANIFESTS[id].optionalEnv ?? []).includes(envName) ? "（可选）" : "";
	return `✅ ${envName} 已保存${optional}（本次会话生效）`;
}

/** 紧凑 key 状态：✅ 掩码·来源 / ❌ 未配置 / ⚠ 可选未配。 */
function keyStatusOf(id: ProviderId): string {
	const required = MANIFESTS[id].requiresEnv ?? [];
	const optional = MANIFESTS[id].optionalEnv ?? [];
	const names = [...required, ...optional];
	if (names.length === 0) return "无需 key";
	const configuredName = names.find((name) => keySource(name) !== "none");
	if (configuredName) {
		const source = keySource(configuredName) === "file" ? "文件" : "环境";
		return `✅ ${maskKey(process.env[configuredName] ?? "")} · ${source}`;
	}
	return required.length > 0 ? "❌ 未配置" : "⚠ 可选未配";
}

function buildConfigRows(prev: Record<string, UsageSnapshotEntry>, now: number): ConfigRow[] {
	const configured = new Set(configuredProviders());
	return PROVIDER_IDS.map((id) => {
		const at = prev[id]?.at;
		const stat = readSessionStat(id);
		return {
			id,
			label: MANIFESTS[id].label ?? id,
			keyStatus: keyStatusOf(id),
			session: `search ${stat.search} · fetch ${stat.fetch}`,
			updated: at ? formatAgo(now - at) : "—",
			...(configured.has(id) ? {} : { docsUrl: MANIFESTS[id].docsUrl }),
		};
	});
}

async function readingFor(id: ProviderId, now: number): Promise<UsageReading | undefined> {
	const api = MANIFESTS[id].usageApi;
	if (api?.kind === "cost-ledger") {
		const spent = spentThisMonth(id, now);
		const allowance = api.allowance;
		return {
			providerId: id,
			at: now,
			source: "local",
			unit: allowance?.unit ?? "USD",
			used: spent,
			...(allowance ? { total: allowance.total, remaining: allowance.total - spent } : {}),
		};
	}
	// 统一批次时间戳：所有引擎的 at 都用同一次 now（否则「更新」列会因网络快慢差 1 秒）
	return queryUsage(id, MANIFESTS[id], { now: () => now });
}

/** 打开合并面板：先出配置 + 逐引擎加载态，再异步逐引擎补用量。返回 close/refresh。 */
async function showMerged(ctx: ExtensionCommandContext): Promise<PanelAction> {
	const path = resolveUsageFilePath();
	const prev = readUsageSnapshot(path);
	let usageLines: UsageViewLine[] = [
		{ text: "" },
		{ text: "  用量  加载中 …", muted: true },
		{ text: "" },
	];
	let selected = 0;
	let statusMsg = "";

	const configLines = (editor?: { index: number; text: string }): UsageViewLine[] =>
		buildConfigView(buildConfigRows(prev.providers, Date.now()), selected, editor);

	return ctx.ui.custom<PanelAction>(
		(tui, theme, keybindings, done) => {
			let top = 0;
			let closed = false;
			let editing = false;
			let editingEnv = "";
			let editingProvider: ProviderId | undefined;
			const keyInput = new Input({ prompt: "  API key  > " });
			keyInput.onSubmit = (value) => {
				if (!editingProvider || !editingEnv) return;
				const msg = saveKeyToFile(editingProvider, editingEnv, value);
				statusMsg = msg;
				if (msg.startsWith("✅")) {
					editing = false;
					editingEnv = "";
					editingProvider = undefined;
					keyInput.setValue("");
				}
				tui.requestRender();
			};
			keyInput.onEscape = () => {
				editing = false;
				editingEnv = "";
				editingProvider = undefined;
				keyInput.setValue("");
				statusMsg = "已取消编辑";
				tui.requestRender();
			};
			const viewport = (): number => Math.max(1, tui.terminal.rows - 2);
			const maxTop = (): number => Math.max(0, usageLines.length + configLines().length - viewport());
			const clampTop = (): void => {
				top = Math.min(Math.max(0, top), maxTop());
			};
			const style: FrameStyle = {
				border: (text) => theme.fg("dim", text),
				title: (text) => theme.fg("accent", text),
				muted: (text) => theme.fg("muted", text),
				tone: (tone, text) => fgRgb(TONE_RGB[tone], text),
				header: (text) => fgRgb(ORANGE, text),
				beige: (text) => fgRgb(BEIGE, text),
			};

			// 后台取数：每引擎先显示「加载中」，逐引擎完成即刷新；失败行标 `!`（不阻塞开窗）
			void (async () => {
				const now = Date.now();
				const configured = new Set(configuredProviders());
				const rows: UsageRow[] = PROVIDER_IDS.map((id) => ({
					id,
					label: MANIFESTS[id].label ?? id,
					configured: configured.has(id),
					loading: true,
				}));
				usageLines = buildUsageView(rows, now);
				if (!closed) tui.requestRender();
				const providers: Record<string, UsageSnapshotEntry> = { ...prev.providers };
				await Promise.all(
					PROVIDER_IDS.map(async (id, index) => {
						const gate = engineHealth.gateFor(id);
						let live: UsageReading | undefined;
						try {
							live = await readingFor(id, now);
						} catch {
							live = undefined;
						}
						const prevEntry = prev.providers[id];
						const row = rows[index] as UsageRow;
						row.loading = false;
						if (gate) row.cooldownMs = gate.remainingMs;
						if (live) {
							const { providerId: _pid, stale: _stale, ...entry } = live;
							row.consumed = prevEntry && monthKey(prevEntry.at) === monthKey(now) ? computeConsumed(prevEntry, entry) : undefined;
							providers[id] = entry;
							row.reading = live;
						} else if (prevEntry) {
							row.reading = { providerId: id, ...prevEntry, stale: true };
						} else {
							row.failed = true;
						}
						if (!closed) {
							usageLines = buildUsageView(rows, now);
							tui.requestRender();
						}
					}),
				);
				try {
					writeUsageSnapshotAtomic(path, { schema: 1, providers, cost: toCostMap() });
				} catch {
					// 写快照失败不挡查看
				}
			})();

			let panelFocused = false;
			const panel = {
				get focused(): boolean {
					return panelFocused;
				},
				set focused(value: boolean) {
					panelFocused = value;
				},
				render(width: number): string[] {
					clampTop();
					const inner = Math.min(INNER_WIDTH, Math.max(1, width - FRAME_EXTRA));
					keyInput.focused = panelFocused && editing;
					const content: UsageViewLine[] = [];
					if (statusMsg) content.push({ text: `  ${statusMsg}` }, { text: "" });
					const editor = editing
						? { index: selected, text: keyInput.render(CONFIG_KEY_WIDTH)[0] ?? "" }
						: undefined;
					content.push(...configLines(editor), ...usageLines);
					return frameUsagePanel(
						content,
						{ inner, title: TITLE, hint: editing ? "输入 API key · Enter 保存 · Esc 取消" : HINT, top, viewport: viewport() },
						style,
					);
				},
				handleInput(data: string): void {
					if (editing) {
						keyInput.handleInput(data);
						return;
					}
					if (data === "r") {
						closed = true;
						return done({ kind: "refresh" });
					}
					if (keybindings.matches(data, "tui.select.cancel") || data === "q") {
						closed = true;
						return done({ kind: "close" });
					}
					if (keybindings.matches(data, "tui.select.up")) {
						selected = (selected - 1 + PROVIDER_IDS.length) % PROVIDER_IDS.length;
						return void tui.requestRender();
					}
					if (keybindings.matches(data, "tui.select.down")) {
						selected = (selected + 1) % PROVIDER_IDS.length;
						return void tui.requestRender();
					}
					if (data === "\r" || data === "\n") {
						const id = PROVIDER_IDS[selected] as ProviderId;
						const envName = envNamesOf(id)[0];
						if (!envName) {
							statusMsg = `${MANIFESTS[id].label ?? id} 无需 key`;
							tui.requestRender();
							return;
						}
						editing = true;
						top = 0;
						editingProvider = id;
						editingEnv = envName;
						statusMsg = "";
						keyInput.setValue("");
						return void tui.requestRender();
					}
					let moved = false;
					if (data === "g") {
						top = 0;
						moved = true;
					} else if (data === "G") {
						top = maxTop();
						moved = true;
					} else if (keybindings.matches(data, "tui.select.pageUp")) {
						top -= viewport();
						moved = true;
					} else if (keybindings.matches(data, "tui.select.pageDown")) {
						top += viewport();
						moved = true;
					}
					if (moved) {
						clampTop();
						tui.requestRender();
					}
				},
				invalidate(): void {},
			};
			return panel;
		},
		{ overlay: true },
	);
}

async function openWebAccessPanel(ctx: ExtensionCommandContext): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("请在 pi 的 TUI 模式里使用 /web-access 或 alt+w 打开配置与用量面板。", "info");
		return;
	}
	for (;;) {
		const action = await showMerged(ctx);
		if (action.kind === "close") return;
		// refresh：重新打开面板并重新加载用量。
	}
}

export function registerWebAccess(pi: ExtensionAPI): void {
	pi.registerCommand("web-access", {
		description: "配置引擎 API key 与查看用量/额度（一个弹窗）",
		handler: async (_args, ctx) => openWebAccessPanel(ctx),
	});
	pi.registerShortcut("alt+w", {
		description: "web 访问配置与用量",
		handler: (ctx) => openWebAccessPanel(ctx as ExtensionCommandContext),
	});
}
