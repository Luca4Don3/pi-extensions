import { createSharedLimiter, pruneIdleLimiters } from "./concurrency.js";

/** 进程级共享并发池的默认值与上限。 */
export const DEFAULT_SHARED_CONCURRENCY = 4;
export const MAX_SHARED_CONCURRENCY = 16;
export const MAX_CONCURRENCY_ENV = "PI_SUBAGENT_MAX_CONCURRENCY";

/** 读取共享并发上限；未设置或非法值回退默认值。 */
export function resolveSharedConcurrency(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[MAX_CONCURRENCY_ENV]?.trim();
	if (!raw) return DEFAULT_SHARED_CONCURRENCY;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 1 || value > MAX_SHARED_CONCURRENCY) return DEFAULT_SHARED_CONCURRENCY;
	return value;
}

export const sharedLimiter = createSharedLimiter(resolveSharedConcurrency());

// 按 agent 的 maxConcurrency 限制同一角色的并发；未设置时只受共享池限制。
const agentLimiters = new Map<string, ReturnType<typeof createSharedLimiter>>();
export function getAgentLimiter(name: string, limit: number): ReturnType<typeof createSharedLimiter> {
	pruneIdleLimiters(agentLimiters);
	const key = `${name}:${limit}`;
	let limiter = agentLimiters.get(key);
	if (!limiter) {
		limiter = createSharedLimiter(limit);
		agentLimiters.set(key, limiter);
	}
	return limiter;
}

