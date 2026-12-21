/**
 * 结果聚合：`Lane[]` → `SearchOutcome`。
 *
 * 单独成模块的理由（借 SearXNG 的 `ResultContainer`）：**失败、降级、参与方和结果
 * 是同一种一等数据**，都在这里一次性产出。如果把它们分散到编排里各自 push，
 * 就会出现"某个分支漏记"这类静默缺陷 —— 我们已经踩过一次（`enginesUsed` 漏记
 * 0 结果的引擎）。
 *
 * 三条不变量（对应 R2/R4 与 [C4]）：
 *   - R2 `enginesUsed` = 所有 `answered`（含 0 结果）的引擎；失败/超时/被闸的不算。
 *   - R4 `degraded` 顺序稳定：按引擎 id 排序后拼接，不随并发完成顺序变化。
 *   - [C4] "全部引擎都没结果"与"有引擎失败"是两件事，由呈现层分开解释。
 */

import type { CanonicalQuery } from "../contract/canonical.ts";
import { fuseHits } from "../contract/fusion.ts";
import { renderNote } from "../contract/notes.ts";
import type { Hit } from "../contract/types.ts";
import type { Lane, PartialFailure, SearchOutcome } from "./types.ts";

export function assembleOutcome(
	canonical: CanonicalQuery,
	lanes: readonly Lane[],
	elapsedMs: number,
): SearchOutcome {
	const degraded: string[] = canonical.conflicts.map((detail) => renderNote({ code: "query-conflict", detail }));
	const partialFailures: PartialFailure[] = [];
	const enginesUsed: string[] = [];
	const buckets: Array<{ engine: string; hits: readonly Hit[] }> = [];

	// R4：稳定顺序（id 排序），而不是并发完成顺序
	for (const lane of [...lanes].sort((a, b) => a.id.localeCompare(b.id))) {
		for (const note of lane.notes) degraded.push(renderNote(note));

		switch (lane.outcome.kind) {
			case "answered": {
				enginesUsed.push(lane.id);
				if (lane.outcome.hits.length > 0) {
					buckets.push({ engine: lane.id, hits: lane.outcome.hits });
				}
				break;
			}
			case "empty": {
				// 参与了、没命中：仍算参与（R2），但不进融合桶
				enginesUsed.push(lane.id);
				break;
			}
			case "failed": {
				partialFailures.push({
					engine: lane.id,
					reason: lane.outcome.reason,
					kind: lane.outcome.failureKind,
				});
				break;
			}
			case "timed-out": {
				partialFailures.push({
					engine: lane.id,
					reason: lane.outcome.queued ? "not started before deadline (provider concurrency limit)" : "timed out",
					kind: "soft",
				});
				break;
			}
			case "benched": {
				// 被健康度闸门跳过：没有花掉一次调用，也不算失败，但要如实上报。
				// 文案已在 lane.notes 里（代码 "benched"），这里不再重复生成。
				break;
			}
		}
	}

	const hits = fuseHits(buckets, { limit: canonical.limit });

	return { hits, degraded, partialFailures, enginesUsed, elapsedMs };
}
