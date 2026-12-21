# 与 UI 样式扩展解耦：pi-web-access 自包含，样式扩展按公开 API 按需美化工具块

本扩展与界面样式扩展（deemo-style）必须能**各自独立安装**：用户可能只装搜索插件、只装界面扩展、或两者都装。Pi 也不提供扩展间直接 import，界面扩展又"不写配置文件、不联网"。因此 pi-web-access 自身实现搜索、抓取、key 配置、用量面板的**全部** UI（仅用 Pi 公开 API），对任何界面扩展**零硬依赖**；界面扩展若在场，只通过 Pi 公开的 `registerToolRenderer`（含兜底渲染器）把 `web_search` / `web_fetch` 的**工具调用块**套成它的样式——对扩展自建的 overlay / 命令面板它没有通用钩子。

## Considered Options

- **界面扩展全包 UI（含 key 编辑）**：要求它写配置文件，违背其"只改显示层、不写配置"的定位；且反向形成"产品扩展依赖通用 UI"的耦合。
- **pi-web-access 硬依赖样式扩展换取视觉统一**：两者无法单独安装，违反独立可用的前提。

## Consequences

- pi-web-access 的用量/配置面板外观由自己负责；要与界面扩展风格一致，只能**手动镜像**其配色/布局约定（复制，不产生依赖）。
- 依赖方向固定为「界面扩展 → pi-web-access（可选、显示层）」；`web_search` / `web_fetch` 工具块的美化是唯一作用点。
- `web_search` 的最小公开展示契约见 [设计文档 04](../design/04-search-display-contract.md)：每引擎状态/条数/耗时、总条数/耗时与最终结果，经 Pi 的 `details` / `onUpdate` 传递；UI 扩展按版本消费数据，不直接 import 搜索实现。
- `web_fetch` 的最小公开展示契约见 [设计文档 05](../design/05-fetch-display-contract.md)：逐 URL 状态/当前与最终来源/实际交付量/总耗时，经 Pi 的 `details` / `onUpdate` 传递；进度快照不携带正文，UI 扩展按版本消费数据。
