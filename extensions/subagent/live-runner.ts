/**
 * RPC 长连接后台子代理（live）。
 *
 * 与默认的一次性 JSON 子进程不同，这里用 RpcClient 保持子进程存活，允许
 * 运行中 steer，或在空闲时用同一 session 继续。写任务在每一轮持有写锁；
 * verify、JSON 输出契约与 handback 按轮执行；worktree 在 close/退出时收尾提交。
 */

import type { Message } from "@earendil-works/pi-ai";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./agents.js";
import { buildChildEnvironment, readSubagentDepth } from "./env.js";
import {
	buildBoundedSystemPrompt,
	buildSharedCliArgs,
	cleanupTempPromptFile,
	validateHandbackConfig,
	writeTempPromptFile,
} from "./launch-spec.js";
import {
	applyAcceptanceContract,
	applyEmptyOutputCheck,
	applyHandbackContract,
	applyOutputSchemaContract,
} from "./post-run.js";
import { resolvePiCliPath } from "./pi-cli.js";
import { extractProgressFromRpcEvent, type LiveProgress } from "./live-status.js";
import { getWriteLock } from "./write-lock.js";
import type { AcceptanceExec } from "./acceptance.js";
import type { ResolvedModelConfig } from "./model-config.js";
import { accumulateUsage, buildUsageRecord, createUsageStats } from "./usage.js";
import type { RecordUsage, SingleResult } from "./types.js";

export interface LiveCallbacks {
	onRunning: () => void;
	onProgress?: (progress: Partial<LiveProgress>) => void;
	onResult: (result: SingleResult) => void | Promise<void>;
	onError: (error: unknown) => void;
	onPromise: (promise: Promise<void>) => void;
	onStopped?: () => void;
}

export interface LiveInput {
	jobId: string;
	agent: AgentConfig;
	agentName: string;
	task: string;
	cwd: string;
	modelConfig: ResolvedModelConfig;
	maxOutputChars: number;
	parentContext?: string;
	teamRoster?: string;
	codemode?: boolean;
	timeoutMs: number;
	session: { id: string; dir: string };
	signal?: AbortSignal;
	recordUsage?: RecordUsage;
	maxTurns?: number;
	writes?: boolean;
	verify?: string;
	verifyTimeoutMs?: number;
	exec?: AcceptanceExec;
	skipAcceptance?: boolean;
	output?: "json";
	outputSchema?: string;
	/** 停止 live 会话时的额外清理（例如 worktree 收尾）。 */
	onStop?: () => Promise<void>;
}

type LivePhase = "idle" | "prompting" | "postprocessing";

interface LiveSession {
	jobId: string;
	client: RpcClient;
	input: LiveInput;
	callbacks: LiveCallbacks;
	previousCount: number;
	phase: LivePhase;
	/** 串行化该会话上的全部 runTurn，杜绝并发进入同一 RpcClient。 */
	tail: Promise<void>;
	promise: Promise<void>;
	tempDir: string;
	tempPromptPath: string;
	/** stop 时取消 idle 等待，避免留下 30 分钟定时器。 */
	stopController: AbortController;
	/** 解绑外部 job.controller.signal 监听。 */
	detachExternalSignal?: () => void;
}

const sessions = new Map<string, LiveSession>();
/** 记录在途的 stop 操作，确保 cancel 与 session_shutdown 都能真正等待 client.stop 与 worktree 收尾。 */
const stopping = new Map<string, Promise<void>>();

async function buildArgs(input: LiveInput): Promise<{ args: string[]; tempDir: string; tempPromptPath: string }> {
	const { agent, cwd, modelConfig } = input;
	const handbackError = validateHandbackConfig(agent);
	if (handbackError) throw new Error(handbackError);
	const extraIncludeTools =
		input.jobId && agent.extensions !== "none" ? ["subagent-message", "subagent-inbox"] : [];
	const sharedCli = buildSharedCliArgs({
		agent,
		skillCwd: cwd,
		modelConfig,
		requestedCodemode: input.codemode,
		session: input.session,
		extraIncludeTools,
		// live 无法在轮内转发 supervisor 提问。
		extraExcludeTools: ["contact_supervisor"],
	});
	if (sharedCli.missingSkills.length > 0) {
		throw new Error(
			`找不到技能：${sharedCli.missingSkills.join(", ")}。检查 .pi/skills、.agents/skills 或用户 skills 目录；也可以改用路径。`,
		);
	}
	const prompt = await buildBoundedSystemPrompt({
		agent,
		cwd,
		maxOutputChars: input.maxOutputChars,
		parentContext: input.parentContext,
		teamRoster: input.teamRoster,
	});
	const temp = await writeTempPromptFile(agent.name, prompt, "pi-subagent-rpc-");
	const args = [...sharedCli.args, "--append-system-prompt", temp.filePath];
	return { args, tempDir: temp.dir, tempPromptPath: temp.filePath };
}

