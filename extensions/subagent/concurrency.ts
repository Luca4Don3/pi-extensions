export interface SharedLimiter {
	/** 排队获取一个执行名额；signal 取消时从队列移除并拒绝。 */
	run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
	/** 动态调整并发上限；调大时立即放行排队任务。 */
	setLimit(limit: number): void;
	readonly active: number;
	readonly queued: number;
}

/**
 * 进程级 FIFO 并发池：所有 subagent 调用共享同一组名额，
 * 避免主代理同时发起多个批次时把子进程数打满。
 */
export function createSharedLimiter(limit: number): SharedLimiter {
	let max = Math.max(1, Math.floor(limit) || 1);
	let active = 0;
	const waiting: Array<() => void> = [];
	const drain = () => {
		while (active < max && waiting.length > 0) {
			const next = waiting.shift();
			if (next) next();
		}
	};
	const releaseOne = () => {
		active--;
		drain();
	};
	const acquire = (signal?: AbortSignal): Promise<() => void> =>
		new Promise((resolve, reject) => {
			let done = false;
			let released = false;
			const grant = () => {
				if (done) return;
				done = true;
				signal?.removeEventListener("abort", onAbort);
				active++;
				resolve(() => {
					if (released) return;
					released = true;
					releaseOne();
				});
			};
			const onAbort = () => {
				if (done) return;
				done = true;
				const index = waiting.indexOf(grant);
				if (index >= 0) waiting.splice(index, 1);
				reject(new Error("Subagent was aborted"));
			};
			if (signal?.aborted) {
				onAbort();
				return;
			}
			signal?.addEventListener("abort", onAbort, { once: true });
			if (active < max) grant();
			else waiting.push(grant);
		});
	return {
		async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
			const releaseSlot = await acquire(signal);
			try {
				return await fn();
			} finally {
				releaseSlot();
			}
		},
		setLimit(nextLimit: number) {
			max = Math.max(1, Math.floor(nextLimit) || 1);
			drain();
		},
		get active() {
			return active;
		},
		get queued() {
			return waiting.length;
		},
	};
}


/**
 * 清理空闲的 limiter 条目：只删除没有运行、也没有排队的项。
 * 调用方在获取新条目时触发，阈值以下为 O(1)。
 */
export function pruneIdleLimiters<T extends { readonly active: number; readonly queued: number }>(
	map: Map<string, T>,
	maxEntries = 64,
): number {
	if (map.size <= maxEntries) return 0;
	let removed = 0;
	for (const [key, limiter] of map) {
		if (limiter.active === 0 && limiter.queued === 0) {
			map.delete(key);
			removed++;
		}
	}
	return removed;
}

export async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number, signal: AbortSignal) => Promise<TOut>,
	signal?: AbortSignal,
): Promise<TOut[]> {
	const controller = new AbortController();
	let failed = false;
	let firstError: unknown;
	const fail = (error: unknown) => {
		if (failed) return;
		failed = true;
		firstError = error;
		controller.abort();
	};
	const abort = () => fail(new Error("Subagent was aborted"));
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) abort();
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	try {
		const safeConcurrency = Math.max(1, Math.floor(concurrency) || 1);
		const limit = Math.max(1, Math.min(safeConcurrency, items.length));
		const workers = Array.from({ length: items.length ? limit : 0 }, async () => {
			while (!failed) {
				const index = nextIndex++;
				if (index >= items.length) return;
				try {
					results[index] = await fn(items[index], index, controller.signal);
				} catch (error) {
					fail(error);
				}
			}
		});
		// 每个工作者自行接住异常，必须等待取消和资源清理完成再交付首错。
		await Promise.all(workers);
		if (failed) throw firstError;
		return results;
	} finally {
		signal?.removeEventListener("abort", abort);
	}
}
