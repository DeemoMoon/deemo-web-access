/**
 * 统一截止时间（搜索与抓取共用）。
 *
 * 之前 `search.ts` 与 `fetch.ts` 各有一份近乎逐字重复的实现，差别只在方法名
 * （`timedOut()` vs `expired()`）—— 两份实现迟早会分叉（审计 #24）。
 *
 * 语义：用户取消（parent abort）与超时（timer）都会 abort 下游请求，但**必须区分**：
 *   - 用户取消 → 整体中止，呈现层要说"已取消"，不是失败；
 *   - 超时     → 只影响当前批次，收尾时记 `timed-out` 并继续返回已有结果。
 */

export interface Deadline {
	signal: AbortSignal;
	/** 是否因超时触发 */
	expired: () => boolean;
	/** 是否由用户取消触发 */
	cancelledByUser: () => boolean;
	dispose: () => void;
}

export function createDeadline(parent: AbortSignal | undefined, ms: number): Deadline {
	const controller = new AbortController();
	let timedOut = false;
	let cancelledByUser = false;

	const onParentAbort = () => {
		cancelledByUser = true;
		controller.abort();
	};

	if (parent) {
		if (parent.aborted) {
			// 已经取消：必须立刻 abort 下游，否则 signal 永不触发，
			// 在飞请求会跑完并照付配额（审计实测的成本型 bug）
			cancelledByUser = true;
			controller.abort();
		} else {
			parent.addEventListener("abort", onParentAbort, { once: true });
		}
	}

	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, ms);
	(timer as unknown as { unref?: () => void }).unref?.();

	return {
		signal: controller.signal,
		expired: () => timedOut,
		cancelledByUser: () => cancelledByUser,
		dispose: () => {
			clearTimeout(timer);
			parent?.removeEventListener("abort", onParentAbort);
		},
	};
}
