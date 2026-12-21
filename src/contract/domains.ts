/**
 * 域名的解析与匹配 —— 契约层的公共基础设施。
 *
 * 原本内联在路由层（`router/search.ts` 的前身），上移至契约层，原因：域名归一化是**跨引擎语义**，
 * 不是某一家适配器的私有知识。适配器只负责把已经归一化好的值塞进上游字段。
 *
 * 保留路径是必须的：Keenable 的 `site` 原生支持 `"github.com/microsoft"` 这种
 * 站点内路径限定，Exa 同样支持。如果这里把路径悄悄丢掉，
 * `include_domains: ["github.com/microsoft"]` 会退化成「整个 github.com」——
 * 用户拿到 n8n/elasticsearch 的仓库而以为限定生效了。宁可不支持，也不能静默降级。
 */

export interface DomainSpec {
	host: string;
	path: string | null;
}

/**
 * 解析用户/模型给出的域名或站点路径。
 *
 * 容忍的输入形态：`https://github.com/microsoft`、`github.com/microsoft/`、
 * `GitHub.com`、`github.com#readme`。不接受带端口以外非法字符的主机名。
 */
export function parseDomain(raw: string): DomainSpec | null {
	let value = raw.trim().toLowerCase();
	if (!value) return null;
	value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
	value = value.split("#")[0] ?? value;
	value = value.split("?")[0] ?? value;

	const slash = value.indexOf("/");
	let host = slash === -1 ? value : value.slice(0, slash);
	const path = slash === -1 ? "" : (value.slice(slash) ?? "").replace(/\/+$/, "");
	host = host.replace(/^www\./, "").replace(/\.+$/, "");

	if (!host || !/^[a-z0-9.*-]+$/.test(host)) return null;
	return { host, path: path || null };
}

/** 序列化回 `host` 或 `host/path`（用于下推给支持路径的引擎）。 */
export function serializeDomain(spec: DomainSpec): string {
	return spec.path ? `${spec.host}${spec.path}` : spec.host;
}

/** 批量解析并去重（保持输入顺序）。 */
export function parseDomains(list: readonly string[] | undefined): DomainSpec[] {
	if (!list) return [];
	const seen = new Set<string>();
	const out: DomainSpec[] = [];
	for (const item of list) {
		const spec = parseDomain(item);
		if (!spec) continue;
		const key = serializeDomain(spec);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(spec);
	}
	return out;
}

/**
 * 批量解析，并**记录被丢弃的原始值**。
 *
 * 为什么需要：`include_domains: ["not a domain"]` 会被 `parseDomain` 丢弃，于是
 * 搜索在"没有限定"的情况下继续跑 —— 用户以为限定了，模型看到的却是全站结果。
 * 调用方应据此拒绝本次请求，而不是静默降级。
 */
export function parseDomainsTracked(list: readonly string[] | undefined): {
	specs: DomainSpec[];
	dropped: string[];
} {
	if (!list) return { specs: [], dropped: [] };
	const seen = new Set<string>();
	const specs: DomainSpec[] = [];
	const dropped: string[] = [];
	for (const item of list) {
		const spec = parseDomain(item);
		if (!spec) {
			dropped.push(item);
			continue;
		}
		const key = serializeDomain(spec);
		if (seen.has(key)) continue;
		seen.add(key);
		specs.push(spec);
	}
	return { specs, dropped };
}

/**
 * 判断 URL 是否命中某个域名/路径限定（host 含子域，path 按路径前缀）。
 *
 * 用途：引擎只支持更窄的限定（或完全不支持）时，在**融合之前**对每条结果做后置过滤。
 * 必须按引擎分桶过滤，否则站外结果会通过 RRF 的"多引擎共识"被顶到高位。
 */
export function matchesDomain(urlString: string, spec: DomainSpec): boolean {
	let url: URL;
	try {
		url = new URL(urlString);
	} catch {
		return false;
	}
	const host = url.hostname.toLowerCase().replace(/^www\./, "");

	// `*.a.com` 只匹配子域（`x.a.com`），不匹配 `a.com` 本身
	if (spec.host.startsWith("*.")) {
		const base = spec.host.slice(2);
		if (!host.endsWith(`.${base}`)) return false;
	} else if (host !== spec.host && !host.endsWith(`.${spec.host}`)) {
		return false;
	}
	if (!spec.path) return true;
	const pathname = url.pathname.toLowerCase();
	const want = spec.path.toLowerCase();
	return pathname === want || pathname.startsWith(`${want}/`);
}
