/**
 * 注册面预算：工具定义是**每轮都要发给模型的常驻成本**。
 *
 * 为什么是"合计"而不是"单工具"：模型看到的是所有工具的 schema 之和。这里在注册时
 * 按**工具名**记账，超了**加载即抛错**（比事后 review 有效），并由
 * test/tools/surface-budget.test.ts 覆盖"幂等"、"超预算报错"和**实测体积**。
 *
 * 实测（唯一来源是那个测试；改 DESCRIPTION 后先跑 `pnpm test` 看新值，再同步文档）：
 * `web_search` 1 289 + `web_fetch` 676 = 1 965，预算 3 600。
 *
 * 记账是按名字的 Map：`/reload` 重复注册同名工具会覆盖而不是累加，因此是幂等的。
 */

export const SURFACE_BUDGET_CHARS = 3_600;

/**
 * 按**工具名**记账，而不是简单累加：Pi 的 `/reload` 可能复用同一模块图，
 * 简单累加会把同名工具重复计入预算。
 * 同名注册覆盖旧值，因此重置/热重载都是幂等的。
 */
const surfaces = new Map<string, number>();

function measure(name: string, description: string, parameters: unknown): number {
	return JSON.stringify({ name, description, parameters }).length;
}

function total(): number {
	let sum = 0;
	for (const chars of surfaces.values()) sum += chars;
	return sum;
}

/** 累加并校验；返回本次工具的体积（便于日志/诊断）。 */
export function assertSurfaceBudget(name: string, description: string, parameters: unknown): number {
	const chars = measure(name, description, parameters);
	surfaces.set(name, chars);
	const used = total();
	if (used > SURFACE_BUDGET_CHARS) {
		throw new Error(
			`tool definitions total ${used} chars, over the ${SURFACE_BUDGET_CHARS}-char budget ` +
				`(last added: ${name}, ${chars} chars). Trim a description or move syntax details into a parameter description.`,
		);
	}
	return chars;
}

/** 仅供测试：重置累加器。 */
export function resetSurfaceBudget(): void {
	surfaces.clear();
}

/** 仅供诊断：当前累计体积。 */
export function surfaceBudgetUsed(): number {
	return total();
}
