/**
 * 适配器注册表 —— 新增引擎时的第二个（也是最后一个）新增点，另一个是 manifest。
 *
 * 这里存在一次不可避免的类型窄化：`compile` 产出的是 `Record<string, unknown>`
 * （它不该认识任何引擎），而每个适配器要吃自己的具体类型。
 *
 * 这层一致性由 `SEARCH_NATIVE_KEYS` / `FETCH_NATIVE_KEYS` + `test/contract/native-keys.test.ts`
 * 双向断言：manifest 里 `fields.*.native` / `dateWindow.*` 的字段名与适配器期望键
 * 必须一致。改错会立刻红灯，而不是让参数静默变成 `undefined`。
 */

import type { ProviderId } from "../contract/capabilities/types.ts";
import { searchWithDeepSeek, type DeepSeekNative } from "./deepseek.search.ts";
import { searchWithExa, type ExaNative } from "./exa.search.ts";
import { searchWithKeenable, type KeenableNative } from "./keenable.search.ts";
import { searchWithTavily, type TavilyNative } from "./tavily.search.ts";
import { fetchWithDeepSeek, type DeepSeekFetchNative } from "./deepseek.fetch.ts";
import { fetchWithExa, type ExaFetchNative } from "./exa.fetch.ts";
import { fetchWithKeenable, type KeenableFetchNative } from "./keenable.fetch.ts";
import { fetchWithTavily, type TavilyFetchNative } from "./tavily.fetch.ts";
import type { AdapterCall, AdapterResult, FetchAdapterCall } from "./types.ts";

export const ADAPTERS: Record<ProviderId, AdapterCall> = {
	deepseek: (native, ctx) => searchWithDeepSeek(native as unknown as DeepSeekNative, ctx),
	exa: (native, ctx) => searchWithExa(native as unknown as ExaNative, ctx),
	keenable: (native, ctx) => searchWithKeenable(native as unknown as KeenableNative, ctx),
	tavily: (native, ctx) => searchWithTavily(native as unknown as TavilyNative, ctx),
};

/**
 * 每个搜索适配器**实际读取**的原生参数键。
 *
 * 这是"manifest 的 native 字段名 ↔ 适配器期望键"唯一可执行的约束：
 * manifest 里改错一个名字不会报错，只会让该参数变成 `undefined`（静默失效）。
 * `test/contract/native-keys.test.ts` 断言 compile 的产出经过收敛后 ⊆ 这里，
 * 因此改名会立刻让测试失败，而不是等到某个查询悄悄失效。
 */
export const SEARCH_NATIVE_KEYS: Record<ProviderId, readonly string[]> = {
	deepseek: ["query", "count"],
	exa: ["query", "count", "includeDomains", "excludeDomains", "startPublishedDate", "endPublishedDate"],
	keenable: ["query", "count", "site", "excludeDomains", "publishedAfter", "publishedBefore"],
	tavily: [
		"query",
		"count",
		"includeDomains",
		"excludeDomains",
		"startDate",
		"endDate",
		"includePublishedDate",
		"filterByPublishedDate",
	],
};

export type { AdapterCall, AdapterResult };

/* ============================================================================
 * 抓取适配器注册表 + 各家的期望键
 * ---------------------------------------------------------------------------
 * 与搜索的 ADAPTERS 分开：调用签名不同（搜索返回 RawHit[]，抓取返回 per-URL 的
 * FetchAdapterOutcome），混在一张表里只会让类型更含糊。
 * ========================================================================== */

export const ADAPTERS_FETCH: Record<ProviderId, FetchAdapterCall> = {
	deepseek: (native, urls, ctx) => fetchWithDeepSeek(native as unknown as DeepSeekFetchNative, urls, ctx),
	exa: (native, urls, ctx) => fetchWithExa(native as unknown as ExaFetchNative, urls, ctx),
	keenable: (native, urls, ctx) => fetchWithKeenable(native as unknown as KeenableFetchNative, urls, ctx),
	tavily: (native, urls, ctx) => fetchWithTavily(native as unknown as TavilyFetchNative, urls, ctx),
};

/** 每个抓取适配器实际读取的原生参数键（同 SEARCH_NATIVE_KEYS 的用途）。 */
export const FETCH_NATIVE_KEYS: Record<ProviderId, readonly string[]> = {
	deepseek: [],
	exa: ["maxChars"],
	keenable: ["maxChars"],
	tavily: [],
};

export type { FetchAdapterCall };
