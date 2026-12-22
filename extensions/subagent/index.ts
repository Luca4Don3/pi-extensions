/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { cleanupArtifacts } from "./artifact.js";
import { registerAuditCommand, registerDoctorCommand, registerJobsCommand } from "./commands.js";
import { executeSubagent } from "./execute.js";
import {
	BackgroundJobsParams,
	ContactSupervisorParams,
	SubagentInboxParams,
	SubagentMessageParams,
	SubagentParams,
} from "./params.js";
import { renderCall, renderResult } from "./render.js";
import { executeBackgroundJobs } from "./background-tool.js";
import { cancelAllBackgroundJobs, refreshParentLiveStatus } from "./background.js";
import { stopAllLiveSessions } from "./live-runner.js";
import { attachParentStatusSink, clearParentStatusSink } from "./live-status.js";
import {
	appendMailboxMessage,
	MAILBOX_JOB_ID_ENV,
	readMailboxMessages,
	waitForSupervisorReply,
} from "./mailbox.js";
import { listBackgroundJobs } from "./background.js";
import { resolveTeamMessageTargets } from "./team.js";
import { detectUpstreamPiSubagents } from "./upstream.js";
import { HANDBACK_ENV } from "./env.js";
import { HANDBACK_DESCRIPTION, HANDBACK_TOOL, HandbackParams } from "./handback.js";

export {
	ALLOWED_AGENTS_ENV,
	DEPTH_ENV,
	JOB_ID_ENV,
	MAX_DEPTH_ENV,
	SKIP_ACCEPTANCE_ENV,
	TRUST_PROJECT_AGENTS_ENV,
	buildChildEnvironment,
	readAllowedAgents,
	readSubagentDepth,
	readTrustProjectAgents,
	resolveMaxDepth,
} from "./env.js";
export { MAX_CONCURRENCY_ENV, resolveSharedConcurrency } from "./limiter.js";
export { formatAvailableAgents, parseStructuredOutput } from "./format.js";

