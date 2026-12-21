/**
 * `/web-access` 面板视图（纯函数）：上半「配置」+ 下半「用量」。
 *
 * - 配置段每引擎一行：名称 · key 状态 · 本会话 search/fetch · 更新（可带 docsUrl）。
 * - 用量段每引擎两行：名称·状态·自上次·更新 / `额度 ▰▱ 已用/总额 单位`（无总额显示余额）。
 * - 进度条 `▰` 填充 / `▱` 空位；按 已用/总额 上色（<70% 天青 / <90% 橘黄 / ≥90% 胭脂红）。
 *
 * 本层不做 IO、不碰 ANSI；列宽用 visibleWidth。frame 层负责圆角框/上色/滚动。
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import type { ProviderId } from "../contract/capabilities/types.ts";

export interface UsageReading {
	providerId: ProviderId;
	at: number;
	source: "api" | "local";
	unit: string;
	total?: number;
	used?: number;
	remaining?: number;
	stale?: boolean;
}

export interface UsageRow {
	id: ProviderId;
	label: string;
	configured: boolean;
	cooldownMs?: number;
	reading?: UsageReading;
	consumed?: number;
	/** 额度仍在查询中（逐引擎异步加载态）。 */
	loading?: boolean;
	/** 查询失败且无历史快照（渲染时标 `!`）。 */
	failed?: boolean;
}

/** 配置段一行。 */
export interface ConfigRow {
	id: ProviderId;
	label: string;
	/** 紧凑的 key 状态，如 `✅ 已配 · 文件 ••••abcd` / `❌ 未配`。 */
	keyStatus: string;
	/** 本会话次数，如 `search 2 · fetch 1`。 */
	session: string;
	/** 数据更新时间（人话）。 */
	updated: string;
	/** 获取 key 的链接（未配置时展示）。 */
	docsUrl?: string;
}

export type Tone = "ok" | "warn" | "danger";

export interface UsageViewLine {
	text: string;
	tone?: Tone;
	muted?: boolean;
	/** 表头：橙色。 */
	header?: boolean;
	/** 进度条行：米黄色。 */
	beige?: boolean;
	/** 若存在，把该行中的此 URL 文本包成 OSC8 超链接（终端不支持时自动退化为纯文本）。 */
	url?: string;
}

export const BAR_WIDTH = 32;
const LEAD = "  ";
const GAP = "  ";
const MONEY_SYMBOL: Record<string, string> = { USD: "$", CNY: "¥" };
const KILO_UNITS = new Set(["req"]);

// 配置段列宽
const C_NAME = 10;
const C_KEY = 30;
export const CONFIG_KEY_WIDTH = C_KEY;
const C_SES = 18;
const C_UPD = 10;
// 用量段列宽
const U_NAME = 12;
const U_STATUS = 18;
const U_DELTA = 16;
const U_UPD = 12;

export function formatNumber(n: number): string {
	const rounded = Math.round(n * 100) / 100;
	return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

export function formatAgo(ms: number): string {
	if (ms < 1000) return "刚刚";
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) return `${seconds}秒前`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}分钟前`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}小时前`;
	return `${Math.floor(hours / 24)}天前`;
}

