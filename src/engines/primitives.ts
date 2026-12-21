/**
 * 四家引擎共用的最小 HTTP/解析原语。
 *
 * 刻意只抽"没有 provider 语义"的东西：字符串/数字/对象判定、key 脱敏、
 * Retry-After 解析。payload 构造、响应 schema、错误分类仍留在各家引擎里 ——
 * 把四家 API 强行抽象成一个泛型客户端会让 provider 差异重新变成分支。
 *
 * 保留的 provider 差异（**不要**为了统一而合并）：
 *   - Keenable 的 `asString` 不 trim（保留原始 URL/正文），且有自己更宽松的
 *     Retry-After 解析（接受小数秒）；这两者留在 `keenable.ts`。
 *   - Tavily 的 `asNumberLike`（数字字符串）与递归脱敏留在 `tavily.ts`。
 */

/** provider 响应体的字符上限（防御异常超大响应；正常 API JSON 远小于此）。 */
export const PROVIDER_RESPONSE_MAX_CHARS = 20_000_000;

/** 安全地把 unknown 转成非空字符串；返回前会 trim。 */
export function asString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.trim();
	return text || undefined;
}

/** 把 unknown 转成有限数字。 */
export function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** 判断值是否为普通对象（非 null、非数组）。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 从错误文本中移除可能出现的 API key。 */
export function redactSecret(value: string, secret: string | undefined): string {
	return secret ? value.replaceAll(secret, "[redacted]") : value;
}

/** 读取 `Retry-After` 头，支持整数秒和 HTTP-date 两种格式。 */
export function retryAfterHeader(headers: Headers): number | undefined {
	const raw = headers.get("retry-after")?.trim();
	if (!raw) return undefined;

	if (/^\d+$/.test(raw)) return Math.max(0, Number(raw));

	const date = Date.parse(raw);
	if (Number.isNaN(date)) return undefined;
	return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}