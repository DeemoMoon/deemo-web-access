# 额度/用量来源：有权威 API 用 API，没有才用本地逐调用估算

各引擎「额度/用量」的可获得性不同，读法不能一刀切。判据：**若引擎提供权威的用量/余额查询 API，优先查询它**（`Keenable` 的 `/v1/usage`、`Tavily` 的 `/usage`、`DeepSeek` 的 `/user/balance`）——它覆盖**组织全量**（所有 key / 客户端 / console），口径权威；**仅当引擎没有可用的余额 API 时**，才由适配器上报每次调用的成本、在本地账本累计，用作近似（`Exa`：只有 team-management 的 `/credits` 且需 service key，普通搜索 key 读不到，只能从搜索响应的 `costDollars` 逐调用估算）。两条来源最终都由 `usage` 的 `computeConsumed` 统一算「自上次消耗」，面板展示格式也统一。

## Considered Options

- **全部走本地逐调用上报（机制最统一）**：Exa 只能这样；但有权威 API 的引擎（Keenable/Tavily/DeepSeek）若也这么算，会**只统计经本扩展发出的调用**，漏掉别处/其它 key 的用量，偏低。
- **全部走权威 API**：口径最准，但 Exa 没有普通 key 能读的余额 API，做不到。

## Consequences

- **Exa 的「自上次消耗」只反映本扩展的调用**（偏低、状态标「估算」）；Keenable/Tavily/DeepSeek 反映组织全量（权威）。
- 新增引擎时先判断：**有权威额度 API 吗？** 有 → `usageApi: { kind: "balance" }` 并在 `usage/query.ts` 加一条查询；没有 → `usageApi: { kind: "cost-ledger" }`，让适配器上报 `AdapterResult.costUsd`。
- 面板不因此分叉：显示统一为「自上次消耗」，delta 统一由 usage 层算。
