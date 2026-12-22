import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentConfig, AgentConflict } from "./agents.js";
import { worktreeRoot } from "./worktree.js";
import type { AgentLintIssue } from "./lint.js";

export interface DoctorArtifactStats {
	root: string;
	sessions: number;
	files: number;
	bytes: number;
}

export interface WorktreeStats {
	root: string;
	count: number;
	oldestAgeMs?: number;
}

export async function collectWorktreeStats(root = worktreeRoot()): Promise<WorktreeStats> {
	const stats: WorktreeStats = { root, count: 0 };
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(root, { withFileTypes: true });
	} catch {
		return stats;
	}
	const now = Date.now();
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		stats.count++;
		try {
			const stat = await fs.promises.stat(path.join(root, entry.name));
			const age = now - stat.mtimeMs;
			if (stats.oldestAgeMs === undefined || age > stats.oldestAgeMs) stats.oldestAgeMs = age;
		} catch {
			// 忽略并发删除。
		}
	}
	return stats;
}

export interface DoctorInput {
	cwd: string;
	agents: AgentConfig[];
	projectAgentsDir: string | null;
	maxConcurrency: { raw: string | undefined; effective: number; active: number; queued: number };
	depth: { current: number; max: number };
	artifacts: DoctorArtifactStats;
	/** 静态检查发现的问题。 */
	issues?: AgentLintIssue[];
	/** 同名 agent 被覆盖的记录。 */
	conflicts?: AgentConflict[];
	/** 关键环境变量的原始值与生效值。 */
	environment?: { key: string; raw?: string; effective: string }[];
	/** 内置角色名，用于标注被覆盖的定义。 */
	builtinNames?: string[];
	/** worktree 残留统计。 */
	worktrees?: WorktreeStats;
	/** 标签汇总。 */
	tagSummary?: { tag: string; agents: string[] }[];
	/** 未声明 tags 的 agent。 */
	untaggedAgents?: string[];
	/** Magpie 的 Pi 子代理默认值。 */
	magpie?: {
		defaultModel?: string;
		defaultProvider?: string;
		defaultThinking?: string;
		agentOverrides: number;
		providerOverrides: number;
	};
	/** 同时安装的上游 pi-subagents。 */
	upstream?: { source?: string };
	/** 子进程入口解析结果，便于嵌入宿主排查。 */
	cli?: { subagent: string; live: string };
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

/** 统计落盘目录：会话子目录数、文件数与总字节。 */
export async function collectArtifactStats(root: string): Promise<DoctorArtifactStats> {
	const stats: DoctorArtifactStats = { root, sessions: 0, files: 0, bytes: 0 };
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(root, { withFileTypes: true });
	} catch {
		return stats;
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		stats.sessions++;
		let files: string[];
		try {
			files = await fs.promises.readdir(path.join(root, entry.name));
		} catch {
			continue;
		}
		for (const file of files) {
			try {
				const stat = await fs.promises.stat(path.join(root, entry.name, file));
				if (!stat.isFile()) continue;
				stats.files++;
				stats.bytes += stat.size;
			} catch {
				// 并发清理时忽略。
			}
		}
	}
	return stats;
}

