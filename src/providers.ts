/**
 * Provider registry —— 把"某家引擎是什么"从散落的 map 收敛成一份声明。
 *
 * 背景：manifest 号称是唯一真源，但新增一家实际还要同步改
 *   `adapters/index.ts`（两套 adapter + 两套 native keys）、
 *   `router/fetch.ts`（硬编码的 LADDER）。
 * 这份 registry 把它们绑在一起，并给抓取阶梯一个可断言的来源。
 *
 * 依赖方向：registry 只 import contract/capabilities 与 adapters；router 只 import
 * registry。`adapters/index.ts` 仍是 adapter 的唯一注册点，registry 不重复实现它。
 */

import { ADAPTERS, ADAPTERS_FETCH, FETCH_NATIVE_KEYS, SEARCH_NATIVE_KEYS } from "./adapters/index.ts";
import type { AdapterCall, FetchAdapterCall } from "./adapters/types.ts";
import { MANIFESTS, PROVIDER_IDS } from "./contract/capabilities/index.ts";
import type { CapabilityManifest, ProviderId } from "./contract/capabilities/types.ts";

export interface ProviderSpec {
	id: ProviderId;
	manifest: CapabilityManifest;
	searchAdapter: AdapterCall;
	/** 没有 fetch 端点的引擎为 undefined（与 `manifest.fetch` 必须一致，见 test） */
	fetchAdapter?: FetchAdapterCall;
	searchNativeKeys: readonly string[];
	fetchNativeKeys: readonly string[];
	/**
	 * 抓取阶梯内的顺序（越小越先）。只有支持 fetch 的引擎有值。
	 * 这是**策略**而不是能力：免费/便宜/一般的顺序由它显式声明，不靠数组字面量。
	 */
	fetchPriority?: number;
}

const FETCH_PRIORITY: Partial<Record<ProviderId, number>> = {
	keenable: 0,
	tavily: 1,
	exa: 2,
	deepseek: 100,
};

export const PROVIDERS: Record<ProviderId, ProviderSpec> = Object.fromEntries(
	PROVIDER_IDS.map((id) => {
		const fetchAdapter = MANIFESTS[id].fetch ? ADAPTERS_FETCH[id] : undefined;
		const fetchPriority = FETCH_PRIORITY[id];
		return [
			id,
			{
				id,
				manifest: MANIFESTS[id],
				searchAdapter: ADAPTERS[id],
				...(fetchAdapter ? { fetchAdapter } : {}),
				...(fetchPriority !== undefined ? { fetchPriority } : {}),
				searchNativeKeys: SEARCH_NATIVE_KEYS[id],
				fetchNativeKeys: FETCH_NATIVE_KEYS[id],
			},
		];
	}),
) as Record<ProviderId, ProviderSpec>;

/**
 * 抓取阶梯：primary（按 fetchPriority）→ backup（按 fetchPriority）。
 *
 * 与 manifest.role 的一致性由 test/router/routing.test.ts 断言；这里的注释不再
 * 单方面声称测试覆盖了什么（旧注释曾与测试实际断言不符）。
 */
export const FETCH_LADDER: ProviderId[] = [...PROVIDER_IDS]
	.filter((id) => PROVIDERS[id].fetchAdapter !== undefined && PROVIDERS[id].fetchPriority !== undefined)
	.sort((a, b) => {
		const role = (id: ProviderId) => (MANIFESTS[id].role === "backup" ? 1 : 0);
		return role(a) - role(b) || (PROVIDERS[a].fetchPriority as number) - (PROVIDERS[b].fetchPriority as number);
	});
