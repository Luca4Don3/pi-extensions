import * as fs from "node:fs";
import * as path from "node:path";

export const DEFAULT_READ_MAX_BYTES = 16 * 1024;
export const DEFAULT_READ_TOTAL_BYTES = 48 * 1024;

export interface PreloadedFiles {
	text: string;
	loaded: string[];
	missing: string[];
	truncated: boolean;
}

/**
 * 读取 agent 声明的预读文件。只允许 cwd 内的相对路径或 cwd 下绝对路径，
 * 单个文件与总量都有上限，避免把系统提示撑爆。
 */
export async function readDefaultReads(
	cwd: string,
	files: readonly string[],
	limits: { maxFileBytes?: number; maxTotalBytes?: number } = {},
): Promise<PreloadedFiles> {
	const maxFileBytes = limits.maxFileBytes ?? DEFAULT_READ_MAX_BYTES;
	const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_READ_TOTAL_BYTES;
	const root = path.resolve(cwd);
	const loaded: string[] = [];
	const missing: string[] = [];
	const sections: string[] = [];
	let remaining = maxTotalBytes;
	let truncated = false;

	for (const raw of files) {
		const file = raw.trim();
		if (!file) continue;
		const resolved = path.resolve(root, file);
		if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
			missing.push(file);
			continue;
		}
		try {
			const stat = await fs.promises.stat(resolved);
			if (!stat.isFile()) {
				missing.push(file);
				continue;
			}
			// 防止 cwd 内 symlink 指向外部。
			const realRoot = await fs.promises.realpath(root).catch(() => root);
			const realFile = await fs.promises.realpath(resolved).catch(() => resolved);
			if (realFile !== realRoot && !realFile.startsWith(`${realRoot}${path.sep}`)) {
				missing.push(file);
				continue;
			}
			const limit = Math.max(0, Math.min(maxFileBytes, remaining));
			const handle = await fs.promises.open(resolved, "r");
			let body: string;
			try {
				const buffer = Buffer.alloc(limit);
				const { bytesRead } = await handle.read(buffer, 0, limit, 0);
				body = buffer.subarray(0, bytesRead).toString("utf8");
				if (stat.size > bytesRead) truncated = true;
			} finally {
				await handle.close();
			}
			remaining -= Buffer.byteLength(body, "utf8");
			loaded.push(file);
			sections.push(`### ${file}\n\n\`\`\`\n${body.trimEnd()}\n\`\`\``);
			if (remaining <= 0) {
				truncated = true;
				break;
			}
		} catch {
			missing.push(file);
		}
	}

	if (sections.length === 0 && missing.length === 0) {
		return { text: "", loaded, missing, truncated };
	}
	const lines = ["## Preloaded files", ""];
	if (truncated) lines.push("（内容已按上限截断）", "");
	lines.push(...sections);
	if (missing.length > 0) {
		lines.push("", "### 未找到", ...missing.map((file) => `- ${file}`));
	}
	return { text: lines.join("\n"), loaded, missing, truncated };
}
