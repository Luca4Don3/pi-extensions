import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { formatUsageStats, type UsageStats } from "./usage.js";

/** 完整输出达到该字节数时才落盘，避免为每个小结果写文件。 */
export const ARTIFACT_THRESHOLD_BYTES = 20 * 1024;
/** 落盘内容的硬上限，防止超大输出耗尽磁盘。 */
export const MAX_ARTIFACT_BYTES = 1024 * 1024;
/** 落盘文件的保留时长：超过该年龄的文件在启动时清理。 */
export const DEFAULT_ARTIFACT_MAX_AGE_DAYS = 7;
export const ARTIFACT_MAX_AGE_DAYS_ENV = "PI_SUBAGENT_ARTIFACT_MAX_AGE_DAYS";

/** 读取保留天数；未设置或非法值回退默认 7 天。 */
export function artifactMaxAgeMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[ARTIFACT_MAX_AGE_DAYS_ENV]?.trim();
	const days = Number(raw);
	const effective = Number.isFinite(days) && days > 0 ? days : DEFAULT_ARTIFACT_MAX_AGE_DAYS;
	return effective * 24 * 60 * 60 * 1000;
}

/** 落盘根目录；可用 PI_SUBAGENT_ARTIFACT_DIR 覆盖（主要用于测试与自定义位置）。 */
export function artifactRoot(): string {
	return process.env.PI_SUBAGENT_ARTIFACT_DIR?.trim() || path.join(os.tmpdir(), "pi-subagent-outputs");
}

export interface ArtifactInput {
	sessionId: string;
	agent: string;
	task: string;
	output: string;
	model?: string;
	usage?: UsageStats;
	/** ok 或 failed(kind)；写入头部，便于区分成功与失败结果。 */
	status?: string;
}

export interface ArtifactResult {
	path: string;
	bytes: number;
	truncated: boolean;
}

const MAX_SAFE_SEGMENT_CHARS = 80;

function safeSegment(value: string, fallback = "unknown"): string {
	const safe = value
		.replace(/[^\w.-]+/g, "_")
		.replace(/\.{2,}/g, "_")
		.replace(/^[._]+|[._]+$/g, "");
	if (!safe) return fallback;
	if (safe.length <= MAX_SAFE_SEGMENT_CHARS) return safe;
	const hash = createHash("sha256").update(value).digest("hex").slice(0, 8);
	return `${safe.slice(0, MAX_SAFE_SEGMENT_CHARS - 9)}-${hash}`;
}

/** 结果落盘目录：系统临时目录下的会话级子目录。 */
export function artifactDirectory(sessionId: string): string {
	return path.join(artifactRoot(), safeSegment(sessionId, "session"));
}

/** 输出是否达到落盘阈值（按 UTF-8 字节数）。 */
export function shouldPersistOutput(output: string, threshold = ARTIFACT_THRESHOLD_BYTES): boolean {
	return Buffer.byteLength(output, "utf8") >= threshold;
}

/** 按 UTF-8 字节上限截断，避免劈开多字节字符或超出字节上限。 */
function sliceUtf8Bytes(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	let end = maxBytes;
	// 退过末尾的 UTF-8 continuation bytes (10xxxxxx)。
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
	// 若退到的首字节需要更多字节才完整，也一并退掉。
	if (end > 0) {
		const lead = buf[end];
		let expected = 1;
		if ((lead & 0xe0) === 0xc0) expected = 2;
		else if ((lead & 0xf0) === 0xe0) expected = 3;
		else if ((lead & 0xf8) === 0xf0) expected = 4;
		if (end + expected > maxBytes) {
			// lead 在截断边界之前但完整字符会越界，丢弃该不完整字符。
		} else {
			end = maxBytes;
		}
	}
	return buf.subarray(0, end).toString("utf8");
}

const MAX_ARTIFACT_TASK_CHARS = 1000;

/** 生成带元数据头的结果文件内容；超出上限时截断并标记。 */
export function formatArtifact(
	input: ArtifactInput & { createdAt?: Date },
): { content: string; truncated: boolean } {
	const cleanTask = input.task.replace(/\s+/g, " ").trim();
	const taskLine =
		cleanTask.length > MAX_ARTIFACT_TASK_CHARS
			? `${cleanTask.slice(0, MAX_ARTIFACT_TASK_CHARS)}...`
			: cleanTask;
	const header = [
		"# Subagent output",
		"",
		`- agent: ${input.agent}`,
		`- model: ${input.model ?? "(inherited)"}`,
		`- status: ${input.status ?? "ok"}`,
		input.usage ? `- usage: ${formatUsageStats(input.usage)}` : undefined,
		`- task: ${taskLine}`,
		`- generated: ${(input.createdAt ?? new Date()).toISOString()}`,
		"",
		"---",
		"",
	]
		.filter((line): line is string => line !== undefined)
		.join("\n");
	const limit = Math.max(0, MAX_ARTIFACT_BYTES - Buffer.byteLength(header, "utf8"));
	let body = input.output;
	let truncated = false;
	if (Buffer.byteLength(body, "utf8") > limit) {
		truncated = true;
		body = sliceUtf8Bytes(body, limit);
	}
	return { content: header + body, truncated };
}