export function formatCountdown(ms: number): string {
	const seconds = Math.ceil(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	return `${Math.ceil(seconds / 60)}m`;
}

export function formatDelta(row: UsageRow): string {
	if (row.consumed === undefined || !row.reading) return "—";
	const n = row.consumed;
	const sign = n >= 0 ? "-" : "+";
	const abs = formatNumber(Math.abs(n));
	const unit = row.reading.unit;
	const symbol = MONEY_SYMBOL[unit];
	if (symbol) return `${sign}${symbol}${abs}`;
	if (unit === "req") return `${sign}${abs} 请求`;
	if (unit === "credits") return `${sign}${abs} credits`;
	return `${sign}${abs} ${unit}`;
}

function cell(text: string, width: number, right = false): string {
	const t = truncateToWidth(text, width, "…");
	const pad = Math.max(0, width - visibleWidth(t));
	return right ? " ".repeat(pad) + t : t + " ".repeat(pad);
}

function renderBar(used: number, total: number): string {
	const ratio = total > 0 ? Math.min(1, Math.max(0, used / total)) : 0;
	const filled = used > 0 ? Math.max(1, Math.round(ratio * BAR_WIDTH)) : 0;
	return "▰".repeat(filled) + "▱".repeat(BAR_WIDTH - filled);
}

/** req 类大数压成 100k，其余用 formatNumber。 */
function formatQty(n: number, unit: string): string {
	if (KILO_UNITS.has(unit) && Math.abs(n) >= 1000) {
		const k = n / 1000;
		return `${Number.isInteger(k) ? k : Math.round(k * 10) / 10}k`;
	}
	return formatNumber(n);
}

/** 按“已用/总额”选进度条颜色：<70% 天青 / <90% 橘黄 / ≥90% 胭脂红。 */
function barTone(used: number, total: number): Tone {
	const ratio = total > 0 ? used / total : 0;
	if (ratio >= 0.9) return "danger";
	if (ratio >= 0.7) return "warn";
	return "ok";
}

function statusOf(row: UsageRow): string {
	if (row.loading) return "加载中 …";
	if (row.failed) return `${row.configured ? "已配" : "未配"} · 查询失败 !`;
	const configured = row.configured ? "已配" : "未配";
	const gate = row.cooldownMs !== undefined ? `冷却 ${formatCountdown(row.cooldownMs)}` : "正常";
	const stale = row.reading?.stale ? " · 缓存" : "";
	const estimate = row.reading?.source === "local" ? " · 估算" : "";
	return `${configured} · ${gate}${stale}${estimate}`;
}

/** 配置段内的编辑替换：text 是已按 key 列宽渲染好的输入框内容。 */
export interface ConfigEditor {
	index: number;
	text: string;
}

/** 配置段：空行 / 表头 / 空行 / 每引擎一行 / 空行。 */
export function buildConfigView(rows: readonly ConfigRow[], selected?: number, editor?: ConfigEditor): UsageViewLine[] {
	const lines: UsageViewLine[] = [];
	lines.push({ text: "" });
	lines.push({
		text: `${LEAD}${cell("引擎", C_NAME)}${GAP}${cell("API key", C_KEY)}${GAP}${cell("本会话", C_SES)}${GAP}${cell("更新", C_UPD, true)}`,
		header: true,
	});
	lines.push({ text: "" });
	rows.forEach((row, i) => {
		const marker = selected === i ? "▶ " : "  ";
		const keyText = editor?.index === i ? editor.text : cell(row.keyStatus, C_KEY);
		lines.push({
			text: `${marker}${cell(row.label, C_NAME)}${GAP}${keyText}${GAP}${cell(row.session, C_SES)}${GAP}${cell(row.updated, C_UPD, true)}`,
		});
		if (row.docsUrl) lines.push({ text: `${LEAD}申请：${row.docsUrl}`, muted: true, url: row.docsUrl });
		lines.push({ text: "" });
	});
	return lines;
}

/** 用量段：空行 / 表头 / 空行 / 每引擎两行 / 空行。 */
export function buildUsageView(rows: readonly UsageRow[], now: number = Date.now()): UsageViewLine[] {
	const lines: UsageViewLine[] = [];
	lines.push({ text: "" });
	lines.push({
		text: `${LEAD}${cell("引擎", U_NAME)}${GAP}${cell("状态", U_STATUS)}${GAP}${cell("自上次消耗", U_DELTA)}${GAP}${cell("更新", U_UPD, true)}`,
		header: true,
	});
	lines.push({ text: "" });

	for (const row of rows) {
		const updated = row.reading ? formatAgo(now - row.reading.at) : "—";
		lines.push({
			text: `${LEAD}${cell(row.label, U_NAME)}${GAP}${cell(statusOf(row), U_STATUS)}${GAP}${cell(formatDelta(row), U_DELTA)}${GAP}${cell(updated, U_UPD, true)}`,
		});

		if (row.loading) {
			lines.push({ text: `${LEAD}额度  加载中 …`, muted: true });
			lines.push({ text: "" });
			continue;
		}
		if (row.failed) {
			lines.push({ text: `${LEAD}额度  ! 查询失败（无 API / 超时）`, tone: "danger" });
			lines.push({ text: "" });
			continue;
		}

		const reading = row.reading;
		if (!reading) {
			lines.push({ text: `${LEAD}额度  --（无 API）`, muted: true });
			lines.push({ text: "" });
			continue;
		}
		const unit = reading.unit;
		let used = reading.used;
		const total = reading.total;
		if (total !== undefined && used === undefined && reading.remaining !== undefined) used = total - reading.remaining;

		if (total !== undefined && used !== undefined && total > 0) {
			const bar = renderBar(used, total);
			lines.push({ text: `${LEAD}额度  ${bar} ${formatQty(used, unit)} / ${formatQty(total, unit)} ${unit}`.trimEnd(), tone: barTone(used, total) });
		} else if (reading.remaining !== undefined) {
			lines.push({ text: `${LEAD}额度  余额 ${formatQty(reading.remaining, unit)} ${unit}`.trimEnd() });
		} else if (used !== undefined) {
			lines.push({ text: `${LEAD}额度  已用 ${formatQty(used, unit)} ${unit}`.trimEnd() });
		} else {
			lines.push({ text: `${LEAD}额度  --（不可知）`, muted: true });
		}
		lines.push({ text: "" });
	}
	return lines;
}
