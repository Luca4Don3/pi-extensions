import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	addMailboxMessage,
	cancelBackgroundJob,
	getBackgroundJob,
	listBackgroundJobs,
	queueBackgroundTask,
	type BackgroundJob,
} from "./background.js";
import { compactText, withArtifactNote } from "./format.js";
import { getFinalOutput } from "./message-output.js";
import type { BackgroundJobsParamsType } from "./params.js";
import { isLiveSession, sendLiveTask, stopLiveSession } from "./live-runner.js";
import { appendMailboxMessage, countMailboxMessages, readMailboxMessages, waitForMailboxMessage } from "./mailbox.js";

const DEFAULT_WAIT_TIMEOUT_MS = 300_000;

function statusLabel(job: BackgroundJob): string {
	if (job.status === "running") return "running";
	if (job.status === "completed") return "completed";
	if (job.status === "cancelled") return "cancelled";
	if (job.status === "interrupted") return "interrupted";
	return `failed${job.error ? `: ${job.error}` : ""}`;
}

function formatJob(job: BackgroundJob, includeOutput = false): string {
	const elapsed = ((job.finishedAt ?? Date.now()) - job.startedAt) / 1000;
	const lines = [
		`- ${job.id} · ${job.agent} · ${statusLabel(job)} · ${elapsed.toFixed(1)}s · ${job.path}${job.parentJobId ? ` · parent=${job.parentJobId}` : ""}${job.followUps.length ? ` · queued=${job.followUps.length}` : ""}${job.mailbox.length ? ` · mailbox=${job.mailbox.length}` : ""}`,
		`  task: ${job.task.replace(/\s+/g, " ").trim().slice(0, 160)}`,
	];
	if (!includeOutput) return lines.join("\n");
	if (job.error) lines.push(`  error: ${job.error}`);
	const output = job.result
		? getFinalOutput(job.result.messages)
		: (job.resultText ?? "");
	const compact = compactText(output, 3000, "background output") || "(no output)";
	lines.push("", job.result ? withArtifactNote(compact, job.result) : compact);
	const failureKind = job.result?.failureKind ?? job.failureKind;
	if (failureKind) lines.push("", `failureKind: ${failureKind}`);
	if (!job.result && job.artifactPath) lines.push("", `artifact: ${job.artifactPath}`);
	if (job.worktreeBranch) lines.push("", `worktree branch: ${job.worktreeBranch}`);
	if (job.worktreeMergeCommand) lines.push(`merge: ${job.worktreeMergeCommand}`);
	const mailbox = readMailboxMessages(job.id);
	const mailboxMessages = mailbox.length > 0
		? mailbox
		: job.mailbox.map((message) => ({
			...message,
			id: "",
			from: message.from ?? "parent",
			kind: undefined,
			questionId: undefined,
			replyTo: undefined,
		}));
	if (mailboxMessages.length > 0) {
		lines.push("", `mailbox (${mailboxMessages.length}):`);
		for (const message of mailboxMessages.slice(-5)) {
			lines.push(`- ${message.from}: ${message.text.replace(/\s+/g, " ").slice(0, 160)}`);
		}
	}
	const questions = mailboxMessages.filter((message) => message.kind === "question");
	const replied = new Set(
		mailboxMessages
			.filter((message) => message.kind === "reply" && message.replyTo)
			.map((message) => message.replyTo),
	);
	const pending = questions.filter((message) => message.questionId && !replied.has(message.questionId));
	if (pending.length > 0) {
		lines.push("", `待回复问题 (${pending.length}): ${pending.map((message) => message.questionId).join(", ")}`);
	}
	return lines.join("\n");
}

export function formatJobTree(jobs: readonly BackgroundJob[]): string {
	const byParent = new Map<string | undefined, BackgroundJob[]>();
	const ids = new Set(jobs.map((job) => job.id));
	for (const job of jobs) {
		const parent = job.parentJobId && ids.has(job.parentJobId) ? job.parentJobId : undefined;
		const children = byParent.get(parent) ?? [];
		children.push(job);
		byParent.set(parent, children);
	}
	const lines: string[] = [];
	const walk = (parent: string | undefined, depth: number, seen: Set<string>) => {
		for (const job of byParent.get(parent) ?? []) {
			if (seen.has(job.id)) continue;
			seen.add(job.id);
			const handback = job.status === "completed" && job.resultText
				? ` · ${job.resultText.replace(/\s+/g, " ").slice(0, 80)}`
				: "";
			const mailbox = readMailboxMessages(job.id);
			const replies = new Set(
				mailbox.filter((message) => message.kind === "reply" && message.replyTo).map((message) => message.replyTo),
			);
			const pendingQuestions = mailbox.filter(
				(message) => message.kind === "question" && message.questionId && !replies.has(message.questionId),
			).length;
			const questionMark = pendingQuestions > 0 ? ` · 待回复=${pendingQuestions}` : "";
			lines.push(`${"  ".repeat(depth)}- ${job.id} · ${job.agent} · ${statusLabel(job)} · ${job.task.replace(/\s+/g, " ").slice(0, 60)}${questionMark}${handback}`);
			walk(job.id, depth + 1, seen);
		}
	};
	walk(undefined, 0, new Set());
	return lines.join("\n");
}

