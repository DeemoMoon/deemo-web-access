/**
 * 每 provider 并发限制。
 *
 * 守三件事：并发不超上限、排队的任务可被 deadline/取消打断、抛错的调用不泄漏槽位。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { ProviderLimiter, ProviderQueueAbortError } from "../../src/router/limiter.ts";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("ProviderLimiter", () => {
	test("并发不超过上限；释放后排队者才启动", async () => {
		const limiter = new ProviderLimiter(2);
		const waiters: Array<() => void> = [];
		let active = 0;
		let max = 0;
		const task = () =>
			limiter.run("p", undefined, async () => {
				active++;
				max = Math.max(max, active);
				await new Promise<void>((resolve) => waiters.push(resolve));
				active--;
			});

		const tasks = [task(), task(), task()];
		await tick();
		assert.equal(active, 2, "前两个启动，第三个在排队");
		assert.equal(limiter.activeFor("p"), 2);

		waiters.shift()?.();
		await tick();
		assert.equal(max, 2, "第三个启动时仍然不超过上限");
		assert.equal(active, 2);

		while (waiters.length > 0) {
			waiters.shift()?.();
			await tick();
		}
		await Promise.all(tasks);
		assert.equal(limiter.activeFor("p"), 0);
	});

	test("排队期间取消 → 立刻离开队列，不占槽位", async () => {
		const limiter = new ProviderLimiter(1);
		let release!: () => void;
		const holding = limiter.run("p", undefined, () => new Promise<void>((resolve) => (release = resolve)));
		await tick();

		const controller = new AbortController();
		const queued = limiter.run("p", controller.signal, async () => undefined);
		await tick();
		controller.abort();
		await assert.rejects(queued, (error) => error instanceof ProviderQueueAbortError);
		assert.equal(limiter.activeFor("p"), 1, "占用中的槽位不能被取消者释放");

		release();
		await holding;
		assert.equal(limiter.activeFor("p"), 0);
	});

	test("抛错也会释放槽位（不泄漏）", async () => {
		const limiter = new ProviderLimiter(1);
		await assert.rejects(
			limiter.run("p", undefined, async () => {
				throw new Error("boom");
			}),
		);
		assert.equal(limiter.activeFor("p"), 0);
		assert.equal(
			await limiter.run("p", undefined, async () => 42),
			42,
		);
	});
});