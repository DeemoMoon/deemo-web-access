# 03: 面板内编辑 API key

**What to build:** 在 `/web-access` 配置段 `Enter` 直接编辑当前引擎行的 key 单元格。保存走 `keys/store` 写入 + `keys/load` 立即生效 + 清该引擎熔断。移除旧 `/web-access-keys` 命令。

**Blocked by:** 02

**Status:** done

> 交互订正：早期曾把 `Input` 当作普通字符串塞进 overlay；实测 Pi 在按 Enter 时把浮层当“提交”关闭、焦点归还主编辑器（无 `Focusable`/组件树支撑），不可靠。最终采用：当前 overlay 根组件实现 `Focusable`，在单一面板内部持有最小编辑态，由 `pi-tui` `Input` 接管输入、光标、粘贴和 IME；保存或取消后回到同一面板。单入口不变。
>


- [x] `Enter` 在当前面板内编辑 key（`pi-tui` Input，Esc 取消不写）。
- [x] 保存/删除后刷新配置段与可用池、清熔断。
- [x] 移除 `/web-access-keys` 注册、模块与专用测试。
- [x] key 写入/删除路径有回归测试；编辑态输入交互需在 Pi TUI 中手验。
