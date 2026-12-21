/**
 * 引擎健康：把"限流"和"熔断"合成一件事 —— **这家现在该不该打**。
 *
 * 为什么合并：限流和熔断的对外语义完全相同（"暂时别用，原因是 X，预计 Y 后恢复"），
 * 拆成两个模块只会让路由层两处判断、两处上报。SearXNG 的 `SuspendedStatus` 与
 * free-search-mcp 的 `EngineHealth` 也是同一个东西。
 *
 * 三条从参考实现借来的规则：
 *   1. **硬错误一次上闸**（key 失效、401/403）—— 重试没有意义，只会一直失败。
 *   2. **限流按服务端说的等**（Retry-After），没有就给保守默认。
 *   3. **软错误累计后上闸**（超时/5xx/网络），一次成功即清零；反复上闸时冷却翻倍，
 *      但有上限 —— 否则一次网络抖动会让引擎永久不可用。
 *
 * 刻意的不对称（SearXNG 也这么干）：**闸门打开的引擎仍然要出现在输出里**，
 * 带上原因和剩余时间。否则模型会以为这家没参与，或反复重试同一件事。
 *
 * 状态只在进程内存里：单人、单会话、4 家引擎，没有跨进程共享的需求
 * （free-search-mcp 落盘是因为它的 `ask` 每次都是新进程）。
 */

import type { FailureKind } from "./types.ts";

interface GateState {
	/** 闸门关闭的时间点（ms）。<= now 表示可用。 */
	until: number;
	reason: string;
	/** 连续上闸次数，用于指数退避。一次成功即清零。 */
	level: number;
}

const HARD_COOLDOWN_MS = 10 * 60_000;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const SOFT_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 15 * 60_000;
/** 软错误连续多少次后上闸。1 次不上闸：偶发超时不值得牺牲一家引擎。 */
const SOFT_FAILURES_TO_GATE = 2;

export interface GateInfo {
	reason: string;
	remainingMs: number;
}

export class EngineHealth {
	private readonly gates = new Map<string, GateState>();
	private readonly softFailures = new Map<string, number>();

	/** 时钟注入：纯逻辑需要可测。 */
	private readonly now: () => number;

	constructor(now: () => number = () => Date.now()) {
		this.now = now;
	}

	/** 当前闸门信息；未上闸返回 undefined。 */
	gateFor(id: string): GateInfo | undefined {
		const state = this.gates.get(id);
		if (!state) return undefined;
		const remainingMs = state.until - this.now();
		if (remainingMs <= 0) {
			// 冷却结束：保留 level 用于下次退避，但不视为上闸
			return undefined;
		}
		return { reason: state.reason, remainingMs };
	}

	/** 一次成功：清空软错误计数与闸门。 */
	recordSuccess(id: string): void {
		this.resetProvider(id);
	}

	/**
	 * 立即清除某引擎的闸门与退避等级，**不表示"刚成功过一次"**。
	 *
	 * 用于"配置变了"的场景（例如 `/web-access` 换了 key）：新凭据不该继承旧故障
	 * 的冷却与退避。语义上与 `recordSuccess` 同效，但用独立命名避免让"成功"承担两种含义。
	 */
	resetProvider(id: string): void {
		this.softFailures.delete(id);
		this.gates.delete(id);
	}

	/**
	 * 一次失败记账。
	 *
	 * @param retryAfterMs 服务端明确要求的等待时间（429 的 Retry-After）
	 */
	recordFailure(id: string, kind: FailureKind, reason: string, retryAfterMs?: number): void {
		// 本进程缺陷（`internal`）不是上游的问题：记账只会把健康引擎拖下水。
		// 真正该做的是让它冒泡成可见错误，而不是变成一次"软失败"。
		if (kind === "internal") return;

		if (kind === "soft") {
			const count = (this.softFailures.get(id) ?? 0) + 1;
			this.softFailures.set(id, count);
			if (count < SOFT_FAILURES_TO_GATE) return;
			this.softFailures.delete(id);
			this.gate(id, reason, SOFT_COOLDOWN_MS);
			return;
		}

		if (kind === "rate-limit") {
			const wait = retryAfterMs && retryAfterMs > 0 ? retryAfterMs : RATE_LIMIT_COOLDOWN_MS;
			// 限流**不叠加指数退避**：服务端已经说了等多久，再翻倍就是"违反上游指示"。
			this.gate(id, reason, wait, false);
			return;
		}

		this.gate(id, reason, HARD_COOLDOWN_MS);
	}

	/** 仅供测试与 Pi 的 /reload 场景：重置全部状态。 */
	reset(): void {
		this.gates.clear();
		this.softFailures.clear();
	}

	private gate(id: string, reason: string, baseMs: number, useBackoff = true): void {
		const previous = this.gates.get(id);
		const level = (previous?.level ?? 0) + 1;
		// 反复上闸时翻倍，但不超过上限；限流走服务端给的等待时间，不翻倍
		const cooldown = useBackoff ? Math.min(baseMs * 2 ** (level - 1), MAX_COOLDOWN_MS) : baseMs;
		this.gates.set(id, { until: this.now() + cooldown, reason, level });
	}
}

/** 进程内单例：路由层直接用它（测试可 `new EngineHealth(() => fixedNow)`）。 */
export const engineHealth = new EngineHealth();

/** 把剩余毫秒变成一句人话（面向模型，英文）。 */
export function formatRemaining(ms: number): string {
	if (ms <= 0) return "now";
	const minutes = Math.ceil(ms / 60_000);
	if (minutes >= 2) return `${minutes}m`;
	const seconds = Math.max(1, Math.ceil(ms / 1000));
	return `${seconds}s`;
}
