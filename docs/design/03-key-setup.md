# 设计文档 03：API key 配置（已合并进 `/web-access`）

> 变更：**配置与用量合并为单一命令 `/web-access` 的一个弹窗**；废弃 `/web-access-keys` 与 `/web-access-usage`。
> 见 `docs/adr/0004-merged-web-access-command.md`。

> 状态：已实现 key 文件存储/加载与 `/web-access` 面板内的 key 编辑；当前没有掩码输入与连通性自检（见 §8）。
>
> 已拍板（不再讨论）：
> - **D1** 命令名 `/web-access`（配置 + 用量合并为一个弹窗；不再用 `/web-access-keys` 或 `/web-access-usage`）
> - **D2** 存储格式是 dotenv 形状的 `web-access.env`，不是 JSON
> - **D3** API key 输入留在 `/web-access` 当前弹窗内，由 `pi-tui` `Input` 处理光标、粘贴和 IME；当前为明文回显
> - **D4** `CapabilityManifest` 允许新增**可选**字段 `label` / `docsUrl`（加性变更）
> - **D5** 不支持 `/web-access set <provider> <key>`（命令行会泄露 key）
> - **D7** key 文件位于 agent 数据目录 `web-access-data/web-access.env`，不做项目级 `.pi/web-access.env`

---

## 1. 为什么需要这一层

在此之前，四家引擎的 key 只能靠 shell 环境变量提供（`TAVILY_API_KEY` 等）。
`configuredProviders()` 读 `process.env`，缺 key 的引擎直接不进候选池 —— 这个语义
**保持不变**。问题只在"怎么把 key 放进去"：

- 写进 `~/.zshrc`：明文散落、所有子进程可见、从桌面启动 pi 可能读不到；
- 写进 pi 的 `settings.json`：会被 `/settings`、dotfiles、同步工具碰到，且不是密钥该待的地方；
- 什么都不做：用户配完扩展发现四家全不工作，且没有任何提示。

因此新增一条**独立的 key 文件**通道，并配一个交互命令；`process.env` 仍是唯一真源，
`requiresEnv` 的语义与检查点一行没改。

## 2. 分层

| 文件 | 职责 | 依赖 |
|---|---|---|
| `src/keys/store.ts` | 文本层：解析 / 编辑 / 原子写 / 掩码 / 输入体检 | 只有 `node:fs` |
| `src/keys/load.ts` | 环境层：读文件填 `process.env`、记录值的来源 | `contract/capabilities` + store |
| `src/commands/web-access.ts` | UI 编排：合并面板（配置 key + 用量）、内嵌编辑态、提示 | load + store + manifest 注册表 + usage |
| `extensions/web-access.ts` | 加载时调一次 `loadKeyFile()`，注册命令 | 以上 |

判断标准：**TUI 文案与文件格式互不依赖**。想在终端里换一套交互，只改 commands 层；
想换存储格式（例如加密），只改 store 层。

## 3. 文件格式与路径

路径：`<agent-dir>/web-access-data/web-access.env`，权限 `0600`，写入走"同目录临时文件 + `rename`"原子替换。
开发/测试可用 `PI_WEB_ACCESS_DATA_DIR` 覆盖数据目录。旧版本扩展安装目录内的 `.web-access-data/web-access.env` 和更早的 `<agent-dir>/web-access.env` 会在首次加载时按顺序迁移；当前文件已存在时不覆盖、不删除旧文件。

```dotenv
# managed by /web-access
TAVILY_API_KEY=tvly-...
EXA_API_KEY=...
```

解析规则：

- `NAME=VALUE`，允许 `export ` 前缀与单/双引号；
- `#` 开头是注释，**原样保留**（保存只更新或追加目标变量，并合并同名重复行；不提供删除 key 的操作）；
- 内联注释仅在 `#` 前有空白时生效（`KEY=abc # 备注` → `abc`），因为 key 本身可能含 `#`；
- 同名的多行以最后一行为准（dotenv 语义）；
- 坏行**不阻断**加载：报告行号、原文保留、其余变量照常生效。

不支持（刻意）：变量插值、多行值、`$VAR` 展开。key 里出现 `$` 的概率不为零，
插值只会制造"为什么我的 key 变成了一半"的悬案。

### 3.1 可选 key（`optionalEnv`）

四家里 Keenable 的 key 是**可选**的：无 key 走 `/v1/search/public`（按 IP 限流、
fetch 只能 1 个 URL），有 key 走 `/v1/search`（更高配额、批量 fetch）。因此它既不能写进
`requiresEnv`（缺 key 就把引擎踢出候选池，语义错了），也不能藏在适配器里
（`/web-access` 需要枚举出来才能配置）。

manifest 里新增 `optionalEnv: string[]` 表达这件事，命令层据此：

