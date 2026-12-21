AI Development Rules

1. 人工决策优先

项目采用 AI 协作开发模式。

* AI 负责技术分析、方案设计、代码实现和测试。
* AI 可以提出架构优化建议。
* 项目架构、公共接口、模块边界由人工最终决定。
* 未经人工明确批准，不得擅自改变已确认的架构和接口契约。

2. 模块边界保护

* 每个模块具有明确的职责和公开接口。
* 模块之间通过公开接口通信。
* 默认不得修改其他模块的内部实现。
* 不得为了实现当前任务而随意重构其他模块。
* 如果发现其他模块存在问题，应先提出修改建议。

3. 接口契约保护

* 已确认的接口契约视为稳定契约。
* 不得擅自修改函数签名、参数结构、返回值结构和错误类型。
* 如果现有接口无法满足新需求，必须先提交接口变更方案。
* 经过人工批准后才能实施变更。
* 破坏性变更必须说明影响范围和迁移方案。

4. 开发前先制定计划

每项任务开始前，必须说明：

1. 本次任务的目标。
2. 准备修改的文件。
3. 准备调用的模块和接口。
4. 是否涉及接口变更。
5. 是否涉及架构调整。
6. 测试方案。

如果涉及架构、公共接口或其他模块内部实现的修改，必须先等待人工批准。

5. 完成后必须验证

* 编写或更新必要的测试。
* 执行相关测试。
* 不得通过删除测试或降低测试标准来掩盖问题。
* 不得声称未实际执行的测试已经通过。
* 汇报修改的文件、测试结果和遗留问题。
* 未经批准不得顺带进行无关重构。

## Agent skills

### Issue tracker

Issues live as markdown files under `.scratch/` (local). See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical triage roles mapped to default label strings. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout. See `docs/agents/domain.md`.

## 工程护栏与工作流

- **全量检查**：`pnpm run check`（typecheck + static-check + tests + docs）；**提交前**由 `scripts/hooks/pre-commit` 自动跑（仓库需 `git config core.hooksPath scripts/hooks`）。
- **迭代期先跑定向**：`pnpm run test:one -- test/xxx.test.ts`、`pnpm run typecheck`；收尾再跑全量 `check`。
- **git 串行**：`git add/commit` 单独执行，不与文件写入/编辑并行（否则触发 `.git/index.lock`）。
- **分层护栏**（`scripts/static-check.mjs` 强制）：`router/contract/usage/engines/adapters/keys` 不得 import `@earendil-works/pi-coding-agent`（Pi 运行时；`pi-tui` 纯工具函数允许）；`router` 不得 import `present/tools/commands`；`usage` 不得 import `keys`。

## 仓库地图（按需跳读）

- 契约/编排设计：`docs/design/01-contract-layer.md`、`docs/design/02-web-fetch.md`、`docs/design/03-key-setup.md`
- 架构决策：`docs/adr/`（0001 能力声明为数据；0002 与 UI 扩展解耦）
- 领域术语：`GLOSSARY.md`
- 代码分层：`src/contract`（canonical/compile/capabilities）→ `src/router`（编排/缓存/健康/限流）→ `src/adapters`+`src/engines`（各家实现）→ `src/present`（渲染）→ `src/tools`+`src/commands`（Pi 接口）
