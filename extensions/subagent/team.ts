/**
 * Agent Teams：团队成员表（sibling roster）构造、同级消息路由（含团队广播）与团队视图格式化。
 */

import type { BackgroundJob } from "./background.js";
import { countMailboxMessages } from "./mailbox.js";

const TEAM_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_ROSTER_MEMBERS = 12;
const MAX_TASK_PREVIEW = 100;

export interface TeamMemberSummary {
	id: string;
	agent: string;
	status: string;
	task: string;
	live?: boolean;
	team?: string;
}

/** 校验并规范化团队名称；非法时返回错误信息。 */
export function normalizeTeamName(raw: string | undefined): { name?: string; error?: string } {
	if (raw === undefined) return {};
	const trimmed = raw.trim();
	if (!trimmed) return { error: "team 名称不能为空。" };
	if (!TEAM_NAME_RE.test(trimmed)) {
		return { error: `team 名称非法（仅允许 1–64 位字母、数字、.、_、-）：${trimmed}` };
	}
	return { name: trimmed };
}

function compactTask(task: string): string {
	const clean = task.replace(/\s+/g, " ").trim();
	if (clean.length <= MAX_TASK_PREVIEW) return clean;
	return `${clean.slice(0, MAX_TASK_PREVIEW - 1)}…`;
}

/** 生成注入子代理系统提示的 Agent Team 成员表与通信指南。 */
export function buildTeamRosterPrompt(options: {
	team: string;
	selfJobId: string;
	selfAgent: string;
	members: readonly TeamMemberSummary[];
}): string {
	const { team, selfJobId, selfAgent, members } = options;
	const siblings = members.filter((m) => m.id !== selfJobId);
	const lines: string[] = [
		`## Agent Team Roster (${team})`,
		"",
		`You are member \`${selfJobId}\` (role: \`${selfAgent}\`) of team \`${team}\`.`,
	];
	if (siblings.length === 0) {
		lines.push("No other teammates are registered yet.");
	} else {
		lines.push("", "Teammates:");
		for (const member of siblings.slice(0, MAX_ROSTER_MEMBERS)) {
			const mode = member.live ? ", live" : "";
			lines.push(
				`- \`${member.id}\` · \`${member.agent}\` (${member.status}${mode}): ${compactTask(member.task)}`,
			);
		}
		if (siblings.length > MAX_ROSTER_MEMBERS) {
			lines.push(`- … +${siblings.length - MAX_ROSTER_MEMBERS} more teammates`);
		}
	}
	lines.push(
		"",
		"Team communication:",
		"- Use `subagent-message` with `to: \"<jobId or agent>\"` to send a direct message to a teammate.",
		"- Use `subagent-message` with `to: \"team\"` to broadcast an update to all active teammates in this team.",
		"- Use `subagent-message` without `to` to report back to the parent session.",
		"- Use `subagent-inbox` to read messages from teammates or the parent.",
	);
	return lines.join("\n");
}

/**
 * 解析 `subagent-message` 的投递目标：
 * - 空目标：仅写入自身邮箱供父代理读取；
 * - `to: "team"`：广播给同 team 内除自身外所有运行中的成员；
 * - 显式 jobId / agent 名：优先精确 jobId，其次同 team 内运行中/历史成员，最后回退全局匹配。
 */