function makeResult(input: LiveInput, task: string, messages: Message[]): SingleResult {
	const usage = createUsageStats();
	for (const message of messages) {
		if (message.role === "assistant") {
			accumulateUsage(usage, message.usage as never);
			const usageRecord = buildUsageRecord(input.agentName, message as never);
			if (usageRecord) input.recordUsage?.(usageRecord);
		}
	}
	const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
	const result: SingleResult = {
		agent: input.agentName,
		agentSource: input.agent.source,
		task,
		exitCode: 0,
		messages,
		stderr: "",
		usage,
		model: input.modelConfig.model,
		thinkingLevel: input.modelConfig.thinkingLevel,
		stopReason: lastAssistant?.stopReason,
		maxOutputChars: input.maxOutputChars,
	};
	if (input.maxTurns && usage.turns > input.maxTurns) {
		result.stopReason = "turns";
		result.failureKind = "turns";
		result.errorMessage = `子代理超过最大轮次 ${input.maxTurns}`;
		return result;
	}
	if (lastAssistant?.stopReason === "error") {
		result.failureKind = "model";
		result.errorMessage =
			("errorMessage" in lastAssistant && typeof lastAssistant.errorMessage === "string"
				? lastAssistant.errorMessage
				: undefined) || "模型返回错误";
		return result;
	}
	applyHandbackContract(input.agent.handback, result);
	applyEmptyOutputCheck(result);
	return result;
}

function withTimeoutAndAbort<T>(
	promise: Promise<T>,
	timeoutMs: number,
	signal: AbortSignal,
	label: string,
): Promise<T> {
	if (signal.aborted) return Promise.reject(new Error("Subagent was aborted"));
	return new Promise<T>((resolve, reject) => {
		let done = false;
		const cleanup = () => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			cleanup();
			reject(new Error("Subagent was aborted"));
		};
		const timer = setTimeout(() => {
			cleanup();
			reject(new Error(`Timeout waiting for ${label} after ${timeoutMs}ms`));
		}, timeoutMs);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				cleanup();
				resolve(value);
			},
			(error) => {
				cleanup();
				reject(error);
			},
		);
	});
}
function createIdleWaiter(
	client: RpcClient,
	signal: AbortSignal,
	timeoutMs: number,
	maxTurns?: number,
	onProgress?: (progress: Partial<LiveProgress>) => void,
): { promise: Promise<void>; cancel: () => void; turnsExceeded: () => boolean } {
	if (signal.aborted) return { promise: Promise.resolve(), cancel: () => {}, turnsExceeded: () => false };
	let settled = false;
	let cleanup = () => {};
	let assistantTurns = 0;
	let exceeded = false;
	let progressState: LiveProgress | undefined;
	const promise = new Promise<void>((resolve, reject) => {
		let unsubscribe: (() => void) | undefined;
		cleanup = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			unsubscribe?.();
			signal.removeEventListener("abort", onAbort);
		};
		const finish = (error?: Error) => {
			if (settled) return;
			cleanup();
			error ? reject(error) : resolve();
		};
		const onAbort = () => finish();
		const timer = setTimeout(
			() => finish(new Error(`Timeout waiting for agent to become idle after ${timeoutMs}ms`)),
			timeoutMs,
		);
		unsubscribe = client.onEvent((event) => {
			if (onProgress) {
				const nextProgress = extractProgressFromRpcEvent(
					event as { type?: string; [key: string]: unknown },
					progressState,
				);
				if (nextProgress) {
					progressState = nextProgress;
					onProgress(nextProgress);
				}
			}
			if (event.type === "message_end") {
				const msg = (event as { message?: { role?: string; stopReason?: string } }).message;
				if (msg?.role === "assistant") {
					assistantTurns++;
					if (
						maxTurns &&
						!exceeded &&
						(assistantTurns > maxTurns || (assistantTurns === maxTurns && msg.stopReason === "toolUse"))
					) {
						exceeded = true;
						void client.abort().catch(() => {});
					}
				}
			}
			if (event.type === "agent_settled") finish();
		});
		signal.addEventListener("abort", onAbort, { once: true });
	});
	// 防止在 await client.prompt() 阻塞期间 idle.promise 超时拒绝导致 UnhandledPromiseRejection。
	promise.catch(() => {});
	return { promise, cancel: cleanup, turnsExceeded: () => exceeded };
}

