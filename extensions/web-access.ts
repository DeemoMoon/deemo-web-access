/**
 * Pi 扩展入口：注册 web 访问工具。
 *
 * 加载方式（任选其一）：
 * - 正式上线：`bash scripts/sync-to-live.sh --apply` 部署到
 *   `<agent>/extensions/web-access/index.ts`（全局自动发现）→ pi 里 `/reload`
 * - 临时试跑：`pi -e ./extensions/web-access.ts`
 *
 * 注意：**不要**再放一份项目级 `.pi/extensions/web-access.ts`，否则在仓库目录里启动 pi
 * 会与全局副本各注册一次同名工具（上次就是这么埋的坑）。
 *
 * 注册入口：`web_search`（多引擎融合）、`web_fetch`（按 URL 的阶梯抓取）、
 * `/web-access` 与 `alt+w`（同一弹窗：配置 key、看用量）。
 *
 * 加载顺序有讲究：**先读 key 文件再注册工具**。`configuredProviders()` 是每次调用
 * 读 `process.env`，所以读取只要发生在工具执行之前即可；放在这里还能保证
 * “文件和 shell 都没有 key” 时也照常注册（缺 key 的引擎只是不进候选池）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerWebAccess } from "../src/commands/web-access.ts";
import { flushCostLedger, loadCostLedger } from "../src/usage/cost-persist.ts";
import { loadKeyFile } from "../src/keys/load.ts";
import { registerWebFetch } from "../src/tools/web-fetch.ts";
import { registerWebSearch } from "../src/tools/web-search.ts";

export default function webAccessExtension(pi: ExtensionAPI): void {
	// 幂等：已有环境变量优先，文件只填空缺；测试/CI 可用 WEB_ACCESS_NO_KEYFILE=1 关闭
	loadKeyFile();
	// 成本账本：启动时读回已累计的月度花费，每个 agent 回合结束时落盘
	loadCostLedger();
	pi.on("agent_end", () => {
		flushCostLedger();
	});
	registerWebSearch(pi);
	registerWebFetch(pi);
	registerWebAccess(pi);
}
