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

/** 在当前 git 仓库上创建 detached worktree。 */
export async function createWorktree(cwd: string): Promise<WorktreeInfo> {
	let repo: string;
	try {
		repo = await git(cwd, ["rev-parse", "--show-toplevel"]);
	} catch {
		throw new Error("worktree: 当前目录不是 git 仓库");
	}
	const root = worktreeRoot();
	await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
	const dir = path.join(root, `${Date.now()}-${randomUUID().slice(0, 8)}`);
	try {
		await git(repo, ["worktree", "add", "--detach", dir, "HEAD"]);
	} catch (error) {
		throw new Error(`worktree 创建失败：${(error as Error).message}`);
	}
	return { path: dir, repo };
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
}

/**
 * 收尾 worktree：有改动则提交到新分支并删除工作树，无改动直接删除。
 * 失败时也尝试删除工作树；未提交的改动会丢失，调用方需在文档中说明。
 */
export async function finalizeWorktree(info: WorktreeInfo, label: string): Promise<WorktreeInfo> {
	let dirty: string;
	try {
		dirty = await git(info.path, ["status", "--porcelain"]);
	} catch (error) {
		throw new Error(`worktree 状态检查失败（保留 ${info.path}）：${(error as Error).message}`);
	}
	if (!dirty) {
		await removeWorktree(info);
		return info;
	}
	const branch = `pi-agent-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
	try {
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
		await git(info.path, ["branch", branch]);
	} catch (error) {
		// 保留工作树，避免提交失败时把改动一并删掉。
		throw new Error(`worktree 收尾失败（保留 ${info.path}）：${(error as Error).message}`);
	}
	await removeWorktree(info);
	return { ...info, branch, mergeCommand: `git merge ${branch}` };
}