function requireJob(id: string | undefined): BackgroundJob | string {
	if (!id) return "必须提供 jobId。";
	const job = getBackgroundJob(id);
	return job ?? `未找到后台任务：${id}`;
}

async function waitForJob(job: BackgroundJob, timeoutMs: number, signal?: AbortSignal): Promise<void> {
	if (job.status !== "running" || !job.promise || signal?.aborted) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		await Promise.race([
			job.promise,
			new Promise<void>((resolve) => {
				onAbort = () => resolve();
				signal?.addEventListener("abort", onAbort, { once: true });
				timer = setTimeout(resolve, Math.max(100, Math.floor(timeoutMs)));
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}

/** 执行 `subagent-jobs` 的四种动作。 */
export async function executeBackgroundJobs(
	params: BackgroundJobsParamsType,
	signal?: AbortSignal,
): Promise<{ text: string; isError: boolean }> {
	if (params.action === "list") {
		const jobs = listBackgroundJobs();
		if (jobs.length === 0) return { text: "没有后台 subagent 任务。", isError: false };
		return { text: `后台任务（${jobs.length}）：\n${jobs.map((job) => formatJob(job)).join("\n")}`, isError: false };
	}
	if (params.action === "tree") {
		const jobs = listBackgroundJobs();
		return { text: `后台任务树（${jobs.length}）：\n${formatJobTree(jobs)}`, isError: false };
	}
	if (params.action === "graph") {
		const jobs = listBackgroundJobs();
		return {
			text: JSON.stringify(
				jobs.map((job) => ({
					id: job.id,
					parentJobId: job.parentJobId,
					rootJobId: job.rootJobId,
					depth: job.depth,
					path: job.path,
					resumedFromJobId: job.resumedFromJobId,
					agent: job.agent,
					status: job.status,
					sessionId: job.sessionId,
					worktreeBranch: job.worktreeBranch,
					mailbox: countMailboxMessages(job.id),
				})),
				null,
				2,
			),
			isError: false,
		};
	}
	if (params.action === "inbox") {
		const job = requireJob(params.jobId);
		if (typeof job === "string") return { text: job, isError: true };
		const messages = readMailboxMessages(job.id).filter((message) => message.ts > (params.afterTs ?? 0));
		return {
			text: messages.length === 0
				? `${job.id} 没有 mailbox 消息。`
				: `${job.id} mailbox：\n${messages.map((message) => `- ${message.from}: ${message.text}`).join("\n")}`,
			isError: false,
		};
	}
	if (params.action === "wait_agent") {
		const job = requireJob(params.jobId);
		if (typeof job === "string") return { text: job, isError: true };
		const message = await waitForMailboxMessage(job.id, {
			timeoutMs: params.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
			from: params.fromJobId,
			afterTs: params.afterTs ?? Date.now(),
			signal,
		});
		if (signal?.aborted) return { text: `已取消等待 ${job.id} 的 mailbox 消息。`, isError: true };
		return message
			? { text: `收到 ${message.from} 的消息：${message.text}`, isError: false }
			: { text: `等待 ${job.id} 的 mailbox 消息超时。`, isError: true };
	}
	const job = requireJob(params.jobId);
	if (typeof job === "string") return { text: job, isError: true };
	if (params.action === "close") {
		if (!job.live || !isLiveSession(job.id)) {
			return { text: `${job.id} 不是运行中的 live session。`, isError: true };
		}
		await stopLiveSession(job.id);
		const updated = getBackgroundJob(job.id);
		return { text: formatJob(updated ?? job, true), isError: false };
	}
	if (params.action === "status") {
		return { text: formatJob(job, true), isError: job.status === "failed" };
	}
	if (params.action === "cancel" || params.action === "interrupt") {
		const cancelled = cancelBackgroundJob(job.id);
		if (job.live && cancelled) await stopLiveSession(job.id);
		return {
			text: cancelled
				? `已请求取消 ${job.id}；用 status/wait 确认最终状态。`
				: `${job.id} 当前不是运行中状态（${job.status}）。`,
			isError: !cancelled,
		};
	}
	if (params.action === "reply") {
		if (!params.replyTo?.trim()) return { text: "reply 需要提供 replyTo（问题 ID）。", isError: true };
		if (!params.text?.trim()) return { text: "reply 需要提供 text。", isError: true };
		const message = appendMailboxMessage(job.id, {
			from: "parent",
			to: job.id,
			text: params.text.trim(),
			kind: "reply",
			replyTo: params.replyTo.trim(),
		});
		return {
			text: `已回复 ${job.id} 的问题 ${params.replyTo.trim()}（${message.id}）。子代理会继续运行。`,
			isError: false,
		};
	}
	if (params.action === "message") {
		if (!params.text?.trim()) return { text: "message 需要提供 text。", isError: true };
		const added = addMailboxMessage(job.id, params.text.trim(), params.fromJobId);
		if (!added) return { text: `未找到后台任务：${job.id}`, isError: true };
		appendMailboxMessage(job.id, {
			from: params.fromJobId?.trim() || "parent",
			to: job.id,
			text: params.text.trim(),
		});
		if (job.live) {
			const live = sendLiveTask(job.id, params.text.trim());
			if (live !== "not-live") {
				return {
					text: live === "steered" ? "已记录 mailbox 并向运行中的 live job 发送 steer。" : "已记录 mailbox 并在同一 session 启动下一轮。",
					isError: false,
				};
			}
		}
		if (job.status === "running") {
			const queued = queueBackgroundTask(job.id, params.text.trim());
			if (queued === "queued") return { text: "已记录 mailbox 并排队到当前 job。", isError: false };
		}
		return { text: "已记录 mailbox；目标当前不在运行，可用 taskId 继续。", isError: false };
	}
	if (params.action === "send") {
		if (!params.task?.trim()) return { text: "send 需要提供 task。", isError: true };
		if (job.live) {
			const live = sendLiveTask(job.id, params.task.trim());
			if (live !== "not-live") {
				return {
					text: live === "steered"
						? `已向 ${job.id} 的当前运行发送 steer；当前轮会包含这条指令。`
						: `已在 ${job.id} 的同一 session 上启动下一轮。`,
					isError: false,
				};
			}
		}
		const queued = queueBackgroundTask(job.id, params.task.trim());
		if (queued === "queued") {
			return {
				text: `已排队到 ${job.id}；当前任务完成后会用同一个子会话继续执行，并发送通知。`,
				isError: false,
			};
		}
		if (queued === "full") return { text: `${job.id} 的排队任务已达上限。`, isError: true };
		return { text: `${job.id} 当前不是运行中状态；请用 subagent taskId 续聊。`, isError: true };
	}
	const timeoutMs = params.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
	await waitForJob(job, timeoutMs, signal);
	return {
		text: formatJob(job, true),
		isError: job.status === "failed",
	};
}

/** 完成通知：以 custom message 进入父会话，空闲时可触发一轮响应。 */
export function notifyBackgroundJob(pi: ExtensionAPI, job: BackgroundJob): void {
	if (typeof pi.sendMessage !== "function") return;
	const output = job.result ? compactText(getFinalOutput(job.result.messages), 3000, "background output") : "";
	const text = [
		`[后台 subagent ${job.id} · ${job.agent} · ${job.status}]`,
		job.error ? `错误：${job.error}` : output || "(无输出)",
		"",
		`可用 subagent-jobs 查看：{ "action": "status", "jobId": "${job.id}" }`,
	].join("\n");
	try {
		void Promise.resolve(
			pi.sendMessage(
				{
					customType: "subagent-background",
					content: text,
					display: true,
					details: { jobId: job.id, agent: job.agent, status: job.status },
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			),
		).catch(() => {});
	} catch {
		// 通知失败不影响任务结果；仍可通过 subagent-jobs 查询。
	}
}

/** 子代理通过 contact_supervisor 提问时，给父会话发一条可回复的通知。 */
export function notifySupervisorQuestion(
	pi: ExtensionAPI,
	job: BackgroundJob,
	question: { questionId: string; question: string },
): void {
	if (typeof pi.sendMessage !== "function") return;
	const text = [
		`[子代理 ${job.id} · ${job.agent} 提问]`,
		question.question,
		"",
		`回复：subagent-jobs({ "action": "reply", "jobId": "${job.id}", "replyTo": "${question.questionId}", "text": "..." })`,
	].join("\n");
	try {
		void Promise.resolve(
			pi.sendMessage(
				{
					customType: "subagent-question",
					content: text,
					display: true,
					details: { jobId: job.id, questionId: question.questionId, agent: job.agent },
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			),
		).catch(() => {});
	} catch {
		// 通知失败不影响子代理等待；仍可用 subagent-jobs status 查看。
	}
}
