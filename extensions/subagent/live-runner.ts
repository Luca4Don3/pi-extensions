/**
 * RPC 长连接后台子代理（live）。
 *
 * 与默认的一次性 JSON 子进程不同，这里用 RpcClient 保持子进程存活，允许
 * 运行中 steer，或在空闲时用同一 session 继续。写任务在每一轮持有写锁；
 * verify、JSON 输出契约与 handback 按轮执行；worktree 在 close/退出时收尾提交。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./agents.js";
import { buildSubagentOutputPolicy, parseStructuredOutput } from "./format.js";
import { buildChildEnvironment, readSubagentDepth } from "./env.js";
import { buildHandbackPolicy, extractHandback } from "./handback.js";
import { readDefaultReads } from "./default-reads.js";
import { readGitStatus } from "./git-status.js";
import { getFinalOutput, hasTextOutput } from "./message-output.js";
import { loadOutputSchema, validateAgainstSchema } from "./output-schema.js";
import { resolvePiCliPath } from "./pi-cli.js";
import { resolveAgentSkills } from "./skill-paths.js";
import { getWriteLock } from "./write-lock.js";
import { runAcceptance, type AcceptanceExec } from "./acceptance.js";
import type { ResolvedModelConfig } from "./model-config.js";
import { accumulateUsage, buildUsageRecord, createUsageStats } from "./usage.js";
import type { RecordUsage, SingleResult } from "./types.js";

export interface LiveCallbacks {
	onRunning: () => void;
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

function writePrompt(agentName: string, prompt: string): { dir: string; filePath: string } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-rpc-"));
	const safe = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(dir, `prompt-${safe}.md`);
	fs.writeFileSync(filePath, prompt, { encoding: "utf8", mode: 0o600 });
	return { dir, filePath };
}

function isCodemodeEnabled(agent: AgentConfig, requestedCodemode?: boolean): boolean {
	const codemode = requestedCodemode ?? agent.codemode;
	const denied = new Set((agent.disallowedTools ?? []).map((tool) => tool.trim()).filter(Boolean));
	return (
		!denied.has("codemode") &&
		(codemode === true || (codemode === undefined && Boolean(agent.tools?.includes("codemode"))))
	);
}

function toolArguments(agent: AgentConfig, requestedCodemode?: boolean): string[] {
	const args: string[] = [];
	const codemode = requestedCodemode ?? agent.codemode;
	const denied = new Set((agent.disallowedTools ?? []).map((tool) => tool.trim()).filter(Boolean));
	const codemodeEnabled = isCodemodeEnabled(agent, requestedCodemode);
	const exclude = new Set<string>();
	if (agent.tools && agent.tools.length > 0) {
		let tools = agent.tools.filter((tool) => !denied.has(tool));
		if (codemodeEnabled && !tools.includes("codemode")) tools = [...tools, "codemode"];
		else if (codemode === false) tools = tools.filter((tool) => tool !== "codemode");
		if (agent.handback && agent.extensions !== "none" && !denied.has("handback") && !tools.includes("handback")) {
			tools = [...tools, "handback"];
		}
		if (tools.length > 0) args.push("--tools", tools.join(","));
		else args.push("--no-tools");
	} else if (agent.tools) {
		args.push("--no-tools");
	} else {
		for (const tool of denied) exclude.add(tool);
		const addTools: string[] = [];
		if (codemodeEnabled) addTools.push("codemode");
		if (agent.handback && agent.extensions !== "none" && !denied.has("handback")) addTools.push("handback");
		if (addTools.length > 0) args.push("--tools", addTools.map((tool) => `+${tool}`).join(","));
	}
	if (!codemodeEnabled) exclude.add("codemode");
	// live 无法在轮内转发 supervisor 提问。
	exclude.add("contact_supervisor");
	if (exclude.size > 0 && !(agent.tools && agent.tools.length === 0)) {
		args.push("--exclude-tools", [...exclude].join(","));
	}
	return args;
}

async function buildArgs(input: LiveInput): Promise<{ args: string[]; tempDir: string; tempPromptPath: string }> {
	const { agent, cwd, modelConfig } = input;
	if (agent.handback) {
		const denied = new Set((agent.disallowedTools ?? []).map((tool) => tool.trim()));
		if (agent.extensions === "none") throw new Error("handback 需要加载扩展，但 agent 配置了 extensions: none。");
		if (agent.tools !== undefined && agent.tools.length === 0) throw new Error("handback 需要工具，但 agent 配置了 tools: none。");
		if (denied.has("handback")) throw new Error("handback 被 disallowedTools 禁用。");
	}
	const resolvedSkills = resolveAgentSkills(agent.skills, cwd);
	if (resolvedSkills.missing.length > 0) {
		throw new Error(`找不到技能：${resolvedSkills.missing.join(", ")}。检查 .pi/skills、.agents/skills 或用户 skills 目录；也可以改用路径。`);
	}
	const args: string[] = [
		"--session-id",
		input.session.id,
		"--session-dir",
		input.session.dir,
	];
	if (agent.skills !== "inherit") {
		args.push("--no-skills");
		for (const skill of resolvedSkills.paths) {
			args.push("--skill", skill);
		}
	}
	args.push("--no-prompt-templates");
	if (agent.inheritContextFiles === false) args.push("--no-context-files");
	const codemodeEnabled = isCodemodeEnabled(agent, input.codemode);
	if (agent.extensions === "none" && !agent.tools?.includes("subagent") && !codemodeEnabled) {
		args.push("--no-extensions");
	}
	args.push("--model", modelConfig.model, "--thinking", modelConfig.thinkingLevel);
	args.push(...toolArguments(agent, input.codemode));

	const preloaded = agent.defaultReads?.length ? await readDefaultReads(cwd, agent.defaultReads) : undefined;
	const gitStatus = agent.gitStatus ? await readGitStatus(cwd) : undefined;
	const prompt = [
		agent.systemPrompt.trim(),
		preloaded?.text,
		gitStatus ? `## Git status\n\n\`\`\`\n${gitStatus}\n\`\`\`` : undefined,
		input.parentContext,
		buildSubagentOutputPolicy(input.maxOutputChars),
		agent.handback ? buildHandbackPolicy() : undefined,
	]
		.filter(Boolean)
		.join("\n\n");
	const temp = writePrompt(agent.name, prompt);
	args.push("--append-system-prompt", temp.filePath);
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
	if (input.agent.handback && result.failureKind === undefined) {
		const extracted = extractHandback(messages);
		if (extracted === undefined) {
			result.stopReason = "handback";
			result.failureKind = "handback";
			result.errorMessage = "子代理未调用 handback；完成契约要求提交结构化结果。";
			return result;
		}
		if (!extracted.ok) {
			result.stopReason = "handback";
			result.failureKind = "handback";
			result.errorMessage = `handback 参数非法：${extracted.error}`;
			return result;
		}
		result.handback = extracted.value;
	}
	if (!result.handback && !hasTextOutput(messages)) {
		result.stopReason = "empty";
		result.failureKind = "empty";
		result.errorMessage = "子代理未返回任何文本输出";
	}
	return result;
}

async function applyOutputContract(input: LiveInput, result: SingleResult): Promise<void> {
	if (input.output !== "json" || result.exitCode !== 0 || result.failureKind) {
		return;
	}
	let parsed: unknown;
	try {
		parsed = parseStructuredOutput(result.handback?.summary || getFinalOutput(result.messages));
	} catch (error) {
		result.failureKind = "schema";
		result.stopReason = "schema";
		result.errorMessage = `输出不是合法 JSON：${(error as Error).message}`;
		return;
	}
	if (input.outputSchema) {
		try {
			const schema = await loadOutputSchema(input.outputSchema, input.cwd);
			const errors = validateAgainstSchema(parsed, schema);
			if (errors.length > 0) throw new Error(errors.slice(0, 5).join("; "));
		} catch (error) {
			result.failureKind = "schema";
			result.stopReason = "schema";
			result.errorMessage = `输出不符合 outputSchema：${(error as Error).message}`;
			return;
		}
	}
	result.structuredOutput = parsed;
}

async function applyAcceptance(input: LiveInput, result: SingleResult, signal: AbortSignal): Promise<void> {
	const command = input.verify?.trim();
	if (
		!command ||
		!input.exec ||
		input.skipAcceptance ||
		result.exitCode !== 0 ||
		result.failureKind ||
		(!result.handback && !hasTextOutput(result.messages)) ||
		signal.aborted
	) {
		return;
	}
	const acceptance = await runAcceptance({
		command,
		cwd: input.cwd,
		timeoutMs: input.verifyTimeoutMs ?? 5 * 60 * 1000,
		signal,
		exec: input.exec,
	});
	result.acceptance = acceptance;
	if (!acceptance.passed) {
		result.failureKind = "acceptance";
		result.stopReason = "acceptance";
		result.errorMessage = `验收命令失败（${command}，exit ${acceptance.exitCode}${acceptance.timedOut ? "，超时" : ""}）：${acceptance.output || "(无输出)"}`;
	}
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
): { promise: Promise<void>; cancel: () => void; turnsExceeded: () => boolean } {
	if (signal.aborted) return { promise: Promise.resolve(), cancel: () => {}, turnsExceeded: () => false };
	let settled = false;
	let cleanup = () => {};
	let assistantTurns = 0;
	let exceeded = false;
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
		const idle = createIdleWaiter(client, session.stopController.signal, input.timeoutMs, input.maxTurns);
		try {
			await withTimeoutAndAbort(client.prompt(promptText), input.timeoutMs, session.stopController.signal, "prompt");
			await idle.promise;
		} finally {
			idle.cancel();
		}
		if (session.stopController.signal.aborted) return;
		session.phase = "postprocessing";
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
		await applyOutputContract(input, result);
		await applyAcceptance(input, result, session.stopController.signal);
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

function cleanupTempFiles(tempPromptPath: string, tempDir: string): void {
	try {
		fs.unlinkSync(tempPromptPath);
	} catch {
		// ignore
	}
	try {
		fs.rmdirSync(tempDir);
	} catch {
		// ignore
	}
}

function cleanup(session: LiveSession): void {
	cleanupTempFiles(session.tempPromptPath, session.tempDir);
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
		cleanupTempFiles(tempPromptPath, tempDir);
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
