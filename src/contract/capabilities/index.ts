/**
 * 能力声明注册表 —— 接入新引擎时的**唯一**新增点（另加一个 adapter）。
 *
 * 路由层与 compile 都只读这张表，不 import 具体引擎，因此新增引擎不需要改动
 * 任何既有逻辑（开闭原则）。
 */

import { type CapabilityManifest } from "./types.ts";
import { deepseekManifest } from "./deepseek.ts";
import { exaManifest } from "./exa.ts";
import { keenableManifest } from "./keenable.ts";
import { tavilyManifest } from "./tavily.ts";

export const MANIFESTS = {
	deepseek: deepseekManifest,
	exa: exaManifest,
	keenable: keenableManifest,
	tavily: tavilyManifest,
} satisfies Record<string, CapabilityManifest>;

/**
 * 引擎 id —— 从注册表 `MANIFESTS` 的**键**派生，而不是手写联合类型；
 * 新增引擎只需在 `MANIFESTS` 里加一项（及对应 manifest / adapter），无需改这里。
 */
export type ProviderId = keyof typeof MANIFESTS;

/**
 * 已配置（依赖的环境变量都在）的引擎。
 *
 * 缺 key 的引擎**直接不进候选池**：这是安装配置事实，不是运行时降级，
 * 因此不写进 degraded / partialFailures（否则每次调用都在提醒模型"你没配 key"）。
 */
export function configuredProviders(env: NodeJS.ProcessEnv = process.env): ProviderId[] {
	return PROVIDER_IDS.filter((id) => {
		const required = MANIFESTS[id].requiresEnv ?? [];
		return required.every((name) => Boolean(env[name]?.trim()));
	});
}

export const PROVIDER_IDS = Object.keys(MANIFESTS) as ProviderId[];

export type { CapabilityManifest };
