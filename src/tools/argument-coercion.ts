/**
 * 模型参数容错：把"字符串化的数组"还原成数组。
 *
 * 背景（参考项目 nicobailon/pi-web-access 的 tool-arguments.ts 记录了同样的问题）：部分模型会把数组
 * 参数当 JSON 字符串发，例如 `include_domains: "[\"a.com\"]"`。
 *
 * 为什么必须在这里修：Pi 在 schema 校验前会把**单值**包成单元素数组，但字符串
 * `"[\"a.com\"]"` 会被包成 `["[\"a.com\"]"]`。对我们的后果不是报错，而是
 * `parseDomain("[\"a.com\"]")` 解析失败 → 域名被丢弃 → **站点约束静默失效**。
 * 这跟我们一直在治的"静默降级"是同一类病，而且更难发现（结果看起来正常）。
 *
 * 刻意只处理"以 [ 开头"的字符串：
 *   - 普通字符串（`"a.com"`）交给 Pi 的单值包装逻辑；
 *   - 以 `[` 开头但解析失败的，**抛错**而不是吞掉 —— 让模型看到可执行的提示。
 */

export function parseStringifiedArrays(args: unknown, keys: readonly string[]): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;

	const input = args as Record<string, unknown>;
	let output: Record<string, unknown> | undefined;

	for (const key of keys) {
		const value = input[key];
		if (typeof value !== "string" || !value.trim().startsWith("[")) continue;

		let parsed: unknown;
		try {
			parsed = JSON.parse(value);
		} catch {
			throw new Error(`${key} must be an array of strings; the given value is not valid JSON`);
		}
		if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
			throw new Error(`${key} must be an array of strings; the given value is not an array of strings`);
		}

		output ??= { ...input };
		output[key] = parsed;
	}

	return output ?? args;
}
