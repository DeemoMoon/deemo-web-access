/**
 * 测试公共设施。
 *
 * 关键点：**不引入 fetch 打桩框架**，而是替换 `globalThis.fetch` —— 与生产代码
 * 唯一的网络入口一致，且能在无网络、无 key 的条件下跑完整条路由链路。
 */

export interface StubCall {
	url: string;
	body: Record<string, unknown> | undefined;
	aborted: boolean;
}

export interface StubRequest {
	url: string;
	/** 已解析的请求体（JSON） */
	body: Record<string, unknown> | undefined;
}

export interface StubResponse {
	status?: number;
	/** 静态响应体，或按请求动态生成（模拟真实服务端：只回请求里那些 URL） */
	body?: unknown | ((req: StubRequest) => unknown);
}

import { defaultFetchRuntime, type FetchRuntime } from "../src/router/runtime.ts";

/** 记录所有 fetch 调用，并按 host 返回预设响应。 */
export function installFetchStub(routes: Record<string, StubResponse> = {}): {
	calls: StubCall[];
	set: (host: string, response: StubResponse) => void;
	clear: () => void;
	restore: () => void;
} {
	const original = globalThis.fetch;
	const calls: StubCall[] = [];
	let current = { ...routes };

	globalThis.fetch = (async (input: unknown, init?: { body?: unknown; signal?: AbortSignal }) => {
		const url = String(input);
		const host = new URL(url).host;
		calls.push({
			url,
			body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
			aborted: init?.signal?.aborted === true,
		});
		// 让打桩也尊重取消信号，否则"中止"类用例是空转
		if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");

		const route = current[host] ?? {};
		const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		const raw =
			typeof route.body === "function"
				? (route.body as (req: StubRequest) => unknown)({ url, body: parsedBody })
				: (route.body ?? { results: [] });

		const respond = (payload: unknown) =>
			new Response(JSON.stringify(payload), {
				status: route.status ?? 200,
				headers: { "content-type": "application/json" },
			});

		// body 可以是 Promise（模拟"永不返回"的慢请求）：取消时立刻 reject，
		// 这样取消与 deadline 两条路径都能被真实覆盖。
		if (raw instanceof Promise || init?.signal) {
			return await new Promise<Response>((resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
					once: true,
				});
				Promise.resolve(raw).then((payload) => resolve(respond(payload)), reject);
			});
		}
		return respond(raw);
	}) as typeof fetch;

	return {
		calls,
		set: (host, response) => {
			current[host] = response;
		},
		clear: () => {
			current = {};
			calls.length = 0;
		},
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

/** 在测试期间临时设置环境变量。 */
export function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void>;
export function withEnv(vars: Record<string, string | undefined>, fn: () => void): void;
export function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>) {
	const saved = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(vars)) {
		saved.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	const restore = () => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
	const result = fn();
	if (result instanceof Promise) return result.finally(restore);
	restore();
	return result;
}

/**
 * 抓取运行时：默认实例 + 覆盖项（测试里只写关心的那几项）。
 *
 * `runFetch` 的第三个参数是 {@link FetchRuntime} 对象（与 `runSearch` 的 Runtime 对称），
 * 依赖注入不再靠位置参数；这个助手让测试保持"只写差异"。
 */
export function fetchRuntime(overrides: Partial<FetchRuntime> = {}): FetchRuntime {
	return { ...defaultFetchRuntime, ...overrides };
}
