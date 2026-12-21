/**
 * 额度/用量的实时查询。
 *
 * 原则：**有权威查询 API 就用它（覆盖组织全量）；没有才用本地逐调用估算（Exa）**。
 * 只有显式在 `usageApi` 声明可查的引擎才发请求；失败/超时/无 key → undefined（面板显示"—"）。
 *
 *   - DeepSeek: GET /user/balance（Bearer）→ 余额
 *   - Tavily:   GET /usage（Bearer）→ plan_usage/plan_limit（或 key.usage/limit）
 *   - Keenable: GET /v1/usage?from&to（X-API-Key）→ 本月累计请求数（自上次消耗用）
 */

import type { CapabilityManifest, ProviderId } from "../contract/capabilities/types.ts";
import type { UsageReading } from "./view.ts";

/** 最小 fetch 形状，避免依赖 DOM 的 `fetch` 类型（本仓 lib 只有 ES2023）。 */
export type FetchLike = (
	url: string,
	init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export interface QueryDeps {
	fetch?: FetchLike;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 3_000;

function resolveFetch(deps: QueryDeps): FetchLike {
	return deps.fetch ?? (globalThis as unknown as { fetch: FetchLike }).fetch;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && !Number.isNaN(value) ? value : undefined;
}

/** 带超时的 GET→JSON；任何失败（非 2xx / 网络 / 超时）都返回 undefined。 */
async function fetchJson(url: string, headers: Record<string, string>, deps: QueryDeps): Promise<unknown> {
	const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const resp = await resolveFetch(deps)(url, { headers, signal: controller.signal });
		if (!resp.ok) return undefined;
		return await resp.json();
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

/** 查询某引擎的读数；无法查询/失败 → undefined。
 *
 * `manifest` 由调用方传入（而非内部查全局注册表），让本函数保持纯净、可注入
 * fake `fetch`/`env`/`now` 单测；属内部辅助 API，非对外契约。
 */
export async function queryUsage(
	id: ProviderId,
	manifest: CapabilityManifest,
	deps: QueryDeps = {},
): Promise<UsageReading | undefined> {
	const api = manifest.usageApi;
	if (!api) return undefined;
	switch (api.kind) {
		case "balance":
			return queryBalance(id, manifest, deps);
		case "cost-ledger":
			return undefined; // 成本账本不在此层查（命令层从本地账本构造）
	}
}

async function queryBalance(id: ProviderId, manifest: CapabilityManifest, deps: QueryDeps): Promise<UsageReading | undefined> {
	switch (id) {
		case "deepseek":
			return queryDeepSeekBalance(id, deps);
		case "tavily":
			return queryTavilyUsage(id, deps);
		case "keenable":
			return queryKeenable(id, manifest, deps);
		default:
			return undefined;
	}
}

async function queryDeepSeekBalance(id: ProviderId, deps: QueryDeps): Promise<UsageReading | undefined> {
	const key = (deps.env ?? process.env).DEEPSEEK_API_KEY?.trim();
	if (!key) return undefined;
	const body = (await fetchJson("https://api.deepseek.com/user/balance", { Authorization: `Bearer ${key}` }, deps)) as {
		balance_infos?: Array<{ currency?: string; total_balance?: string | number }>;
	} | undefined;
	const info = body?.balance_infos?.[0];
	const total = info?.total_balance === undefined ? undefined : Number(info.total_balance);
	if (total === undefined || Number.isNaN(total)) return undefined;
	return { providerId: id, at: (deps.now ?? Date.now)(), source: "api", unit: info?.currency ?? "CNY", remaining: total };
}

async function queryTavilyUsage(id: ProviderId, deps: QueryDeps): Promise<UsageReading | undefined> {
	const key = (deps.env ?? process.env).TAVILY_API_KEY?.trim();
	if (!key) return undefined;
	const body = (await fetchJson("https://api.tavily.com/usage", { Authorization: `Bearer ${key}` }, deps)) as {
		key?: { usage?: number; limit?: number | null };
		account?: { plan_usage?: number; plan_limit?: number | null };
	} | undefined;
	if (!body) return undefined;

	// 优先用账户套餐（有上限+已用）；账户无上限时退到按 key。
	let total = num(body.account?.plan_limit);
	let used = num(body.account?.plan_usage);
	if (total === undefined) {
		const keyTotal = num(body.key?.limit);
		const keyUsed = num(body.key?.usage);
		if (keyTotal !== undefined) {
			total = keyTotal;
			if (used === undefined) used = keyUsed;
		} else if (used === undefined) {
			used = keyUsed;
		}
	}
	if (used === undefined) return undefined;

	return {
		providerId: id,
		at: (deps.now ?? Date.now)(),
		source: "api",
		unit: "credits",
		used,
		...(total !== undefined ? { total, remaining: total - used } : {}),
	};
}

/** 本月 UTC 窗口 `YYYY-MM-01` ~ 今天。 */
function currentUtcMonthWindow(nowMs: number): { from: string; to: string } {
	const d = new Date(nowMs);
	const y = d.getUTCFullYear();
	const m = String(d.getUTCMonth() + 1).padStart(2, "0");
	const day = String(d.getUTCDate()).padStart(2, "0");
	return { from: `${y}-${m}-01`, to: `${y}-${m}-${day}` };
}

async function queryKeenable(id: ProviderId, manifest: CapabilityManifest, deps: QueryDeps): Promise<UsageReading | undefined> {
	const key = (deps.env ?? process.env).KEENABLE_API_KEY?.trim();
	if (!key) return undefined;
	const nowMs = (deps.now ?? Date.now)();
	const { from, to } = currentUtcMonthWindow(nowMs);
	const usage = (await fetchJson(
		`https://api.keenable.ai/v1/usage?from=${from}&to=${to}`,
		{ "X-API-Key": key },
		deps,
	)) as { keys?: Array<{ total?: number }> } | undefined;
	if (!usage || !Array.isArray(usage.keys)) return undefined;
	let requests = 0;
	for (const k of usage.keys) if (typeof k.total === "number") requests += k.total;
	const api = manifest.usageApi;
	const allowance = api && api.kind === "balance" ? api.allowance : undefined;
	if (allowance) {
		return {
			providerId: id,
			at: nowMs,
			source: "api",
			unit: allowance.unit,
			total: allowance.total,
			used: requests,
			remaining: allowance.total - requests,
		};
	}
	return { providerId: id, at: nowMs, source: "api", unit: "req", used: requests };
}
