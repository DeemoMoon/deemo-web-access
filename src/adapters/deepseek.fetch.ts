/**
 * DeepSeek 抓取适配器。
 *
 * 它只支持**单条 URL**（`/v1/tools/fetch`），所以这里逐个调用；阶梯把它排在最后
 * 一级，通常走不到 —— 走到了也不会浪费（前面的级别都失败了）。
 */

import { DeepSeekError, fetchDeepSeek } from "../engines/deepseek.ts";
import { classifyDeepSeekError } from "./deepseek.search.ts";
import type { FetchAdapterOutcome, FetchedRaw } from "./types.ts";
import { classifyPageFailure, failAll } from "./types.ts";

export type DeepSeekFetchNative = Record<string, never>;

export async function fetchWithDeepSeek(
	_native: DeepSeekFetchNative,
	urls: readonly string[],
	ctx: { signal?: AbortSignal } = {},
): Promise<FetchAdapterOutcome> {
	const pages: FetchedRaw[] = [];
	const failures: FetchAdapterOutcome["failures"] = [];

	for (const url of urls) {
		try {
			const response = await fetchDeepSeek({ url, signal: ctx.signal });
			if (!response.content) {
				failures.push({ url, reason: "no content extracted", failureKind: "soft" });
				continue;
			}
			// provider 会回重定向后的地址 → url 保持请求值，finalUrl 用返回的
			const raw: FetchedRaw = { url, finalUrl: response.url || url, content: response.content };
			if (response.title) raw.title = response.title;
			pages.push(raw);
		} catch (error) {
			if (error instanceof Error && error.name === "AbortError") throw error;
			const classified = error instanceof DeepSeekError ? classifyDeepSeekError(error) : undefined;
			const reason = classified?.reason ?? (error instanceof Error ? error.message : String(error));
			const status = error instanceof DeepSeekError ? error.status : undefined;
			// 逐 URL 失败：有 HTTP 状态就按统一规则分类（404/403 不升级），否则沿用引擎分类
			const failureKind = status !== undefined ? classifyPageFailure(status) : (classified?.kind ?? "soft");
			failures.push({ url, reason, failureKind });

			// 只有引擎级问题才停止整批并记账：限流说明这家现在不能用
			if (failureKind === "rate-limit" || (failureKind === "soft" && classified?.kind === "rate-limit")) {
				const failed = failAll([url], reason, "rate-limit");
				return { pages, failures: [...failures, ...failed.failures], engineFailure: failed.engineFailure };
			}
			continue;
		}
	}

	return { pages, failures };
}
