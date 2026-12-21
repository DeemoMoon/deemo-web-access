/**
 * `web_fetch` 工具在 Pi 侧的定义 —— 与 `web-search.ts` 同构：
 * 声明契约（schema/description）→ 薄适配（参数 → FetchInput）→ 交给呈现层。
 *
 * 与搜索的差别只在**编排**（阶梯 vs fan-out），不在这一层。
 * 语言边界：模型可见文本一律英文（见 web-search.ts 的 [C6]）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { DEFAULT_MAX_CHARS } from "../contract/fetch.ts";
import type { FetchPageV1 } from "../contract/fetch-display.ts";
import {
	type FetchDetails,
	renderFetchCancelled,
	renderFetchProgress,
	renderFetchResult,
} from "../present/fetch-result.ts";
import { fetchDisplayText, isFetchDetailsV1, isLegacyFetchDetails } from "../present/fetch-display.ts";
import { runFetch } from "../router/fetch.ts";
import { parseStringifiedArrays } from "./argument-coercion.ts";
import { assertSurfaceBudget } from "./surface-budget.ts";

const DESCRIPTION =
	"Read web pages by URL. Returns extracted text (Markdown or plain text), with titles and final URLs when available. Use web_search to find URLs. Failures are reported per URL. For truncated text, follow the tool's continuation hint. Request omitted pages separately.";

const PARAMS = Type.Object({
	url: Type.Optional(
		Type.String({
			description: "A single HTTP or HTTPS URL.",
		}),
	),
	urls: Type.Optional(
		Type.Array(Type.String(), {
			// 上限 10：四家里三家原生支持 20，但一次抓 10 页已经足够撑满上下文预算
			maxItems: 10,
			description: "HTTP or HTTPS URLs to read (up to 10).",
		}),
	),
	max_chars: Type.Optional(
		Type.Integer({
			minimum: 1_000,
			maximum: 200_000,
			default: DEFAULT_MAX_CHARS,
			description: `Maximum characters per page (default: ${DEFAULT_MAX_CHARS}).`,
		}),
	),
});

export function registerWebFetch(pi: ExtensionAPI): void {
	assertSurfaceBudget("web_fetch", DESCRIPTION, PARAMS);

	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch",
		description: DESCRIPTION,
		promptSnippet: "Read web pages by URL",
		promptGuidelines: [],
		parameters: PARAMS,
		annotations: { readOnlyHint: true, openWorldHint: true },

		/** 修"字符串化数组"：部分模型把 `urls` 当 JSON 字符串发。 */
		prepareArguments(args) {
			return parseStringifiedArrays(args, ["urls"]) as {
				url?: string;
				urls?: string[];
				max_chars?: number;
			};
		},

		async execute(_toolCallId, params, signal, onUpdate) {
			const startedAt = performance.now();
			const maxChars = params.max_chars ?? DEFAULT_MAX_CHARS;
			const elapsed = () => Math.max(0, performance.now() - startedAt);
			let lastPages: FetchPageV1[] = [];
			let outcome: Awaited<ReturnType<typeof runFetch>>;
			try {
				outcome = await runFetch(
					{ url: params.url, urls: params.urls, max_chars: params.max_chars },
					{
						signal,
						onProgress: (pages) => {
							lastPages = pages;
							if (!onUpdate) return;
							const details = renderFetchProgress({ maxChars, pages, elapsedMs: elapsed() });
							return onUpdate({ content: [{ type: "text", text: "Fetching web pages..." }], details });
						},
					},
				);
			} catch (error) {
				// 取消不是错误：用户按 Esc 只是取消，模型不需要重试（与 web-search 同构）
				if (error instanceof Error && error.name === "AbortError") {
					return {
						content: [{ type: "text" as const, text: "Cancelled." }],
						details: renderFetchCancelled({ maxChars, pages: lastPages, elapsedMs: elapsed() }),
					};
				}
				const message = error instanceof Error ? error.message : String(error);
				return {
					content: [{ type: "text" as const, text: `web_fetch failed: ${message}` }],
					details: {
						version: 1,
						maxChars,
						status: "failed",
						pages: [],
						degraded: [],
						elapsedMs: elapsed(),
						omitted: 0,
					} satisfies FetchDetails,
					isError: true,
				};
			}
			const rendered = renderFetchResult(outcome, { maxChars, elapsedMs: elapsed() });
			rendered.details.elapsedMs = elapsed();

			return {
				content: [{ type: "text" as const, text: rendered.content }],
				details: rendered.details,
				...(rendered.isError ? { isError: true as const } : {}),
			};
		},

		renderCall(args, theme) {
			const targets = args.urls?.length ?? (args.url ? 1 : 0);
			let text = theme.fg("toolTitle", theme.bold("web_fetch "));
			text += theme.fg("accent", args.url ?? `${targets} URL(s)`);
			if (args.max_chars !== undefined) text += " " + theme.fg("dim", `max_chars=${args.max_chars}`);
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			const fallback = () => new Text(result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n"), 0, 0);
			if (isFetchDetailsV1(result.details)) {
				const color = context.isError ? "error" : result.details.status === "running" ? "warning" : "muted";
				return new Text(theme.fg(color, fetchDisplayText(result.details, expanded)), 0, 0);
			}
			// 未知/损坏的版本数据不按 v1 猜测。
			if (result.details && typeof result.details === "object" && "version" in result.details) return fallback();
			if (result.details === undefined || result.details === null) {
				return isPartial ? new Text(theme.fg("warning", "抓取中…"), 0, 0) : fallback();
			}
			// 旧会话没有版本字段：先做结构校验，合法记录沿用原布局，损坏数据回退正文。
			if (!isLegacyFetchDetails(result.details)) return fallback();
			if (isPartial) return new Text(theme.fg("warning", "抓取中…"), 0, 0);

			const details = result.details;
			if (details.invalid) {
				return new Text(theme.fg("error", details.invalid.reason), 0, 0);
			}

			const okPages = details.pages.filter((p) => p.content !== undefined);
			// 被总预算省略的页是**成功抓到但没展示**，不能算失败（审计 W1）。
			const shown = okPages.length;
			const failed = details.pages.filter((p) => p.content === undefined && !p.omitted).length;
			const omitted = details.pages.filter((p) => p.omitted).length;
			const color = context.isError ? "error" : "success";
			let text = theme.fg(color, `${shown} 页 · ${details.elapsedMs}ms`);
			if (failed > 0) text += theme.fg("warning", ` · ${failed} 页失败`);
			if (omitted > 0) text += theme.fg("dim", ` · 省略 ${omitted}`);

			for (const page of (expanded ? okPages : okPages.slice(0, 3))) {
				text += `\n${theme.fg("muted", page.title ?? page.url)}`;
				text += `\n  ${theme.fg("dim", page.finalUrl ?? page.url)}`;
				text += theme.fg("dim", ` · ${page.content?.length ?? 0} 字符${page.cached ? " · 缓存" : ""}`);
			}
			if (details.degraded.length > 0) {
				text += `\n${theme.fg("warning", `降级：${details.degraded.join("；")}`)}`;
			}
			return new Text(text, 0, 0);
		},
	});
}