export default function (pi: ExtensionAPI) {
	// 扩展加载时清理过期落盘文件；失败不影响加载，且避免纯模块 import 产生磁盘副作用。
	void cleanupArtifacts().catch(() => {});
	// 主会话不注册只能由后台 job 子进程使用的工具，避免占描述 token 并在调用时必然报错。
	const mailboxJobId = process.env[MAILBOX_JOB_ID_ENV]?.trim();
	const supervisorEnabled =
		Boolean(mailboxJobId) && process.env.PI_SUBAGENT_SUPERVISOR_DISABLED !== "1";

	// 只有父代理声明 handback 时才注册；主会话与未声明的子代理不占工具描述。
	if (process.env[HANDBACK_ENV] === "1") {
		pi.registerTool({
			name: HANDBACK_TOOL,
			label: "Handback",
			description: HANDBACK_DESCRIPTION,
			parameters: HandbackParams,
			execute: async (_toolCallId, params) => ({
				content: [{ type: "text" as const, text: `Handback recorded（${params.status ?? "done"}）。` }],
				details: { ...params },
			}),
		});
	}

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate one self-contained task to a specialized subagent that runs with its own context window.",
			"",
			"Use it when the raw output would flood your context and you will not need the details later (repo-wide recon, long command output, multi-file search), when several genuinely independent investigations can run at once, or when you want a focused review/plan pass.",
			"Do it yourself when the change is local to a file you already know, the answer is already in your context, the step needs the user's confirmation, or delegation would just add a round trip.",
			"",
			"Cost: each call spawns a separate pi process that cannot see your conversation unless you set forkTurns to include a bounded snapshot of recent parent text, so the task must be self-contained; the reply is a compressed summary and startup adds latency.",
			"",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			"",
			"Codemode decision: codemode is opt-in per subagent task and is not inherited from this session. Before delegating, decide whether the subagent should use it. Set codemode: true for broad exploration, many independent tool calls, or large outputs a script can filter; leave it off for narrow single-file work. In parallel/chain, decide per task or step. Agents may default it on; pass codemode: false to override when the task does not need it.",
			"Project-local agents need host trust via PI_SUBAGENT_TRUST_PROJECT_AGENTS; confirmProjectAgents is only a request, never authorization.",
		].join("\n"),
		promptSnippet:
			"Delegate a self-contained task to an isolated subagent when raw output would flood your context; choose among discovered agents by their description",
		promptGuidelines: [
			"Never delegate before understanding the problem — survey just enough yourself to write a self-contained task, then hand off the expensive part.",
			"Use parallel mode only for genuinely independent tasks that share neither files nor ordering; otherwise run them one at a time.",
			"Use chain mode only when each step consumes the previous step's output on the same target (e.g. agent A → agent B → agent C). Do not run a chain as a ritual for routine changes.",
			"Set forkTurns only when the child genuinely needs recent parent context; it can include sensitive conversation text.",
			"If a subagent returns an unclear or insufficient summary, re-run it with a narrower task instead of guessing from the summary.",
			"Use background only for independent long-running work; do not poll. Rely on the completion notification or subagent-jobs wait. Background supports only single mode.",
			"Subagents run locally without SSH access; remote deployment and server operations belong in the main session.",
		],

		parameters: SubagentParams,

		execute: (_toolCallId, params, signal, onUpdate, ctx) =>
			executeSubagent(pi, params, signal, onUpdate, ctx),
		renderCall,
		renderResult,
	});

	pi.registerTool({
		name: "subagent-jobs",
		label: "Subagent Jobs",
		description: [
			"Inspect or control background subagents started with subagent background:true.",
			"Use wait only when you need the result before continuing; otherwise rely on the completion notification. Reply when a child asks through contact_supervisor.",
		].join("\n"),
		promptSnippet: "Inspect, wait for, or cancel background subagents",
		promptGuidelines: [
			"Do not poll a background subagent. Use subagent-jobs wait (bounded timeout) when its result is needed, or continue other work and let the completion notification arrive.",
		],
		parameters: BackgroundJobsParams,
		execute: async (_toolCallId, params, signal) => {
			const result = await executeBackgroundJobs(params, signal);
			return {
				content: [{ type: "text" as const, text: result.text }],
				details: { action: params.action, jobId: params.jobId },
				isError: result.isError,
			};
		},
	});

	if (supervisorEnabled) pi.registerTool({
		name: "contact_supervisor",
		label: "Contact Supervisor",
		description: [
			"Ask the parent agent a blocking question and wait for its reply.",
			"Only available inside a non-live background subagent. Use it when you genuinely need a decision, missing context, or approval that you cannot infer from the task.",
			"State the blocker, what you already tried, and the options; the parent sees the question in a notification and answers through subagent-jobs reply.",
		].join("\n"),
		parameters: ContactSupervisorParams,
		execute: async (toolCallId, params, signal) => {
			const jobId = process.env[MAILBOX_JOB_ID_ENV]?.trim();
			if (!jobId) {
				return {
					content: [{ type: "text" as const, text: "contact_supervisor 只能在普通后台子代理中使用；前台或 live 子代理无法在轮内等待父代理。" }],
					details: { jobId: "", questionId: "", replyId: "" },
					isError: true,
				};
			}
			if (process.env.PI_SUBAGENT_SUPERVISOR_DISABLED === "1") {
				return {
					content: [{ type: "text" as const, text: "当前子代理（live 会话）不支持 contact_supervisor；请直接在结果中说明阻塞点。" }],
					details: { jobId, questionId: "", replyId: "" },
					isError: true,
				};
			}
			const questionId = toolCallId || `question-${Date.now()}`;
			const text = params.context?.trim()
				? `${params.question.trim()}\n\n上下文：${params.context.trim()}`
				: params.question.trim();
			appendMailboxMessage(jobId, {
				from: jobId,
				to: "parent",
				text,
				kind: "question",
				questionId,
			});
			const reply = await waitForSupervisorReply(jobId, questionId, {
				timeoutMs: params.timeoutMs ?? 600_000,
				signal,
			});
			if (!reply) {
				return {
					content: [{ type: "text" as const, text: "等待父代理回复超时；请继续可独立完成的部分，或在最终结果中说明阻塞点。" }],
					details: { jobId, questionId, replyId: "" },
					isError: true,
				};
			}
			return {
				content: [{ type: "text" as const, text: `父代理回复：${reply.text}` }],
				details: { jobId, questionId, replyId: reply.id },
			};
		},
	});

	if (mailboxJobId) pi.registerTool({
		name: "subagent-message",
		label: "Message Parent / Team",
		description:
			'Send a message from this subagent to its parent job mailbox, a sibling teammate (jobId or agent name), or broadcast to all active teammates with to: "team".',
		parameters: SubagentMessageParams,
		execute: async (_toolCallId, params) => {
			const jobId = process.env[MAILBOX_JOB_ID_ENV]?.trim();
			if (!jobId) throw new Error("subagent-message 只能在后台 job 子进程中使用。");
			const resolution = resolveTeamMessageTargets({
				senderJobId: jobId,
				target: params.to,
				jobs: listBackgroundJobs(),
			});
			if (resolution.error) throw new Error(resolution.error);
			if (resolution.targets.length === 0) {
				const message = appendMailboxMessage(jobId, {
					from: jobId,
					text: params.text,
				});
				return {
					content: [{ type: "text" as const, text: `消息已发送（${message.id}）。` }],
					details: {
						jobId,
						targetId: undefined as string | undefined,
						targetIds: [] as string[],
						broadcast: false,
						messageId: message.id,
					},
				};
			}
			const recordTarget = resolution.isBroadcast ? `team:${resolution.team ?? ""}` : resolution.targets[0];
			const message = appendMailboxMessage(jobId, {
				from: jobId,
				to: recordTarget,
				text: params.text,
			});
			for (const targetId of resolution.targets) {
				if (targetId !== jobId) {
					appendMailboxMessage(targetId, { from: jobId, to: targetId, text: params.text });
				}
			}
			const summary = resolution.isBroadcast
				? `已向团队 ${resolution.team} 广播消息（${message.id}，送达 ${resolution.targets.length} 个成员：${resolution.targets.join(", ")}）。`
				: `消息已发送（${message.id}） → ${resolution.targets[0]}。`;
			return {
				content: [{ type: "text" as const, text: summary }],
				details: {
					jobId,
					targetId: resolution.targets[0],
					targetIds: resolution.targets,
					broadcast: resolution.isBroadcast,
					messageId: message.id,
				},
			};
		},
	});

	if (mailboxJobId) pi.registerTool({
		name: "subagent-inbox",
		label: "Subagent Inbox",
		description: "Read mailbox messages sent to this subagent by its parent or other agents.",
		parameters: SubagentInboxParams,
		execute: async (_toolCallId, params) => {
			const jobId = process.env[MAILBOX_JOB_ID_ENV]?.trim();
			if (!jobId) throw new Error("subagent-inbox 只能在后台 job 子进程中使用。");
			const messages = readMailboxMessages(jobId)
				.filter((message) => message.from !== jobId && message.ts > (params.afterTs ?? 0))
				.slice(-20);
			const text = messages.length === 0
				? "没有新消息。"
				: messages.map((message) => `- ${message.from}${message.to ? ` → ${message.to}` : ""}: ${message.text}`).join("\n");
			return { content: [{ type: "text" as const, text }], details: { jobId, count: messages.length } };
		},
	});

	if (typeof pi.on === "function") {
		pi.on("session_start", (_event, ctx) => {
			if (ctx.hasUI && ctx.ui) {
				attachParentStatusSink(ctx.ui);
				refreshParentLiveStatus(true);
			}
			const upstream = detectUpstreamPiSubagents(undefined, ctx.cwd);
			if (upstream.found) {
				ctx.ui.notify(
					`检测到上游 pi-subagents 同时安装（${upstream.source}）。两者都会注册 subagent 工具，结果可能取决于加载顺序；请只保留一个。`,
					"warning",
				);
			}
		});
	}

	// 当前进程退出时取消后台任务，避免留下孤儿进程。
	if (typeof pi.on === "function") {
		pi.on("session_shutdown", async () => {
			cancelAllBackgroundJobs();
			// 等待 live worktree 提交/清理完成，避免进程退出时丢失收尾。
			await stopAllLiveSessions();
			clearParentStatusSink();
		});
	}

	registerDoctorCommand(pi);
	registerAuditCommand(pi);
	registerJobsCommand(pi);
}
