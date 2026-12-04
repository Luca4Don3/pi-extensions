import * as fs from "node:fs";
import * as path from "node:path";
import { createSharedLimiter, type SharedLimiter } from "./concurrency.js";

/**
 * 同一仓库内的写任务串行：只读任务继续并行，写任务排队。
 * repoKey 向上查找最近的 .git，保证仓库子目录共用同一把锁。
 */

const locks = new Map<string, SharedLimiter>();

function findRepoRoot(start: string): string {
	const resolved = path.resolve(start);
	let current = resolved;
	while (true) {
		if (fs.existsSync(path.join(current, ".git"))) return current;
		const parent = path.dirname(current);
		if (parent === current) return resolved;
		current = parent;
	}
}

/** 任务 cwd 对应的仓库键；非 git 目录回退到 cwd 本身。 */
export function repoKey(cwd: string): string {
	const root = findRepoRoot(cwd);
	try {
		return fs.realpathSync(root);
	} catch {
		return root;
	}
}

/** 获取按仓库共享的写锁（容量 1）。 */
export function getWriteLock(cwd: string): SharedLimiter {
	const key = repoKey(cwd);
	let lock = locks.get(key);
	if (!lock) {
		lock = createSharedLimiter(1);
		locks.set(key, lock);
	}
	return lock;
}

export interface WritesPolicyAgent {
	writes?: boolean;
	tools?: string[];
}

/**
 * 判断 agent 是否会写文件。
 * 显式 writes 优先；未声明 tools 表示继承全部工具，保守视为可能写。
 */
export function inferWrites(agent: WritesPolicyAgent): boolean {
	if (agent.writes !== undefined) return agent.writes;
	if (!agent.tools) return true;
	return agent.tools.some((tool) => tool === "edit" || tool === "write");
}
