/**
 * 融合：把多家的 `Hit[]` 合并成一份排序结果。
 *
 * 只用**排名**做融合（加权 RRF，k=60），不使用任何原始分 —— 各家的 score 量纲
 * 不同（Tavily relevance 0–1、DeepSeek rerank 0–3、Exa 语义分、Keenable 相似度），
 * 混用会把"某家分普遍偏高"变成系统性偏置。这条约束在类型层也成立：`Hit` 上没有 score。
 *
 * 纯函数，可离线单测。
 */

import type { Hit } from "./types.ts";

/** RRF 的平滑常数。60 是文献与多个实现的默认值（对头部结果不敏感、对长尾有抑制）。 */
const RRF_K = 60;

/**
 * 去重身份键：忽略 scheme / www / 端口 / fragment / 尾斜杠，其余保持原样。
 *
 * 刻意**不**做的三件事（都会造成错误合并）：
 *   - 不剥 query string：`?v=1` 与 `?v=2` 是不同页面
 *   - 不折叠 ccTLD：`example.com` 与 `example.co.uk` 是不同站点
 *   - 不模糊匹配标题：不同页面同名（如 "Documentation"）非常常见
 */
export function urlIdentityKey(raw: string): string | null {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	const host = url.hostname.toLowerCase().replace(/^www\./, "");
	const path = url.pathname.replace(/\/+$/, "") || "/";
	return `${host}${path}${url.search}`;
}


/**
 * 标题去重：同一站点上"几乎同名"的页面只保留排名最高的一个。
 *
 * 为什么需要：4 家并行时，同一页面的 AMP/mobile/ccTLD 镜像会拿到不同 URL，
 * 于是绕过 URL 去重，占掉多个名次。实测单次 Keenable 结果里就有 2/3 同站。
 *
 * 三条判据全部来自 free-search-mcp 的 `dedup_by_title`（阈值 92 / rapidfuzz
 * `token_set_ratio`），其中**数字串守卫**是关键：
 *   - 同 host（不同 host 视为不同报道，例如同一新闻被多家转载）
 *   - **两边都有数字且不相同 → 不合并**（`Python 3.13` vs `3.12`、`v1` vs `v2`）
 *   - 词集相似度 ≥ 92（0–100）
 *
 * 不做"模糊匹配任意标题"：不同 host 的同名页（"Documentation"）非常常见，
 * 合并它们会直接吞掉正确结果。
 */
const DEDUP_RATIO = 92;
/**
 * 桶内模糊扫描上限。同 host 结果极端多时，逐条两两 tokenSetRatio（内含 O(L²) 的 LCS）
 * 是 O(桶²)。这里封顶：每条只和桶内**最近** 64 条已保留项做模糊比较，把每桶成本
 * 降到 O(桶·64·L²)。完全同名走下面的精确集合（不受此限，一定去重），所以封顶只影响
 * “同 host 且近似但不完全相同、且相隔 >64 条”这一极端情形——那时按“尽力去重”处理。
 */
const DEDUP_SCAN_LIMIT = 64;

/** 取规范化 host（小写、去 www）。 */
function canonicalHost(url: string): string {
	try {
		return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
	} catch {
		return "";
	}
}

/** 所有数字串（仿 Python `re.findall(r"\d+")`）。 */
function digitRuns(text: string): string[] {
	return text.match(/\d+/g) ?? [];
}

/** 最长公共子序列长度（标题很短，O(n·m) 足够）。 */
function lcsLength(a: string, b: string): number {
	if (!a.length || !b.length) return 0;
	let prev = new Array<number>(b.length + 1).fill(0);
	let cur = new Array<number>(b.length + 1).fill(0);
	for (let i = 1; i <= a.length; i++) {
		for (let j = 1; j <= b.length; j++) {
			cur[j] = a[i - 1] === b[j - 1] ? (prev[j - 1] as number) + 1 : Math.max(prev[j] as number, cur[j - 1] as number);
		}
		[prev, cur] = [cur, prev];
	}
	return prev[b.length] as number;
}

/** Indel 距离 = |a| + |b| - 2·LCS（插入+删除次数）。 */
function indelDistance(a: string, b: string): number {
	return a.length + b.length - 2 * lcsLength(a, b);
}

/**
 * rapidfuzz `fuzz.token_set_ratio` 的等价实现（0–100）。
 *
 * 语义：按空白切词、排序去重后，用"交集 + 各自差集"构造两个集合串，
 * 取三者两两相似度的最大值。比 Jaccard 更宽容词序与重复。
 */
export function tokenSetRatio(a: string, b: string): number {
	if (!a || !b) return 0;

	const split = (text: string): string[] => {
		const tokens = text.split(/\s+/).filter(Boolean);
		return [...new Set(tokens)].sort();
	};
	const norm = (distance: number, lengthSum: number): number =>
		lengthSum === 0 ? 100 : 100 * (1 - distance / lengthSum);

	const ta = split(a);
	const tb = split(b);
	const inter = ta.filter((t) => tb.includes(t));
	const diffAb = ta.filter((t) => !tb.includes(t));
	const diffBa = tb.filter((t) => !ta.includes(t));

	if (inter.length > 0 && (diffAb.length === 0 || diffBa.length === 0)) return 100;

	const ab = diffAb.join(" ");
	const ba = diffBa.join(" ");
	const sectLength = inter.join(" ").length;
	const sep = sectLength > 0 ? 1 : 0;
	const sectAbLength = sectLength + sep + ab.length;
	const sectBaLength = sectLength + sep + ba.length;

	const result = norm(indelDistance(ab, ba), sectAbLength + sectBaLength);
	if (sectLength === 0) return result;

	const sectAbRatio = norm(sep + ab.length, sectLength + sectAbLength);
	const sectBaRatio = norm(sep + ba.length, sectLength + sectBaLength);
	return Math.max(result, sectAbRatio, sectBaRatio);
}

