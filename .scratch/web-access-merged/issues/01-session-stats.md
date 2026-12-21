# 01: 会话计数（每引擎 search/fetch 次数）

**What to build:** 新增内存的会话计数：每引擎分别记录本次会话真正发起的 `search` 与 `fetch` 次数。路由在真正调用某引擎时 `+1`（被健康度闸门挡住、编译跳过的不算）；进程结束即清零。供合并面板的配置段显示 `search N · fetch M`。

**Blocked by:** None (can start immediately)

**Status:** done

- [x] 新增 `usage/session-stats`（纯内存，可单测）：`recordSearch(id)` / `recordFetch(id)` / `read(id)` / `reset()`。
- [x] `runSearch` 在真正调用引擎处计数；`runFetch` 在真正抓取某引擎处计数（缓存命中/被闸不计）。
- [x] 单测计数与清零；`npm run check` 全绿。