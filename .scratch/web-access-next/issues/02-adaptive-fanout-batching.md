# 02: 自适应 fan-out —— 结果判据 + 首批分级

**What to build:** 搜索不再一次性并行所有主引擎。引入确定性的"结果不足"判据（去重后命中数 < 阈值，默认 5；或 来源引擎数 < 2），并让首批只按成本档（`costTier` 升序）起 2–3 家主引擎并行 fan-out。首批仍受整体 deadline 约束。可观察：常见查询的 `enginesUsed` 只先跑少数几家，而不再全量并发。

**Blocked by:** 01

**Status:** done

- [x] 首批按 `costTier` 升序取 2 家 primary 并行（`FIRST_BATCH_SIZE=2`）；批量与阈值（`MIN_HITS=5`/`MIN_ENGINES=2`）做成模块常量。
- [x] 定义并实现"结果不足"判据（`resultsSufficient`：去重命中数 + 来源引擎数）。
- [x] 首批仍受整体 deadline（8s）约束。
- [x] 用 `runSearch` + 假适配器的测试证明"首批足够时只跑少数几家、不扩展"。
- [x] 不触网（沿用 `installFetchStub`）；`npm run check` 全绿（347 tests）。