- 引擎行显示 key 状态：可选且未配置时显示 `⚠ 可选未配`，配置后显示掩码与来源（文件/环境）；保存可选 key 时状态提示带 `（可选）`；
- 选中该引擎后：`Enter` 直接把当前行的 API key 单元格替换为编辑态（`pi-tui` `Input` 负责输入/光标/IME，提示栏为 `输入 API key · Enter 保存 · Esc 取消`），`Enter` 保存、`Esc` 取消；
- `knownKeyNames()` 同时收 `requiresEnv` 与 `optionalEnv`，所以可选 key 也能写进文件；
- **`configuredProviders()` 不看 `optionalEnv`** —— 可选 key 不改变候选池，只改变运行档位。
- `docsUrl` 同样要填（指向创建 key 的控制台，而不是纯文档页）：
  Keenable 用 `https://app.keenable.ai/console`，与 Tavily/Exa/DeepSeek 的 dashboard 链接保持一致；
  未配置时在引擎行下另起一行 `申请：<docsUrl>`，用 OSC8 超链接渲染（终端支持时可点），不自动打开浏览器。

## 4. 优先级与来源追踪

```
shell 环境变量  >  `<agent-dir>/web-access-data/web-access.env`
```

加载规则是 `process.env[name] ??= value`。由此产生两件必须显式处理的事：

1. **环境变量优先于文件值**。`load.ts` 在文件值被 shell 覆盖时记录到 `shadowed`（`isShadowed` 可查询）；
   `process.env` 里的值与文件值**相同**时算"文件来源"，不同才算 shell 覆盖。
   判定依据是 `/reload` 场景 —— 命令把值写进 `process.env` 后重载模块会清空来源记录，
   但值还在环境里；若不做这个 tie-break，刚配好的 key 会全部显示成"来自环境变量"。
2. **保存来源可追踪**。`load.ts` 用 `fromFile` 记录由文件/命令写入的值，区分文件来源与 shell 来源；
   TUI 的 key 状态显示 `文件` 或 `环境`；保存即生效时更新来源标记，不改变 shell rc。

## 5. 生效机制

`configuredProviders()` 是**每次调用**读 `process.env`，所以命令保存后直接
`process.env[NAME] = key` 就立即生效，**不需要 `/reload`**。
`/reload` 只会重读同一个文件，幂等。

## 6. 安全边界

- 完整 key 只出现在两处：文件内容（0600）与 `process.env`。TUI 只显示 `••••末4位`；
  `details` / tool result / 会话上下文里都没有 key。
- 输入嵌在 `/web-access` 弹窗内，不经过 shell，因此不进 history；不支持命令行参数形式（D5），
  也是为了避免 `ps`/history 泄露。
- 文件权限过宽（例如被 `cp` 成 644）时，加载会给出 warning（不阻断）；
  下一次保存自动收紧到 0600。

## 6.1 退出方式与可见性

- **不常驻状态栏**：早期版本（`2d2e5d6`）在状态栏常驻一行 `keys ✅exa ❌tavily`，
  已按维护者要求移除 —— 状态栏是会话全局区域，不该由这个扩展长期占用。
  要看 key 状态就打开 `/web-access`：列表行已经带 ✅/❌、掩码和来源。
- **不提供 `status` 子命令**：pi 的 `/` 菜单只列注册名，参数形式的子命令本来就不
  可见；留一个看不见的参数入口只会制造“这个命令到底存在吗”的疑问。
  无 UI（`-p`/JSON 模式）时，`/web-access` 改为 `notify` 提示“请在 TUI 模式里使用”，不做任何交互。
- 面板是单层：`Esc`/`q` 直接关闭，返回编辑器（无“完成”选项、无逐层退栈）。

## 7. 测试清单（已落地）

| 文件 | 覆盖 |
|---|---|
| `test/keys/store.test.ts` | 解析（注释/引号/内联注释/重复/坏行行号）、编辑（追加/覆盖）、`maskKey`、`sanitizeKey`、原子写与 0600、路径解析 |
| `test/keys/load.test.ts` | 环境优先、幂等、只应用 manifest 声明的变量、空值、权限警告、`WEB_ACCESS_NO_KEYFILE`、来源追踪 |

测试隔离：`test/isolate-env.ts` 除清空四家 key 外，还设 `WEB_ACCESS_NO_KEYFILE=1`，
避免开发机上的 key 文件污染断言；需要测加载逻辑的用例显式传 `path` + `env`。
命令用例通过 `PI_CODING_AGENT_DIR` 指向临时目录，**绝不触碰真实的 `~/.pi/agent`**。

## 8. 当前限制

- 编辑态使用 `pi-tui` `Input` 明文回显，没有掩码输入。
- 没有连通性自检。
- key 文件明文存储，不加密；当前没有口令来源（Pi 不提供 keyring 抽象）。

## 9. 已知取舍

- 文件是明文。它与 shell rc 里的明文同级，只是位置更集中、权限更明确、可被命令管理。
- `keenable` 的 key 是可选的（`optionalEnv`），所以它不显示"未配置"、也不会因为
  缺 key 而不进候选池；面板里仍可设置/更新。
- 命令只写 agent 数据目录下的 `web-access-data/web-access.env`（D7）。需要按项目隔离 key 时，用环境变量覆盖即可。
