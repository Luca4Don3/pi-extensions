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

function isWithinRoot(root: string, target: string): boolean {
	const rel = path.relative(root, target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** 裁掉末尾不完整的 UTF-8 多字节序列，避免产生 U+FFFD 污染文本和字节计数。 */
function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
	if (buf.length === 0) return buf;
	let i = buf.length - 1;
	// 回退跳过连续字节 10xxxxxx（最多 3 个）。
	let cont = 0;
	while (i >= 0 && cont < 3 && (buf[i] & 0xc0) === 0x80) {
		i--;
		cont++;
	}
	if (i < 0) return buf.subarray(0, 0);
	const lead = buf[i];
	let expected = 1;
	if ((lead & 0x80) === 0) expected = 1;
	else if ((lead & 0xe0) === 0xc0) expected = 2;
	else if ((lead & 0xf0) === 0xe0) expected = 3;
	else if ((lead & 0xf8) === 0xf0) expected = 4;
	const actual = buf.length - i;
	return actual < expected ? buf.subarray(0, i) : buf;
}

/** 计算比正文中任意连续反引号更长的围栏，防止预读文件闭合代码块注入系统提示。 */
function codeFenceFor(body: string): string {
	let maxRun = 2;
	for (const match of body.matchAll(/`+/g)) {
		if (match[0].length > maxRun) maxRun = match[0].length;
	}
	return "`".repeat(maxRun + 1);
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
	const normalizedFiles = files.map((raw) => raw.trim()).filter(Boolean);
	const loaded: string[] = [];
	const missing: string[] = [];
	const sections: string[] = [];
	let remaining = maxTotalBytes;
	let truncated = false;
	const realRoot = await fs.promises.realpath(root).catch(() => root);

	for (let index = 0; index < normalizedFiles.length; index++) {
		const file = normalizedFiles[index];
		const resolved = path.resolve(root, file);
		if (!isWithinRoot(root, resolved)) {
			missing.push(file);
			continue;
		}
		try {
			// 防止 cwd 内 symlink 指向外部；必须通过 realpath 校验并打开真实路径。
			const realFile = await fs.promises.realpath(resolved);
			if (!isWithinRoot(realRoot, realFile)) {
				missing.push(file);
				continue;
			}
			const limit = Math.max(0, Math.min(maxFileBytes, remaining));
			const handle = await fs.promises.open(realFile, "r");
			let body: string;
			let bytesConsumed = 0;
			try {
				const stat = await handle.stat();
				if (!stat.isFile()) {
					missing.push(file);
					continue;
				}
				const buffer = Buffer.alloc(limit);
				let offset = 0;
				while (offset < limit) {
					const { bytesRead } = await handle.read(buffer, offset, limit - offset, offset);
					if (bytesRead <= 0) break;
					offset += bytesRead;
				}
				const slice = stat.size > offset ? trimIncompleteUtf8Tail(buffer.subarray(0, offset)) : buffer.subarray(0, offset);
				bytesConsumed = slice.length;
				body = slice.toString("utf8");
				if (stat.size > bytesConsumed) truncated = true;
			} finally {
				await handle.close();
			}
			remaining -= bytesConsumed;
			loaded.push(file);
			const content = body.trimEnd();
			const fence = codeFenceFor(content);
			sections.push(`### ${file}\n\n${fence}\n${content}\n${fence}`);
			if (remaining <= 0) {
				if (index < normalizedFiles.length - 1) truncated = true;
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