export function resolveTeamMessageTargets(options: {
	senderJobId: string;
	target?: string;
	jobs: readonly TeamMemberSummary[];
}): { targets: string[]; isBroadcast: boolean; team?: string; error?: string } {
	const { senderJobId, jobs } = options;
	const targetName = options.target?.trim();
	const sender = jobs.find((job) => job.id === senderJobId);

	if (!targetName) {
		return { targets: [], isBroadcast: false, team: sender?.team };
	}

	if (targetName.toLowerCase() === "team") {
		if (!sender?.team) {
			return {
				targets: [],
				isBroadcast: true,
				error: "当前任务未加入任何 team，无法向 team 广播。",
			};
		}
		const peers = jobs.filter(
			(job) => job.team === sender.team && job.id !== senderJobId && job.status === "running",
		);
		if (peers.length === 0) {
			return {
				targets: [],
				isBroadcast: true,
				team: sender.team,
				error: `团队 ${sender.team} 中没有其他运行中的成员。`,
			};
		}
		return {
			targets: peers.map((job) => job.id),
			isBroadcast: true,
			team: sender.team,
		};
	}

	// 1. 精确 jobId 匹配
	const byId = jobs.filter((job) => job.id === targetName);
	if (byId.length === 1) {
		return { targets: [byId[0].id], isBroadcast: false, team: sender?.team };
	}

	// 2. 同 team 优先按 agent 名匹配（排除自身）
	if (sender?.team) {
		const sameTeamRunning = jobs.filter(
			(job) =>
				job.team === sender.team &&
				job.id !== senderJobId &&
				job.agent === targetName &&
				job.status === "running",
		);
		if (sameTeamRunning.length === 1) {
			return { targets: [sameTeamRunning[0].id], isBroadcast: false, team: sender.team };
		}
		if (sameTeamRunning.length > 1) {
			return {
				targets: [],
				isBroadcast: false,
				team: sender.team,
				error: `消息目标不唯一（团队 ${sender.team} 中有多个运行中的 ${targetName}，请改用 jobId）：${sameTeamRunning.map((j) => j.id).join(", ")}`,
			};
		}
		const sameTeamAll = jobs.filter(
			(job) => job.team === sender.team && job.id !== senderJobId && job.agent === targetName,
		);
		if (sameTeamAll.length === 1) {
			return { targets: [sameTeamAll[0].id], isBroadcast: false, team: sender.team };
		}
	}

	// 3. 全局回退：优先匹配运行中的任务
	const runningByAgent = jobs.filter((job) => job.agent === targetName && job.status === "running");
	const matches =
		runningByAgent.length > 0 ? runningByAgent : jobs.filter((job) => job.agent === targetName);
	if (matches.length !== 1) {
		return {
			targets: [],
			isBroadcast: false,
			team: sender?.team,
			error: matches.length === 0 ? `未找到消息目标：${targetName}` : `消息目标不唯一：${targetName}`,
		};
	}
	return { targets: [matches[0].id], isBroadcast: false, team: sender?.team };
}

/** 格式化单个 team 的成员视图或全部 team 列表。 */
export function formatTeamOverview(jobs: readonly BackgroundJob[], team?: string): string {
	if (team) {
		const members = jobs.filter((job) => job.team === team);
		if (members.length === 0) return `未找到团队：${team}`;
		const running = members.filter((job) => job.status === "running").length;
		const lines = [`团队 ${team}（${members.length} 成员，运行中 ${running}）：`];
		for (const job of members) {
			const elapsed = (((job.finishedAt ?? Date.now()) - job.startedAt) / 1000).toFixed(1);
			const mailboxCount = countMailboxMessages(job.id) || job.mailbox.length;
			const extra = [
				job.live ? "live" : "",
				mailboxCount ? `mailbox=${mailboxCount}` : "",
				job.worktreeBranch ? `branch=${job.worktreeBranch}` : "",
			]
				.filter(Boolean)
				.join(" · ");
			lines.push(
				`- ${job.id} · ${job.agent} · ${job.status} · ${elapsed}s${extra ? ` · ${extra}` : ""}`,
				`  task: ${compactTask(job.task)}`,
			);
		}
		return lines.join("\n");
	}

	const grouped = new Map<string, BackgroundJob[]>();
	for (const job of jobs) {
		if (!job.team) continue;
		const list = grouped.get(job.team) ?? [];
		list.push(job);
		grouped.set(job.team, list);
	}
	if (grouped.size === 0) return "当前没有已注册的 agent team。";
	const lines = [`Agent Teams（${grouped.size}）：`];
	for (const [name, members] of grouped.entries()) {
		const running = members.filter((job) => job.status === "running").length;
		const roles = members.map((job) => `${job.agent}(${job.id})`).join(", ");
		lines.push(`- ${name}: ${members.length} 成员（运行中 ${running}）— ${roles}`);
	}
	return lines.join("\n");
}