function sliceTurnMessages(all: unknown[], previousCount: number, promptText: string): Message[] {
	if (all.length >= previousCount) {
		return all.slice(previousCount) as Message[];
	}
	// 会话触发 compaction 缩短了历史消息数组：回退到最后一条匹配的本轮用户提示，找不到则取全部。
	for (let i = all.length - 1; i >= 0; i--) {
		const msg = all[i] as { role?: unknown; content?: unknown } | undefined;
		if (msg?.role === "user" && msg.content === promptText) {
			return all.slice(i) as Message[];
		}
	}
	return all as Message[];
}

async function runTurn(session: LiveSession, task: string): Promise<void> {
	const { client, input, callbacks } = session;
	if (session.stopController.signal.aborted) return;
	session.phase = "prompting";
	callbacks.onRunning();
	const promptText = `Task: ${task}`;
	const turn = async () => {
		if (session.stopController.signal.aborted) return;
		// 在 prompt 发出前订阅 agent_settled，避免快响应在 await prompt 恢复前丢失事件。
		const idle = createIdleWaiter(
			client,
			session.stopController.signal,
			input.timeoutMs,
			input.maxTurns,
			callbacks.onProgress,
		);
		try {
			await withTimeoutAndAbort(client.prompt(promptText), input.timeoutMs, session.stopController.signal, "prompt");
			await idle.promise;
		} finally {
			idle.cancel();
		}
		if (session.stopController.signal.aborted) return;
		session.phase = "postprocessing";
		callbacks.onProgress?.({ phase: "postprocessing", currentTool: undefined, updatedAt: Date.now() });
		const all = (await withTimeoutAndAbort(
			client.getMessages(),
			Math.min(input.timeoutMs, 30_000),
			session.stopController.signal,
			"getMessages",
		)) as unknown[];
		if (session.stopController.signal.aborted) return;
		const messages = sliceTurnMessages(all, session.previousCount, promptText);
		session.previousCount = all.length;
		const result = makeResult(input, task, messages);
		if (idle.turnsExceeded() && !result.failureKind) {
			result.stopReason = "turns";
			result.failureKind = "turns";
			result.errorMessage = `子代理超过最大轮次 ${input.maxTurns}，已终止`;
		}
		await applyOutputSchemaContract({ output: input.output, outputSchema: input.outputSchema, cwd: input.cwd }, result);
		await applyAcceptanceContract(
			{
				verify: input.verify,
				verifyTimeoutMs: input.verifyTimeoutMs ?? 5 * 60 * 1000,
				cwd: input.cwd,
				exec: input.exec,
				skipAcceptance: input.skipAcceptance,
				signal: session.stopController.signal,
				unsetEnv: input.agent.unsetEnv,
			},
			result,
		);
		if (session.stopController.signal.aborted) return;
		await callbacks.onResult(result);
	};
	try {
		if (input.writes) await getWriteLock(input.cwd).run(turn, session.stopController.signal);
		else await turn();
	} catch (error) {
		if (session.stopController.signal.aborted) return;
		callbacks.onError(error);
		await stopLiveSession(session.jobId);
	} finally {
		session.phase = "idle";
	}
}

function enqueueTurn(session: LiveSession, task: string): Promise<void> {
	const next = session.tail
		.catch(() => undefined)
		.then(() => {
			if (session.stopController.signal.aborted || !sessions.has(session.jobId)) return;
			return runTurn(session, task);
		});
	session.tail = next;
	session.promise = next;
	session.callbacks.onPromise(next);
	return next;
}

function cleanup(session: LiveSession): void {
	cleanupTempPromptFile(session.tempPromptPath, session.tempDir);
}

