# 02: 合并为 `/web-access` 单弹窗（异步加载 + 两段布局）

**What to build:** 只注册命令 `/web-access`，打开一个浮层：上半配置段（每引擎：名称、key 配置状态、本会话 `search N · fetch M`、数据更新时间、`docsUrl`（未配置时单独一行）），下半用量段（每引擎两行：名称·状态·自上次消耗·更新；额度进度条 `▰▱` + 已用/总额，或余额/已用）。**打开即渲染**：先显示配置段 + 用量「加载中」，后台并行取额度，完成后 `requestRender` 刷新；失败标 `!`。

**Blocked by:** 01

**Status:** done

- [x] `registerWebAccess`（`/web-access`）新增；`extensions/web-access.ts` 注册它。
- [x] 打开即渲染配置段 + 用量加载态；后台并行取数后 `requestRender`；不阻塞开窗。
- [x] 上半配置段：名称 / key 状态（掩码+来源）/ 本会话 search·fetch / 更新时间 / 未配置时 docsUrl。
- [x] 下半用量段两行式；进度条 `▰▱`、按比例上色、无 total 显示余额/已用；自上次由 computeConsumed 算。
- [x] 删除 `/web-access-usage`（被合并面板取代）。
- [x] 移除旧 `/web-access-keys` 注册 —— 待工单 03 的内联编辑上线后。
