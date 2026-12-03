export interface SharedLimiter {
	/** 排队获取一个执行名额；signal 取消时从队列移除并拒绝。 */
	run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
	readonly active: number;
	readonly queued: number;
}

/**
 * 进程级 FIFO 并发池：所有 subagent 调用共享同一组名额，
 * 避免主代理同时发起多个批次时把子进程数打满。
 */
export function createSharedLimiter(limit: number): SharedLimiter {
	const max = Math.max(1, Math.floor(limit) || 1);
	let active = 0;
	const waiting: Array<() => void> = [];
	const releaseOne = () => {
		active--;
		const next = waiting.shift();
		if (next) next();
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
		get active() {
			return active;
		},
		get queued() {
			return waiting.length;
		},
	};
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
		const limit = Math.max(1, Math.min(concurrency, items.length));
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
