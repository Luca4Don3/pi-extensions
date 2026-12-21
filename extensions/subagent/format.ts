import * as os from "node:os";
import type { Message } from "@earendil-works/pi-ai";
import type { AgentConfig } from "./agents.js";
import { DEFAULT_MAX_OUTPUT_CHARS } from "./constants.js";
import { getFinalOutput } from "./message-output.js";
import type { SingleResult } from "./types.js";

export function compactText(text: string, maxChars = DEFAULT_MAX_OUTPUT_CHARS, label = "output"): string {
	const normalized = text.trim();
	if (normalized.length <= maxChars) return normalized;
	if (maxChars <= 200) return normalized.slice(0, maxChars);
	const marker = `\n\n[${label} truncated: ${normalized.length - maxChars} chars omitted. Ask for full output only if necessary.]\n\n`;
	const head = Math.max(80, Math.floor((maxChars - marker.length) * 0.7));
	const tail = Math.max(40, maxChars - marker.length - head);
	return normalized.slice(0, head).trimEnd() + marker + normalized.slice(-tail).trimStart();
}

export function buildSubagentOutputPolicy(maxOutputChars: number): string {
	return [
		"",
		"## Subagent output policy",
		`- Return a compact handoff summary. Target: ${maxOutputChars} characters for the complete reply, including JSON syntax and paths. Exceeding this limit truncates the handoff.`,
		"- Preserve the output format required by the task or agent (for example, a valid JSON object). Focus on: result, changed/relevant files, blockers, verification, and next action.",
		"- Cite file paths, symbols, and line ranges to describe code — keeps output compact and actionable.",
		"- When details will not fit, cite sources or, only when authorized, save a report and return its path. Never hide blockers or verification failures to meet the budget.",
		"",
		"## 语言规则（最高优先级）",
		"- 所有思考和输出全部使用简体中文。代码、CLI 命令、文件路径、技术术语保持原样。",
		"- JSON 字段名（如 status/summary/changed）可用英文，字段值中的描述性文本使用中文。",
		"- 保持纯中文正文风格，中英混杂时立即回到中文。",
	].join("\n");
}

/** 解析 output: json 的输出；允许常见的 Markdown JSON 围栏。 */
export function parseStructuredOutput(text: string): unknown {
	const trimmed = text.trim();
	try {
		return JSON.parse(trimmed);
	} catch {
		// 继续尝试围栏形式。
	}
	// 手动剥离围栏，避免正则回溯（CodeQL 会标记 ReDoS）。
	if (trimmed.startsWith("```")) {
		const firstNewline = trimmed.indexOf("\n");
		const end = trimmed.lastIndexOf("```");
		if (firstNewline > 0 && end > firstNewline) {
			const header = trimmed.slice(3, firstNewline).trim().toLowerCase();
			if (header === "" || header === "json") {
				try {
					return JSON.parse(trimmed.slice(firstNewline + 1, end).trim());
				} catch {
					// 落到下面的统一错误。
				}
			}
		}
	}
	throw new Error("无法解析为 JSON");
}

export function formatDuration(ms: number): string {
	if (ms % 60000 === 0) return `${ms / 60000} 分钟`;
	if (ms % 1000 === 0) return `${ms / 1000} 秒`;
	return `${ms} 毫秒`;
}

export function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	const safeArgs = args && typeof args === "object" ? args : {};
	const asString = (value: unknown, fallback: string) =>
		typeof value === "string" && value.length > 0 ? value : fallback;

	switch (toolName) {
		case "bash": {
			const command = asString(safeArgs.command, "...");
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = asString(safeArgs.file_path ?? safeArgs.path, "...");
			const filePath = shortenPath(rawPath);
			const offset = typeof safeArgs.offset === "number" ? safeArgs.offset : undefined;
			const limit = typeof safeArgs.limit === "number" ? safeArgs.limit : undefined;
			let text = themeFg("accent", filePath);
			if (offset !== undefined || limit !== undefined) {
				const startLine = offset ?? 1;
				const endLine = limit !== undefined ? startLine + limit - 1 : "";
				text += themeFg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = asString(safeArgs.file_path ?? safeArgs.path, "...");
			const filePath = shortenPath(rawPath);
			const content = typeof safeArgs.content === "string" ? safeArgs.content : "";
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = asString(safeArgs.file_path ?? safeArgs.path, "...");
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = asString(safeArgs.path, ".");
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = asString(safeArgs.pattern, "*");
			const rawPath = asString(safeArgs.path, ".");
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = typeof safeArgs.pattern === "string" ? safeArgs.pattern : "";
			const rawPath = asString(safeArgs.path, ".");
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			let argsStr = "";
			try {
				argsStr = JSON.stringify(args) ?? "";
			} catch {
				argsStr = "";
			}
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

/** 父代理优先看到的文本：handback.summary 优先于 assistant 最后一条文本。 */
export function resultOutput(result: SingleResult): string {
	return result.handback?.summary || getFinalOutput(result.messages);
}

export function compactResultForDetails(result: SingleResult, maxChars: number): SingleResult {
	const output = compactText(resultOutput(result), maxChars, "subagent output");
	return {
		...result,
		task: compactText(result.task, 800, "task"),
		stderr: compactText(result.stderr, 800, "stderr"),
		messages: output
			? [
					{
						role: "assistant",
						content: [{ type: "text", text: output }],
						model: result.model,
						stopReason: result.stopReason,
						errorMessage: result.errorMessage,
					} as Message,
				]
			: [],
	};
}

/** 给模型面向的文本追加落盘路径；没有 artifact 时原样返回。 */
export function withArtifactNote(text: string, result: SingleResult): string {
	if (!result.artifactPath) return text;
	const label = result.artifactTruncated ? "完整输出已截断保存" : "完整输出已保存";
	return `${text}\n\n[${label}: ${result.artifactPath}]`;
}

/** 给模型面向的文本追加 worktree 分支信息。 */
export function withWorktreeNote(text: string, result: SingleResult): string {
	if (!result.worktree?.branch) return text;
	return `${text}\n\n[改动已提交到分支 ${result.worktree.branch}；合并: ${result.worktree.mergeCommand}]`;
}

export type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

export function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

export function formatAvailableAgents(agents: readonly AgentConfig[]): string {
	if (agents.length === 0) {
		return "none（未发现 agent；请在 ~/.pi/agent/agents/*.md 或 .pi/agents/*.md 创建，示例见插件 examples/agents/）";
	}
	return agents.map((agent) => `${agent.name} (${agent.source})`).join(", ");
}

