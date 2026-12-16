import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function worktreeRoot(): string {
	return path.join(os.tmpdir(), "pi-subagent-worktrees");
}

export interface WorktreeInfo {
	/** 临时工作树路径；收尾后会被删除。 */
	path: string;
	/** 主仓库根。 */
	repo: string;
	/** 创建工作树时的基线 commit，用于识别子代理自行提交的改动。 */
	baseCommit?: string;
	/** 有改动时提交到的分支。 */
	branch?: string;
	mergeCommand?: string;
}

async function git(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", args, {
		cwd,
		maxBuffer: 1024 * 1024,
		encoding: "utf8",
	});
	return stdout.trim();
}

interface WorktreeMetadata {
	pid: number;
	createdAt: number;
	label: string;
}

function metadataPath(worktreePath: string): string {
	return path.join(path.dirname(worktreePath), `${path.basename(worktreePath)}.json`);
}

async function writeMetadata(worktreePath: string, label: string): Promise<void> {
	try {
		await fs.promises.writeFile(
			metadataPath(worktreePath),
			JSON.stringify({ pid: process.pid, createdAt: Date.now(), label } satisfies WorktreeMetadata),
			{ encoding: "utf8", mode: 0o600 },
		);
	} catch {
		// 元数据只用于清理，写入失败不影响任务。
	}
}

async function readMetadata(worktreePath: string): Promise<WorktreeMetadata | undefined> {
	try {
		const parsed = JSON.parse(await fs.promises.readFile(metadataPath(worktreePath), "utf8"));
		return typeof parsed?.pid === "number" ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** 在当前 git 仓库上创建 detached worktree。 */
export async function createWorktree(cwd: string, label = "", root = worktreeRoot()): Promise<WorktreeInfo> {
	// 派发 worktree 任务时顺便清理已退出进程留下的干净工作树。
	await cleanupOrphanedWorktrees(root).catch(() => {});
	let repo: string;
	try {
		repo = await git(cwd, ["rev-parse", "--show-toplevel"]);
	} catch {
		throw new Error("worktree: 当前目录不是 git 仓库");
	}
	await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
	const dir = path.join(root, `${Date.now()}-${randomUUID().slice(0, 8)}`);
	try {
		await git(repo, ["worktree", "add", "--detach", dir, "HEAD"]);
	} catch (error) {
		throw new Error(`worktree 创建失败：${(error as Error).message}`);
	}
	let baseCommit: string | undefined;
	try {
		baseCommit = await git(dir, ["rev-parse", "HEAD"]);
	} catch {
		// 空仓库或异常 HEAD 时回退为仅检查工作区脏状态。
	}
	await writeMetadata(dir, label);
	return { path: dir, repo, baseCommit };
}

async function removeWorktree(info: WorktreeInfo): Promise<void> {
	try {
		await git(info.repo, ["worktree", "remove", info.path, "--force"]);
	} catch {
		await fs.promises.rm(info.path, { recursive: true, force: true });
		try {
			await git(info.repo, ["worktree", "prune"]);
		} catch {
			// 忽略清理失败。
		}
	}
	try {
		await fs.promises.unlink(metadataPath(info.path));
	} catch {
		// 元数据可能不存在。
	}
}

/**
 * 收尾 worktree：有改动则提交到新分支并删除工作树，无改动直接删除。
 * 失败时也尝试删除工作树；未提交的改动会丢失，调用方需在文档中说明。
 */
export async function finalizeWorktree(info: WorktreeInfo, label: string): Promise<WorktreeInfo> {
	let dirty: string;
	let currentHead: string | undefined;
	try {
		dirty = await git(info.path, ["status", "--porcelain"]);
		if (info.baseCommit) currentHead = await git(info.path, ["rev-parse", "HEAD"]);
	} catch (error) {
		throw new Error(`worktree 状态检查失败（保留 ${info.path}）：${(error as Error).message}`);
	}
	const hasNewCommits = Boolean(info.baseCommit && currentHead && currentHead !== info.baseCommit);
	if (!dirty && !hasNewCommits) {
		await removeWorktree(info);
		return info;
	}
	const branch = `pi-agent-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
	try {
		if (dirty) {
			await git(info.path, ["add", "-A"]);
			await git(info.path, [
				"-c",
				"user.name=pi-agent",
				"-c",
				"user.email=pi-agent@local",
				"commit",
				"-m",
				`pi-agent: ${label}`,
			]);
		}
		await git(info.path, ["branch", branch]);
	} catch (error) {
		// 保留工作树，避免提交失败时把改动一并删掉。
		throw new Error(`worktree 收尾失败（保留 ${info.path}）：${(error as Error).message}`);
	}
	await removeWorktree(info);
	return { ...info, branch, mergeCommand: `git merge ${branch}` };
}

export interface WorktreeEntry {
	path: string;
	dirty: boolean;
	error?: string;
}

/** 列出 worktree 根下的目录，检查是否干净。 */
export async function listWorktrees(root = worktreeRoot()): Promise<WorktreeEntry[]> {
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(root, { withFileTypes: true });
	} catch {
		return [];
	}
	const result: WorktreeEntry[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const dir = path.join(root, entry.name);
		try {
			const status = await git(dir, ["status", "--porcelain"]);
			result.push({ path: dir, dirty: status.trim().length > 0 });
		} catch (error) {
			result.push({ path: dir, dirty: false, error: (error as Error).message });
		}
	}
	return result;
}

/**
 * 清理已退出进程留下的干净工作树；活跃进程或 dirty 工作树保留。
 * 在每次派发 worktree 任务时自动调用，不需要手动清理。
 */
export async function cleanupOrphanedWorktrees(
	root = worktreeRoot(),
): Promise<{ removed: string[]; skipped: WorktreeEntry[] }> {
	const entries = await listWorktrees(root);
	const removed: string[] = [];
	const skipped: WorktreeEntry[] = [];
	for (const entry of entries) {
		const metadata = await readMetadata(entry.path);
		// 活跃进程的 worktree 即使干净也不能动。
		if (metadata && processAlive(metadata.pid)) {
			skipped.push(entry);
			continue;
		}
		if (entry.dirty || entry.error) {
			skipped.push(entry);
			continue;
		}
		if (!metadata) {
			// 旧版本或手工创建的目录没有元数据；只清理超过 24 小时的干净工作树。
			try {
				const stat = await fs.promises.stat(entry.path);
				if (Date.now() - stat.mtimeMs < 24 * 60 * 60 * 1000) {
					skipped.push(entry);
					continue;
				}
			} catch {
				skipped.push(entry);
				continue;
			}
		}
		try {
			const common = await git(entry.path, ["rev-parse", "--git-common-dir"]);
			const repo = path.dirname(path.resolve(entry.path, common));
			await git(repo, ["worktree", "remove", entry.path]);
			try {
				await fs.promises.unlink(metadataPath(entry.path));
			} catch {
				// 元数据可能不存在。
			}
			removed.push(entry.path);
		} catch (error) {
			skipped.push({ ...entry, error: (error as Error).message });
		}
	}
	return { removed, skipped };
}