export async function startLiveSession(input: LiveInput, callbacks: LiveCallbacks): Promise<LiveSession> {
	if (input.signal?.aborted) throw new Error("Subagent was aborted");
	const { args, tempDir, tempPromptPath } = await buildArgs(input);
	let client: RpcClient | undefined;
	try {
		if (input.signal?.aborted) throw new Error("Subagent was aborted");
		const env = buildChildEnvironment(input.agent, readSubagentDepth(), process.env, input.jobId);
		// live 会话在当前轮结束后才回读消息，无法在轮内转发 supervisor 提问；
		// 明确禁用，避免子代理调用后一直等待。
		env.PI_SUBAGENT_SUPERVISOR_DISABLED = "1";
		// 只在能确认入口属于 Pi 包时才传 cliPath；否则 RpcClient 的默认
		// 相对路径 dist/cli.js 会以子代理 cwd 解析而失败。
		const cliPath = resolvePiCliPath();
		client = new RpcClient({
			cwd: input.cwd,
			env: env as Record<string, string>,
			args,
			...(cliPath ? { cliPath } : {}),
		});
		await client.start();
		if (input.signal?.aborted) {
			throw new Error("Subagent was aborted");
		}
	} catch (error) {
		if (client) {
			await settleBeforeStop(client.abort());
			await settleBeforeStop(client.stop());
		}
		cleanupTempPromptFile(tempPromptPath, tempDir);
		throw error;
	}
	const session: LiveSession = {
		jobId: input.jobId,
		client,
		input,
		callbacks,
		previousCount: 0,
		phase: "idle",
		tail: Promise.resolve(),
		promise: Promise.resolve(),
		tempDir,
		tempPromptPath,
		stopController: new AbortController(),
	};
	const onExternalAbort = () => {
		void stopLiveSession(input.jobId);
	};
	if (input.signal) {
		input.signal.addEventListener("abort", onExternalAbort, { once: true });
		session.detachExternalSignal = () => input.signal?.removeEventListener("abort", onExternalAbort);
	}
	sessions.set(input.jobId, session);
	enqueueTurn(session, input.task);
	return session;
}

export function sendLiveTask(jobId: string, task: string): "steered" | "started" | "not-live" {
	const session = sessions.get(jobId);
	if (!session || session.stopController.signal.aborted) return "not-live";
	if (session.phase === "prompting") {
		void session.client.steer(task).catch(() => {
			if (session.stopController.signal.aborted || !sessions.has(jobId)) return;
			// steer 错过运行窗口时，通过串行队列在当前轮收尾后启动下一轮，避免双 runTurn 并发。
			enqueueTurn(session, task);
		});
		return "steered";
	}
	enqueueTurn(session, task);
	return "started";
}

const STOP_TIMEOUT_MS = 2_000;

/** 等待 RPC 收尾，但绝不无限挂起；子进程已退出时请求可能永远不会响应。 */
async function settleBeforeStop(promise: Promise<unknown>): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			promise.catch(() => undefined),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, STOP_TIMEOUT_MS);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export async function stopLiveSession(jobId: string): Promise<void> {
	const existing = stopping.get(jobId);
	if (existing) return existing;
	const session = sessions.get(jobId);
	if (!session) return;
	sessions.delete(jobId);
	const stopPromise = (async () => {
		session.detachExternalSignal?.();
		session.stopController.abort();
		session.callbacks.onStopped?.();
		await settleBeforeStop(session.client.abort());
		await settleBeforeStop(session.client.stop());
		// 等在途轮次（含验收命令取消）收敛后再清理工作树与临时文件，避免并发删目录。
		await settleBeforeStop(session.tail);
		cleanup(session);
		try {
			await inputOnStop(session);
		} catch {
			// worktree 收尾失败不能阻止客户端停止；调用方会保留可诊断状态。
		}
	})().finally(() => {
		stopping.delete(jobId);
	});
	stopping.set(jobId, stopPromise);
	return stopPromise;
}

async function inputOnStop(session: LiveSession): Promise<void> {
	await session.input.onStop?.();
}

export async function stopAllLiveSessions(): Promise<void> {
	const tasks = [
		...[...sessions.keys()].map((id) => stopLiveSession(id)),
		...stopping.values(),
	];
	await Promise.allSettled(tasks);
}

export function isLiveSession(jobId: string): boolean {
	return sessions.has(jobId);
}
