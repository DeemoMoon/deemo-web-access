/**
 * 测试环境隔离：清掉宿主环境里的 provider 凭据，并禁止读真实 key 文件。
 *
 * 为什么需要：`withEnv()` 只覆盖它显式提到的变量，而开发机/CI 的 shell 里可能
 * 已经有 `EXA_API_KEY` 等。审计实测：带上这些环境变量跑 `pnpm test` 会
 * 142 pass / 3 fail —— 测试结果取决于机器环境是不可接受的。
 *
 * 同理，`/web-access` 上线后开发机上会存在 agent 数据目录下的 `web-access-data/web-access.env`：
 * 若加载器在测试里被触发（例如通过扩展入口 import），同一份 key 会污染断言。
 * `WEB_ACCESS_NO_KEYFILE=1` 让 `loadKeyFile()` 直接返回未启用。
 * 需要测加载逻辑的用例显式传 `path` + `env`，不碰这条默认开关。
 *
 * 通过 `node --import ./test/isolate-env.ts --test` 在加载测试前执行。
 */
for (const name of ["KEENABLE_API_KEY", "TAVILY_API_KEY", "EXA_API_KEY", "DEEPSEEK_API_KEY"]) {
	delete process.env[name];
}
process.env.WEB_ACCESS_NO_KEYFILE = "1";
