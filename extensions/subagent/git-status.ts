import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_GIT_STATUS_CHARS = 4096;

/**
 * 读取当前目录的 git status 快照；非 git 仓库、命令失败或空状态返回 undefined。
 * 只用于提示上下文，不能作为权限边界。
 */
export async function readGitStatus(cwd: string): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("git", ["status", "--short", "--branch"], {
			cwd,
			encoding: "utf8",
			timeout: 5000,
			maxBuffer: 1024 * 1024,
		});
		const text = stdout.trim();
		if (!text) return undefined;
		return text.length > MAX_GIT_STATUS_CHARS
			? `${text.slice(0, MAX_GIT_STATUS_CHARS)}\n[git status truncated]`
			: text;
	} catch {
		return undefined;
	}
}
