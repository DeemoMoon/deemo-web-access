/**
 * 页面缓存（抓取专用）。
 *
 * 单独成文件的原因：`runtime.ts` 需要把 pageCache 注入路由，而 `router/fetch.ts`
 * 又依赖 runtime；把缓存留在 fetch.ts 会形成循环 import。
 */

import type { FetchedRaw } from "../adapters/types.ts";

/** 页面缓存与"缓存回取"的全文上限（设计文档 D3）。 */
export const PAGE_CACHE_MAX_CHARS = 200_000;
export const PAGE_CACHE_TTL_MS = 6 * 60 * 60_000;
/**
 * 缓存最多保留的页数。
 *
 * 不设上限的后果：单条正文可达 `PAGE_CACHE_MAX_CHARS`（200k 字符），长会话里
 * 抓过几百个 URL 就是几十 MB 常驻内存，而过期项只会"被再次访问"时才删。
 * 超出时按**最久未使用**淘汰（`get()` 命中会刷新位置）。
 */
export const PAGE_CACHE_MAX_ENTRIES = 200;
/**
 * 缓存的**总字符预算**（按 `content.length` 累加，UTF-16 下约 16MB）。
 *
 * 为什么条目数上限不够：200 条 × 200k 字符 = 40MB，而实际负载里既有 200 字的
 * 错误页也有 200k 的长文档 —— 条目数完全不能约束内存。两条约束取先触发的那条，
 * 超出时同样按最久未使用淘汰。
 *
 * 不做定时清扫（单进程、单会话，没必要为它开 timer）：过期项在 `set()` 时顺手清掉。
 */
export const PAGE_CACHE_MAX_TOTAL_CHARS = 8_000_000;

/** 页面缓存：键是 URL，存**全文**，因此"带更大 max_chars 再读"能直接命中。 */
export class PageCache {
	/**
	 * 缓存里存的是**上游按 `fetchedMaxChars` 返回的正文**，可能被上游截断。
	 * `get()` 必须比较这两个数，否则"再调一次拿全文"的承诺就是假的
	 * （审计实测：第一次 1000 字符入库，第二次要 4000 仍拿到 1000）。
	 */
	private readonly entries = new Map<
		string,
		{ page: FetchedRaw; fetchedMaxChars: number; exhausted: boolean; expiresAt: number; chars: number }
	>();
	/** 当前缓存的总字符数（与 `entries` 同步维护，避免每次 set 都遍历求和）。 */
	private totalChars = 0;
	/** 时钟注入，便于测试 TTL。 */
	private readonly now: () => number;

	constructor(now: () => number = () => Date.now()) {
		this.now = now;
	}

	/**
	 * 取缓存。只有"缓存里已经够了"才算命中：
	 *   - 上次抓取时请求的字符数 ≥ 本次需要的 → 够；
	 *   - 或者上游当时没有截断（内容本来就是全文）→ 够。
	 * 否则视为未命中，调用方会用更大的 max_chars 重抓一次并更新缓存。
	 */
	get(url: string, maxChars: number): { page: FetchedRaw; exhausted: boolean; fetchedMaxChars: number } | undefined {
		const entry = this.entries.get(url);
		if (!entry) return undefined;
		if (entry.expiresAt <= this.now()) {
			this.remove(url);
			return undefined;
		}
		// `exhausted`：这次抓取已经是该 provider 能给的上限（或本来就拿到全文）。
		// 此时请求更大的 max_chars 也拿不到更多 —— 命中，避免"永远重抓、永远不够"。
		const enough = entry.exhausted || entry.fetchedMaxChars >= maxChars || entry.page.truncated !== true;
		if (!enough) return undefined;
		// LRU：命中即刷新位置（Map 的插入顺序就是淘汰顺序）
		this.entries.delete(url);
		this.entries.set(url, entry);
		return { page: entry.page, exhausted: entry.exhausted, fetchedMaxChars: entry.fetchedMaxChars };
	}

	/** 只缓存成功且有正文的页面；失败/被拒/空内容不缓存（瞬时问题不该被放大）。 */
	set(url: string, page: FetchedRaw, fetchedMaxChars: number, exhausted: boolean, ttlMs: number = PAGE_CACHE_TTL_MS): void {
		if (!page.content) return;
		const sliced = page.content.length > PAGE_CACHE_MAX_CHARS;
		const content = sliced ? page.content.slice(0, PAGE_CACHE_MAX_CHARS) : page.content;
		// 这里是我们**自己**在截断，必须留下标记：否则 get() 的
		// `entry.page.truncated !== true` 会把残页当成全文，后续"再读"也拿不到更多。
		const stored: FetchedRaw = { ...page, content };
		if (sliced) {
			stored.truncated = true;
			// 上游没给 totalChars 且原本未截断时，切片前长度就是精确总长；
			// 原本已截断时只能保留未知（渲染成下界 N+）。
			if (stored.totalChars === undefined && page.truncated !== true) {
				stored.totalChars = page.content.length;
			}
		}
		// 已存在就先删：既把位置刷成"最新"，也避免下面的 size 判断把自己算进去
		this.remove(url);
		// 过期项顺手清掉：不然它们会占着预算把还活着的条目挤出去。
		this.sweepExpired();
		const chars = stored.content.length;
		// 两条约束取先触发的那条：条目数上限 + 总字符预算。
		while (this.entries.size >= PAGE_CACHE_MAX_ENTRIES) this.evictOldest();
		while (this.totalChars + chars > PAGE_CACHE_MAX_TOTAL_CHARS && this.entries.size > 0) this.evictOldest();
		this.entries.set(url, {
			page: stored,
			fetchedMaxChars,
			exhausted,
			expiresAt: this.now() + ttlMs,
			chars,
		});
		this.totalChars += chars;
	}

	/** 诊断/测试用：当前缓存占用的总字符数。 */
	charsInCache(): number {
		return this.totalChars;
	}

	/** 删一条并同步记账。 */
	private remove(url: string): void {
		const entry = this.entries.get(url);
		if (!entry) return;
		this.totalChars -= entry.chars;
		this.entries.delete(url);
	}

	/** 淘汰最久未使用的一条（Map 的插入序 = LRU 序）。 */
	private evictOldest(): void {
		const oldest = this.entries.keys().next();
		if (oldest.done) return;
		this.remove(oldest.value);
	}

	/** 清掉所有已过期的条目（`set()` 时调用，不开定时器）。 */
	private sweepExpired(): void {
		const now = this.now();
		for (const [url, entry] of this.entries) {
			if (entry.expiresAt <= now) this.remove(url);
		}
	}

	clear(): void {
		this.entries.clear();
		this.totalChars = 0;
	}
}

export const pageCache = new PageCache();