/** 写入结果文件；调用方负责吞掉失败，不能影响主流程。 */
export async function writeArtifact(input: ArtifactInput): Promise<ArtifactResult> {
	const dir = artifactDirectory(input.sessionId);
	await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
	const { content, truncated } = formatArtifact(input);
	const filePath = path.join(dir, `${Date.now()}-${safeSegment(input.agent)}-${randomUUID().slice(0, 8)}.md`);
	await fs.promises.writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
	return { path: filePath, bytes: Buffer.byteLength(content, "utf8"), truncated };
}

/** 运行审计记录：每任务一行，写入会话目录的 runs.jsonl。 */
export interface AuditRecord {
	agent: string;
	task: string;
	exitCode: number;
	failureKind?: string;
	stopReason?: string;
	tokens: number;
	costUsd: number;
	durationMs: number;
	artifactPath?: string;
	maxTurns?: number;
	worktreeBranch?: string;
	acceptance?: "passed" | "failed";
	structured?: boolean;
}

/** 审计文件阈值：超过后轮转为 runs.1.jsonl。 */
export const AUDIT_MAX_BYTES = 1024 * 1024;
/** 审计开关：设为 off 时不写 runs.jsonl。 */
export const AUDIT_ENV = "PI_SUBAGENT_AUDIT";

export function auditEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[AUDIT_ENV]?.trim().toLowerCase() !== "off";
}

let auditQueue: Promise<void> = Promise.resolve();

/**
 * 追加一行审计记录；调用方负责吞掉失败。
 * 同进程内串行化，避免并发 append 与轮转竞争。
 */
export async function appendAudit(
	sessionId: string,
	record: AuditRecord,
	options: { maxBytes?: number } = {},
): Promise<void> {
	if (!auditEnabled()) return;
	const write = async () => {
		const dir = artifactDirectory(sessionId);
		await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
		const file = path.join(dir, "runs.jsonl");
		const maxBytes = options.maxBytes ?? AUDIT_MAX_BYTES;
		try {
			const stat = await fs.promises.stat(file);
			if (stat.size >= maxBytes) {
				const rotateLock = path.join(dir, "runs.rotate.lock");
				let locked = false;
				try {
					await fs.promises.writeFile(rotateLock, String(process.pid), { flag: "wx", mode: 0o600 });
					locked = true;
				} catch (lockErr) {
					// 其他进程正在轮转；若锁文件陈旧超过 30 秒则清理，否则短等待轮转完成再追加，避免写进旧 inode 或触发 Windows rename EBUSY。
					if ((lockErr as NodeJS.ErrnoException).code === "EEXIST") {
						try {
							const lockStat = await fs.promises.stat(rotateLock);
							if (Date.now() - lockStat.mtimeMs > 30_000) {
								await fs.promises.unlink(rotateLock);
							} else {
								for (let attempt = 0; attempt < 6; attempt++) {
									await new Promise((r) => setTimeout(r, 50));
									if (!fs.existsSync(rotateLock)) break;
								}
							}
						} catch {
							// 忽略。
						}
					}
				}
				if (locked) {
					try {
						const fresh = await fs.promises.stat(file);
						if (fresh.size >= maxBytes) {
							await fs.promises.rename(file, path.join(dir, "runs.1.jsonl"));
						}
					} finally {
						await fs.promises.unlink(rotateLock).catch(() => {});
					}
				}
			}
		} catch {
			// 文件不存在时直接追加。
		}
		const line = `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`;
		await fs.promises.appendFile(file, line, { encoding: "utf8", mode: 0o600 });
	};
	const next = auditQueue.then(write, write);
	auditQueue = next.catch(() => {});
	return next;
}

/**
 * 清理过期结果文件，并在目录变空时删除它。
 * 默认在扩展加载时调用一次；任何错误都被忽略，不影响主流程。
 */
export async function cleanupArtifacts(
	options: { root?: string; maxAgeMs?: number; now?: number } = {},
): Promise<number> {
	const root = options.root ?? artifactRoot();
	const maxAgeMs = options.maxAgeMs ?? artifactMaxAgeMs();
	const now = options.now ?? Date.now();
	let removed = 0;
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(root, { withFileTypes: true });
	} catch {
		return 0;
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const dir = path.join(root, entry.name);
		let files: string[];
		try {
			files = await fs.promises.readdir(dir);
		} catch {
			continue;
		}
		let remaining = 0;
		for (const file of files) {
			const filePath = path.join(dir, file);
			try {
				// 使用 lstat 不跟随符号链接，避免误删或误判外部目标文件。
				const stat = await fs.promises.lstat(filePath);
				if (stat.isSymbolicLink() || !stat.isFile()) {
					remaining++;
					continue;
				}
				if (now - stat.mtimeMs > maxAgeMs) {
					await fs.promises.unlink(filePath);
					removed++;
				} else {
					remaining++;
				}
			} catch {
				// 并发清理或权限问题：跳过该文件。
			}
		}
		if (remaining === 0) {
			try {
				await fs.promises.rmdir(dir);
			} catch {
				// 目录非空或被并发占用：保留。
			}
		}
	}
	return removed;
}
