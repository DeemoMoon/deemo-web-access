# 04: docsUrl 以 OSC8 链接显示

**What to build:** 配置段每个引擎的 `docsUrl` 用 OSC8 超链接渲染（终端支持时可点/可复制）；不自动 `exec` 打开浏览器。保留纯文本 URL 作为退化为不可点时的信息。

**Blocked by:** 02

**Status:** done

- [x] 用 pi-tui 的 `hyperlink()` 渲染 `docsUrl`（`UsageViewLine.url` 字段 → frame 层包裹 OSC8；`visibleWidth`/`truncateToWidth` 已忽略 OSC8，宽度不受影响）。
- [x] 终端不支持 OSC8 时退化为纯文本 URL（OSC8 被忽略，只见 URL 文本），不报错；URL 被截断时不包，避免破碎转义。
- [x] `npm run check` 全绿（含新增 frame/view 用例）。（真机 TUI 手验）