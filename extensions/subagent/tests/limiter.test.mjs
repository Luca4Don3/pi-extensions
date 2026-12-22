/**
 * 进程级共享并发池（concurrency.ts 的 createSharedLimiter）离线测试。
 *
 * 只测排队/释放/取消语义，不启动子进程。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createSharedLimiter, pruneIdleLimiters } = await jiti.import(new URL("../concurrency.ts", import.meta.url).pathname);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("并发不超过上限，全部任务都能完成", async () => {
	const limiter = createSharedLimiter(2);
	let active = 0;
	let peak = 0;
	let finished = 0;
	await Promise.all(
		Array.from({ length: 6 }, () =>
			limiter.run(async () => {
				active++;
				peak = Math.max(peak, active);
				await delay(10);
				active--;
				finished++;
			}),
		),
	);
	assert.equal(peak, 2);
	assert.equal(finished, 6);
	assert.equal(limiter.active, 0);
	assert.equal(limiter.queued, 0);
});

test("按 FIFO 顺序放行", async () => {
	const limiter = createSharedLimiter(1);
	const order = [];
	const first = limiter.run(async () => {
		order.push(1);
		await delay(20);
	});
	const second = limiter.run(async () => {
		order.push(2);
	});
	const third = limiter.run(async () => {
		order.push(3);
	});
	await Promise.all([first, second, third]);
	assert.deepEqual(order, [1, 2, 3]);
});

test("排队中取消立即拒绝，并从队列移除", async () => {
	const limiter = createSharedLimiter(1);
	const first = limiter.run(async () => {
		await delay(30);
		return "first";
	});
	const controller = new AbortController();
	const second = limiter.run(async () => "second", controller.signal);
	assert.equal(limiter.queued, 1);
	controller.abort();
	await assert.rejects(second, /aborted/);
	assert.equal(limiter.queued, 0);
	assert.equal(await first, "first");
	assert.equal(limiter.active, 0);
});

test("预取消的信号不会占用名额", async () => {
	const limiter = createSharedLimiter(1);
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(limiter.run(async () => "never", controller.signal), /aborted/);
	assert.equal(limiter.active, 0);
	assert.equal(limiter.queued, 0);
});

test("任务抛错也会释放名额", async () => {
	const limiter = createSharedLimiter(1);
	await assert.rejects(
		limiter.run(async () => {
			throw new Error("boom");
		}),
		/boom/,
	);
	assert.equal(limiter.active, 0);
	assert.equal(await limiter.run(async () => "next"), "next");
});

test("非法上限至少按 1 处理", async () => {
	const limiter = createSharedLimiter(0);
	let active = 0;
	let peak = 0;
	await Promise.all(
		Array.from({ length: 3 }, () =>
			limiter.run(async () => {
				active++;
				peak = Math.max(peak, active);
				await delay(5);
				active--;
			}),
		),
	);
	assert.equal(peak, 1);
});

test("pruneIdleLimiters 只删除空闲项", () => {
	const map = new Map([
		["idle", { active: 0, queued: 0 }],
		["busy", { active: 1, queued: 0 }],
		["queued", { active: 0, queued: 2 }],
	]);
	assert.equal(pruneIdleLimiters(map, 0), 1);
	assert.equal(map.has("idle"), false);
	assert.equal(map.has("busy"), true);
	assert.equal(map.has("queued"), true);
});

test("阈值以下不清理", () => {
	const map = new Map([["idle", { active: 0, queued: 0 }]]);
	assert.equal(pruneIdleLimiters(map, 10), 0);
	assert.equal(map.size, 1);
});

test("setLimit 调大上限后立即放行排队任务", async () => {
	const limiter = createSharedLimiter(1);
	let secondStarted = false;
	const first = limiter.run(async () => {
		await delay(80);
	});
	const second = limiter.run(async () => {
		secondStarted = true;
		await delay(10);
	});
	assert.equal(limiter.queued, 1);
	limiter.setLimit(2);
	await delay(15);
	assert.equal(secondStarted, true);
	await Promise.all([first, second]);
});

test("mapWithConcurrencyLimit 对 NaN 并发回退为 1", async () => {
	const { mapWithConcurrencyLimit } = await jiti.import(new URL("../concurrency.ts", import.meta.url).pathname);
	const out = await mapWithConcurrencyLimit([1, 2, 3], Number.NaN, async (x) => x * 2);
	assert.deepEqual(out, [2, 4, 6]);
});