function formatAge(ms: number): string {
	if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
	if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟`;
	if (ms < 86_400_000) return `${(ms / 3_600_000).toFixed(1)} 小时`;
	return `${(ms / 86_400_000).toFixed(1)} 天`;
}

function formatAgent(agent: AgentConfig, builtinNames: readonly string[] = []): string {
	const parts = [`- ${agent.name} (${agent.source})`];
	if (agent.model) parts.push(`model=${agent.model}`);
	if (agent.tools === undefined) {
		parts.push(agent.codemode === true ? "tools=继承默认（含 codemode）" : "tools=继承默认（不含 codemode）");
	} else if (agent.tools.length === 0) parts.push("tools=none");
	else parts.push(`tools=${agent.tools.join(",")}`);
	if (agent.allowedSubagents?.length) parts.push(`allowed=${agent.allowedSubagents.join(",")}`);
	if (agent.verify) parts.push(`verify="${agent.verify}"`);
	if (agent.verifyTimeoutMs) parts.push(`verifyTimeoutMs=${agent.verifyTimeoutMs}`);
	if (agent.timeoutMs) parts.push(`timeoutMs=${agent.timeoutMs}`);
	if (agent.maxTurns) parts.push(`maxTurns=${agent.maxTurns}`);
	if (agent.maxConcurrency) parts.push(`maxConcurrency=${agent.maxConcurrency}`);
	if (agent.tags?.length) parts.push(`tags=${agent.tags.join(",")}`);
	if (agent.writes !== undefined) parts.push(`writes=${agent.writes}`);
	if (agent.worktree !== undefined) parts.push(`worktree=${agent.worktree}`);
	if (agent.output) parts.push(`output=${agent.output}${agent.outputSchema ? "(schema)" : ""}`);
	if (agent.defaultReads?.length) parts.push(`defaultReads=${agent.defaultReads.length}`);
	if (agent.unsetEnv?.length) parts.push(`unsetEnv=${agent.unsetEnv.length}`);
	if (agent.codemode !== undefined) parts.push(`codemode=${agent.codemode ? "on" : "off"}`);
	if (agent.forkTurns !== undefined) parts.push(`forkTurns=${agent.forkTurns}`);
	if (agent.disallowedTools?.length) parts.push(`disallowed=${agent.disallowedTools.join(",")}`);
	if (agent.gitStatus) parts.push("gitStatus=on");
	if (agent.maxTaskChars) parts.push(`maxTaskChars=${agent.maxTaskChars}`);
	if (agent.denyTaskPatterns?.length) parts.push(`denyTaskPatterns=${agent.denyTaskPatterns.length}`);
	if (agent.requiresApproval) parts.push("approval=required");
	if (agent.inputClassifier) parts.push(`classifier=${agent.inputClassifier.model}`);
	if (agent.source !== "builtin" && builtinNames.includes(agent.name)) parts.push("覆盖 builtin");
	if (agent.handback) parts.push("handback=on");
	if (agent.skills === "inherit") parts.push("skills=inherit");
	else if (agent.skills && agent.skills.length === 0) parts.push("skills=none");
	else if (agent.skills?.length) parts.push(`skills=${agent.skills.join(",")}`);
	if (agent.inheritContextFiles === false) parts.push("context=none");
	if (agent.extensions === "none") parts.push("extensions=none");
	return parts.join(" · ");
}

/** 生成面向用户的诊断文本；纯函数，便于离线测试。 */
export function formatDoctorReport(input: DoctorInput): string {
	const lines: string[] = ["Subagent 诊断", ""];
	lines.push(`- 工作目录: ${input.cwd}`);
	lines.push(
		`- 项目 agent 目录: ${input.projectAgentsDir ?? "未找到（.pi/agents）"}`,
	);
	lines.push(`- agent 数量: ${input.agents.length}`);
	const raw = input.maxConcurrency.raw?.trim();
	lines.push(
		`- 并发: ${input.maxConcurrency.effective}（${
			raw ? `env=${raw}` : "env 未设置"
		}），运行 ${input.maxConcurrency.active}，排队 ${input.maxConcurrency.queued}`,
	);
	lines.push(
		`- 嵌套: 当前 ${input.depth.current}，最大 ${
			input.depth.max === 0 ? "不限（0）" : input.depth.max
		}`,
	);
	lines.push(
		`- 结果落盘: ${input.artifacts.root}（${input.artifacts.sessions} 个会话，${input.artifacts.files} 个文件，${formatBytes(
			input.artifacts.bytes,
		)}）`,
	);
	if (input.worktrees) {
		const oldest =
			input.worktrees.oldestAgeMs !== undefined ? `，最旧约 ${formatAge(input.worktrees.oldestAgeMs)}` : "";
		lines.push(
			input.worktrees.count > 0
				? `- worktree 残留: ${input.worktrees.count} 个${oldest}（${input.worktrees.root}）；下次派发 worktree 任务时自动清理 clean 残留，dirty 保留`
				: "- worktree 残留: 无",
		);
	}
	if (input.agents.length === 0) {
		lines.push("", "没有发现 agent 定义。检查 ~/.pi/agent/agents/*.md 或 .pi/agents/*.md。");
	} else {
		lines.push("", "Agents:");
		for (const agent of input.agents) lines.push(formatAgent(agent, input.builtinNames));
	}
	if (input.issues?.length) {
		lines.push("", "配置问题:");
		for (const issue of input.issues) lines.push(`- ${issue.agent}: ${issue.message}`);
	}
	if (input.conflicts?.length) {
		lines.push("", "同名覆盖:");
		for (const conflict of input.conflicts) {
			lines.push(`- ${conflict.name}: ${conflict.winnerSource} 覆盖 ${conflict.overriddenSource}`);
		}
	}
	if (input.tagSummary?.length) {
		lines.push("", "标签:");
		for (const { tag, agents } of input.tagSummary) {
			lines.push(`- ${tag}: ${agents.length}（${agents.join(", ")}）${agents.length > 1 ? " · agentTags 会歧义" : ""}`);
		}
	}
	if (input.untaggedAgents?.length) {
		lines.push("", `无标签: ${input.untaggedAgents.join(", ")}`);
	}
	if (input.magpie) {
		lines.push(
			`- Magpie 子代理默认: model=${input.magpie.defaultModel ?? "(未设置)"}，provider=${input.magpie.defaultProvider ?? "(未设置)"}，thinking=${input.magpie.defaultThinking ?? "(未设置)"}，agentOverrides=${input.magpie.agentOverrides}，providerOverrides=${input.magpie.providerOverrides}`,
		);
	}
	if (input.upstream) {
		lines.push(`- 上游 pi-subagents 同时安装: ${input.upstream.source ?? "(未知路径)"}；两个实现都会注册 subagent，请只保留一个`);
	}
	if (input.cli) {
		lines.push(`- 子代理入口: ${input.cli.subagent}`);
		lines.push(`- live 入口: ${input.cli.live}`);
	}
	if (input.environment?.length) {
		lines.push("", "环境:");
		for (const item of input.environment) {
			const raw = item.raw?.trim();
			lines.push(`- ${item.key}=${raw ? raw : "(未设置)"} → ${item.effective}`);
		}
	}
	return lines.join("\n");
}
