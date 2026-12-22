import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createSharedLimiter, pruneIdleLimiters, type SharedLimiter } from "./concurrency.js";

/**
 * 同一仓库内的写任务串行：只在当前进程内用 limiter，跨进程用文件锁。
 * 锁文件放在系统临时目录，避免污染工作区；stale 锁按 PID 或 30 分钟超时清理。
 */

const localLocks = new Map<string, SharedLimiter>();
const LOCK_ROOT = path.join(os.tmpdir(), "pi-subagent-locks");
const LOCK_STALE_MS = 30 * 60 * 1000;
const CORRUPT_LOCK_STALE_MS = 5_000;
const LOCK_POLL_MS = 100;
export const HELD_WRITE_LOCKS_ENV = "PI_SUBAGENT_HELD_WRITE_LOCKS";

/** 读取父进程链已持有的仓库写锁键列表，用于防止嵌套写任务跨进程死锁。 */
export function readHeldWriteLocks(env: NodeJS.ProcessEnv = process.env): string[] {
	const raw = env[HELD_WRITE_LOCKS_ENV]?.trim();
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed)) {
			return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
		}
	} catch {
		// 忽略格式异常，按无持锁处理。
	}
	return [];
}

/** 把本次持有的仓库键追加到子进程环境中。 */
export function appendHeldWriteLock(env: NodeJS.ProcessEnv, key: string): string {
	const held = new Set(readHeldWriteLocks(env));
	held.add(key);
	return JSON.stringify([...held]);
}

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

/** 仓库键对应的锁文件路径（系统临时目录）。 */
export function lockFilePath(cwd: string): string {
	const hash = createHash("sha1").update(repoKey(cwd)).digest("hex");
	return path.join(LOCK_ROOT, `${hash}.lock`);
}

interface LockFileInfo {
	pid: number;
	host: string;
	token: string;
	createdAt: number;
}

async function readLockFile(file: string): Promise<LockFileInfo | undefined> {
	try {
		const parsed = JSON.parse(await fs.promises.readFile(file, "utf8"));
		if (
			typeof parsed?.pid === "number" &&
			Number.isInteger(parsed.pid) &&
			parsed.pid > 0 &&
			typeof parsed?.token === "string" &&
			parsed.token.length > 0 &&
			typeof parsed?.host === "string" &&
			parsed.host.length > 0 &&
			typeof parsed?.createdAt === "number" &&
			Number.isFinite(parsed.createdAt)
		) {
			return parsed;
		}
	} catch {
		// 忽略损坏或不存在。
	}
	return undefined;
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

const REAP_STALE_MS = 30_000;

function isStaleLockInfo(info: LockFileInfo): boolean {
	// 本机进程只要仍存活就不抢锁，即使持锁超过 30 分钟（长任务合法）。
	// 仅本机进程不存在，或跨主机超过 30 分钟时才清理。
	return info.host === os.hostname()
		? !processAlive(info.pid)
		: Date.now() - info.createdAt > LOCK_STALE_MS;
}

async function acquireReapLock(reapFile: string): Promise<boolean> {
	try {
		await fs.promises.writeFile(reapFile, String(process.pid), { flag: "wx", mode: 0o600 });
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
		try {
			const stat = await fs.promises.stat(reapFile);
			if (Date.now() - stat.mtimeMs > REAP_STALE_MS) {
				await fs.promises.unlink(reapFile);
			}
		} catch {
			// 并发清理时忽略。
		}
		return false;
	}
}

async function removeIfStale(file: string): Promise<void> {
	const initial = await readLockFile(file);
	if (initial) {
		if (!isStaleLockInfo(initial)) return;
	} else {
		try {
			const stat = await fs.promises.stat(file);
			if (Date.now() - stat.mtimeMs <= CORRUPT_LOCK_STALE_MS) return;
		} catch {
			return;
		}
	}
	// 用短期独占 reap 锁串行化死锁清理并二次校验 token/状态，避免误删其他进程刚创建的新活锁。
	const reapFile = `${file}.reap`;
	if (!(await acquireReapLock(reapFile))) return;
	try {
		const current = await readLockFile(file);
		if (current) {
			if (!isStaleLockInfo(current)) return;
			if (initial && current.token !== initial.token) return;
		} else {
			const stat = await fs.promises.stat(file);
			if (Date.now() - stat.mtimeMs <= CORRUPT_LOCK_STALE_MS) return;
		}
		await fs.promises.unlink(file);
	} catch {
		// 已被其他进程清理。
	} finally {
		await fs.promises.unlink(reapFile).catch(() => {});
	}
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Subagent was aborted"));
			return;
		}
		const timer = setTimeout(() => {
			cleanup();
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			cleanup();
			reject(new Error("Subagent was aborted"));
		};
		const cleanup = () => signal?.removeEventListener("abort", onAbort);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function tryCreateLockAtomically(file: string, token: string, payload: string): Promise<void> {
	const tmp = `${file}.${token}.tmp`;
	await fs.promises.writeFile(tmp, payload, { mode: 0o600 });
	try {
		await fs.promises.link(tmp, file);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// 部分文件系统（如 FAT / 某些 FUSE）不支持硬链接，回退到 O_EXCL 创建。
		if (code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS" || code === "EXDEV") {
			await fs.promises.writeFile(file, payload, { flag: "wx", mode: 0o600 });
		} else {
			throw error;
		}
	} finally {
		await fs.promises.unlink(tmp).catch(() => {});
	}
}

async function acquireFileLock(cwd: string, signal?: AbortSignal): Promise<() => Promise<void>> {
	await fs.promises.mkdir(LOCK_ROOT, { recursive: true, mode: 0o700 });
	const file = lockFilePath(cwd);
	const token = randomUUID();
	while (true) {
		if (signal?.aborted) throw new Error("Subagent was aborted");
		// 每次尝试都生成新鲜 createdAt，避免久等拿到锁后立刻被其他主机当成 stale 锁。
		const payload = JSON.stringify({
			pid: process.pid,
			host: os.hostname(),
			token,
			createdAt: Date.now(),
		});
		try {
			await tryCreateLockAtomically(file, token, payload);
			return async () => {
				try {
					const info = await readLockFile(file);
					if (info?.token === token) await fs.promises.unlink(file);
				} catch {
					// 释放失败留给 stale 清理。
				}
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			await removeIfStale(file);
			await wait(LOCK_POLL_MS, signal);
		}
	}
}

export interface WriteLock {
	run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

/** 仅进程内按仓库串行的锁；用于先排队再申请共享并发池，避免占着跨进程文件锁干等。 */
export function getLocalWriteLock(cwd: string): SharedLimiter {
	pruneIdleLimiters(localLocks);
	const key = repoKey(cwd);
	let local = localLocks.get(key);
	if (!local) {
		local = createSharedLimiter(1);
		localLocks.set(key, local);
	}
	return local;
}

/** 仅跨进程文件锁；调用方在真正准备执行前获取，减少锁持有时间。 */
export async function withFileWriteLock<T>(
	cwd: string,
	fn: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	const release = await acquireFileLock(cwd, signal);
	try {
		return await fn();
	} finally {
		await release();
	}
}

/** 获取按仓库共享的写锁：进程内 limiter + 跨进程文件锁。 */
export function getWriteLock(cwd: string): WriteLock {
	const local = getLocalWriteLock(cwd);
	return {
		run(fn, signal) {
			return local.run(() => withFileWriteLock(cwd, fn, signal), signal);
		},
	};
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
