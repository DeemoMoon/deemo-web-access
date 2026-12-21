# 04: 用量模块 + manifest.usageApi + /web-access-usage 实时面板

**What to build:** 新增能力声明可选字段 `usageApi?` 描述某引擎是否可查询额度/余额；实现 `queryUsage`（注入 fetch、短超时、并行）在打开面板时实时查询。提供 `/web-access-usage` 命令：tui 下用 `ctx.ui.custom` 可滚动表格，非 tui 回落纯文本 `notify`。每引擎两行：第一行 = 名称·配 key 状态·冷却(实时)·更新时间·来源；第二行 = 额度进度条 + 已用/总额 数字。进度条仅在能算出「已用/总额」时绘制（<70% 天青 / <90% 橘黄 / ≥90% 胭脂红），否则只报余额并标"总额不可知"；无 API 显示"不可知"，绝不假 0。本工单**不含持久化**。

**Blocked by:** 01

**Status:** done

> 注记：已接入 **DeepSeek 余额 API**（`/user/balance`）作为首个可查额度引擎；失败/无 key/无 `usageApi` 均回落“不可知”。其余引擎因暂无可用额度 API，面板显示“不可知（按账单）”。端点已按官方形态实现，建议上线时对真实环境再核一次。

- [x] `manifest` 增加可选 `usageApi?`（`UsageApiSpec`）。
- [x] `queryUsage` 实时并行查询（注入 fetch）、超时/无 API/失败回落“不可知”。
- [x] `/web-access-usage` 在 tui 用 `ctx.ui.custom` 两行式浮层；非 tui 回落 `notify`；`r` 重查。
- [x] 进度条自适应：能算才画；颜色按已用/总额；否则只报数字。
- [x] 纯函数 `buildUsageView` 各分支可单测；不触网；`npm run check` 全绿（358 tests）。
