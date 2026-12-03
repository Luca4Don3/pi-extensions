import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { formatUsageStats, type UsageStats } from "./usage.js";

/** 完整输出达到该字节数时才落盘，避免为每个小结果写文件。 */
export const ARTIFACT_THRESHOLD_BYTES = 20 * 1024;
/** 落盘内容的硬上限，防止超大输出耗尽磁盘。 */
export const MAX_ARTIFACT_BYTES = 1024 * 1024;

export interface ArtifactInput {
	sessionId: string;
	agent: string;
	task: string;
	output: string;
	model?: string;
	usage?: UsageStats;
}

export interface ArtifactResult {
	path: string;
	bytes: number;
	truncated: boolean;
}

function safeSegment(value: string, fallback = "unknown"): string {
	const safe = value
		.replace(/[^\w.-]+/g, "_")
		.replace(/\.{2,}/g, "_")
		.replace(/^[._]+|[._]+$/g, "");
	return safe || fallback;
}

/** 结果落盘目录：系统临时目录下的会话级子目录。 */
export function artifactDirectory(sessionId: string): string {
	return path.join(os.tmpdir(), "pi-subagent-outputs", safeSegment(sessionId, "session"));
}

/** 输出是否达到落盘阈值（按 UTF-8 字节数）。 */
export function shouldPersistOutput(output: string, threshold = ARTIFACT_THRESHOLD_BYTES): boolean {
	return Buffer.byteLength(output, "utf8") >= threshold;
}

/** 生成带元数据头的结果文件内容；超出上限时截断并标记。 */
export function formatArtifact(
	input: ArtifactInput & { createdAt?: Date },
): { content: string; truncated: boolean } {
	const header = [
		"# Subagent output",
		"",
		`- agent: ${input.agent}`,
		`- model: ${input.model ?? "(inherited)"}`,
		input.usage ? `- usage: ${formatUsageStats(input.usage)}` : undefined,
		`- task: ${input.task.replace(/\s+/g, " ").trim()}`,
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
		body = Buffer.from(body, "utf8").subarray(0, limit).toString("utf8");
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
