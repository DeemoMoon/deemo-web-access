# 01: ProviderId 从 MANIFESTS 派生

**What to build:** 新增引擎不再需要改动硬编码的 `ProviderId` 联合类型——它应从能力声明注册表（`MANIFESTS`）的键派生。移除手写的引擎名联合类型，改由注册表推导；路由、编译、适配器等其余代码行为不变。这是后续两个工作流的 prefactor，让"加引擎"真正零改核心。

**Blocked by:** None (can start immediately)

**Status:** done

- [x] `ProviderId` 从 `MANIFESTS` 的键派生，不再有硬编码的引擎名联合类型。
- [x] 处理类型声明顺序，保证 `MANIFESTS` 的键与适配器注册一致，无循环类型错误。
- [x] `npm run check`（typecheck + 全量测试 + check:docs）全绿。
- [x] 无任何运行时行为变化（现有全部用例仍通过）。