/** 按上面的三条判据做标题去重（保留先出现者，即排名更高者）。 */
export function dedupByTitle<T extends { url: string; title: string }>(items: readonly T[]): T[] {
	const keep: T[] = [];
	// 按 host 分桶：判据里本来就要求同 host 才比较，先分桶把比较量从 O(n²) 降到
	// O(Σ 桶²)。语义与全量两两比较一致（数字串守卫、token_set_ratio 阈值都没变）。
	const byHost = new Map<string, Array<{ digits: string[]; title: string }>>();
	// 每个 host 的**精确标题**集合：完全同名（tokenSetRatio=100 的特例）O(1) 命中，
	// 不受模糊扫描上限影响——保证“完全重复”在任何规模下都一定被去掉。
	const exactTitles = new Map<string, Set<string>>();

	for (const item of items) {
		const title = item.title.toLowerCase().trim();

		if (!title) {
			// 空标题不参与比较，但也不丢弃
			keep.push(item);
			continue;
		}

		const host = canonicalHost(item.url);
		const digits = digitRuns(title);
		const bucket = byHost.get(host) ?? [];
		let exact = exactTitles.get(host);
		if (!exact) {
			exact = new Set();
			exactTitles.set(host, exact);
		}

		let duplicate = exact.has(title);
		if (!duplicate) {
			// 模糊扫描封顶：只和桶内最近 DEDUP_SCAN_LIMIT 条已保留项比较（O(桶) 有界）。
			const start = Math.max(0, bucket.length - DEDUP_SCAN_LIMIT);
			for (let i = start; i < bucket.length; i++) {
				const key = bucket[i] as { digits: string[]; title: string };
				// 数字串守卫：两边都有数字且不同 → 视为不同页面
				const bothHaveDigits = digits.length > 0 && key.digits.length > 0;
				if (bothHaveDigits && digits.join(",") !== key.digits.join(",")) continue;
				if (tokenSetRatio(title, key.title) >= DEDUP_RATIO) {
					duplicate = true;
					break;
				}
			}
		}

		if (!duplicate) {
			keep.push(item);
			bucket.push({ digits, title });
			byHost.set(host, bucket);
			exact.add(title);
		}
	}

	return keep;
}

/**
 * 加权 RRF 融合。
 *
 * @param buckets 每个引擎一个桶，桶内顺序即该引擎的排名（已由适配器/归一化保持）
 * @param opts.weights 引擎权重（默认 1）；调用方可按"原生索引该类别"加权
 */
export function fuseHits(
	buckets: ReadonlyArray<{ engine: string; hits: readonly Hit[] }>,
	opts: { limit: number; k?: number; weights?: Record<string, number> } = { limit: 10 },
): Hit[] {
	const k = opts.k ?? RRF_K;
	const scores = new Map<string, number>();
	const merged = new Map<string, Hit>();
	const firstSeen = new Map<string, number>();
	let order = 0;

	for (const bucket of buckets) {
		const weight = opts.weights?.[bucket.engine] ?? 1;
		bucket.hits.forEach((hit, index) => {
			const key = urlIdentityKey(hit.url);
			if (!key) return;
			const rank = index + 1;

			scores.set(key, (scores.get(key) ?? 0) + weight / (k + rank));

			const existing = merged.get(key);
			if (!existing) {
				merged.set(key, { ...hit, engines: [...hit.engines] });
				firstSeen.set(key, order++);
				return;
			}

			// 同一 URL 被多家命中：保留信息量更大的字段，并累积共识信号
			for (const engine of hit.engines) {
				if (!existing.engines.includes(engine)) existing.engines.push(engine);
			}
			if (!existing.snippet && hit.snippet) existing.snippet = hit.snippet;
			else if (hit.snippet && existing.snippet && hit.snippet.length > existing.snippet.length) {
				existing.snippet = hit.snippet;
			}
			// 日期与可信度必须一起搬：只搬日期会让 Hit 出现"有日期但没有来源"，
			// 而下游的时间兜底正是靠 publishedAtSource 判可信度。
			// 另外允许 structured 覆盖 estimated —— 否则"先入桶的估计值"会盖掉"事实"。
			if (hit.publishedAt) {
				const incomingStructured = hit.publishedAtSource === "structured";
				const existingStructured = existing.publishedAtSource === "structured";
				if (!existing.publishedAt || (incomingStructured && !existingStructured)) {
					existing.publishedAt = hit.publishedAt;
					if (hit.publishedAtSource) existing.publishedAtSource = hit.publishedAtSource;
				}
			}
		});
	}

	const ordered = [...merged.entries()]
		.sort((a, b) => {
			const diff = (scores.get(b[0]) ?? 0) - (scores.get(a[0]) ?? 0);
			// 分数相同时按首次出现顺序，保证结果稳定可复现
			return diff !== 0 ? diff : (firstSeen.get(a[0]) ?? 0) - (firstSeen.get(b[0]) ?? 0);
		})
		.map(([, hit]) => hit);

	// 去重必须在切 `limit` **之前**：否则 top-N 内的重复会把结果条数挤少
	return dedupByTitle(ordered).slice(0, opts.limit);
}
