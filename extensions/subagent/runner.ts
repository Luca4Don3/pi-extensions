import { spawn } from "node:child_process";
import type { Message } from "@earendil-works/pi-ai";
import type { AgentConfig } from "./agents.js";
import { DEFAULT_MAX_OUTPUT_CHARS, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from "./constants.js";
import { compactText, formatAvailableAgents, formatDuration } from "./format.js";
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
	persistResultArtifact,
	recordRunAudit,
} from "./post-run.js";
import { getAgentLimiter, sharedLimiter } from "./limiter.js";
import { getFinalOutput } from "./message-output.js";
import { LineBuffer, MessageBuffer, TailBuffer, ToolIdBuffer } from "./output-buffer.js";
import { waitForProcess } from "./process-lifecycle.js";
import { resolvePiInvocation } from "./pi-cli.js";
import { describeSpawnFailure } from "./spawn-failure.js";
import { accumulateUsage, buildUsageRecord, createUsageStats } from "./usage.js";
import type { ResolvedModelConfig } from "./model-config.js";
import {
	getLocalWriteLock,
	inferWrites,
	readHeldWriteLocks,
	repoKey,
	withFileWriteLock,
} from "./write-lock.js";
import { createWorktree, finalizeWorktree, type WorktreeInfo } from "./worktree.js";
import { DEFAULT_ACCEPTANCE_TIMEOUT_MS, resolveAcceptanceTimeout } from "./acceptance.js";
import type { OnUpdateCallback, RunControls, SingleResult, SubagentDetails } from "./types.js";

export async function runSingleAgent(
	defaultCwd: string,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	modelConfig: ResolvedModelConfig,
	maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS,
	controls: RunControls = {},
): Promise<SingleResult> {
	const limit = agents.find((item) => item.name === agentName)?.maxConcurrency;
	const agent = agents.find((item) => item.name === agentName);
	const useWorktree = controls.worktree ?? agent?.worktree ?? false;
	const needsWriteLock = Boolean(agent && inferWrites(agent) && !useWorktree);
	const targetCwd = cwd ?? defaultCwd;
	const targetRepoKey = needsWriteLock ? repoKey(targetCwd) : undefined;
	if (targetRepoKey && readHeldWriteLocks(process.env).includes(targetRepoKey)) {
		const message = "当前父进程已持有同一仓库的写锁，嵌套写任务会引发死锁；请设置 worktree: true 隔离工作树。";
		return {
			agent: agentName,
			agentSource: agent?.source ?? "unknown",
			task,
			exitCode: 1,
			messages: [],
			stderr: message,
			errorMessage: message,
			stopReason: "error",
			failureKind: "runtime",
			usage: createUsageStats(),
			step,
		};
	}

	const invokeUnqueued = (extraControls: RunControls) =>
		runSingleAgentUnqueued(
			defaultCwd,
			agents,
			agentName,
			task,
			cwd,
			step,
			signal,
			onUpdate,
			makeDetails,
			modelConfig,
			maxOutputChars,
			extraControls,
		);
	// 先取 per-agent 名额，再取共享名额，避免占着共享池等待角色名额。
	const runInPools = (fn: () => Promise<SingleResult>) => {
		const withShared = () => sharedLimiter.run(fn, signal);
		return limit ? getAgentLimiter(agentName, limit).run(withShared, signal) : withShared();
	};
	// worktree 是独立工作树，不需要仓库写锁；只读任务同样不取锁。
	if (!needsWriteLock) return runInPools(() => invokeUnqueued(controls));
	// 获取写锁前先给出状态提示；排队时 TUI 不会显示“运行中”而没有解释。
	if (onUpdate) {
		try {
			onUpdate({
				content: [{ type: "text", text: "等待写锁：同仓库写任务串行" }],
				details: makeDetails([]),
			});
		} catch {
			// 状态通知失败不影响任务。
		}
	}
	// 先在进程内按仓库排队（不占共享池），拿到共享池名额后再获取跨进程文件锁，
	// 避免共享池满载时白占文件锁阻塞其他进程。
	return getLocalWriteLock(targetCwd).run(
		() =>
			runInPools(() =>
				withFileWriteLock(
					targetCwd,
					() => invokeUnqueued({ ...controls, heldWriteLockKey: targetRepoKey }),
					signal,
				),
			),
		signal,
	);
}

async function runSingleAgentUnqueued(
	defaultCwd: string,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	/** 本地定制：本任务的模型与思考等级，由调用前统一解析并校验。 */
	modelConfig: ResolvedModelConfig,
	maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS,
	controls: RunControls = {},
): Promise<SingleResult> {
	const { recordUsage, sessionId } = controls;
	const startedAt = Date.now();
	const depth = readSubagentDepth();
	const agent = agents.find((a) => a.name === agentName);

	if (!agent) {
		const available = formatAvailableAgents(agents);
		return {
			agent: agentName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: createUsageStats(),
			step,
		};
	}

	// 超时优先级：调用参数 > agent frontmatter > 默认值。
	// 这里只做上限保护；链式剩余预算可能小于配置下限，不能再抬回。
	const timeoutMs = Math.max(
		1,
		Math.min(MAX_TIMEOUT_MS, Math.floor(controls.timeoutMs ?? agent.timeoutMs ?? DEFAULT_TIMEOUT_MS)),
	);

	const handbackError = validateHandbackConfig(agent);
	if (handbackError) {
		return {
			agent: agentName,
			agentSource: agent.source,
			task,
			exitCode: 1,
			messages: [],
			stderr: handbackError,
			errorMessage: handbackError,
			usage: createUsageStats(),
			failureKind: "runtime",
			step,
		};
	}

	const extraIncludeTools =
		controls.jobId && agent.extensions !== "none"
			? ["contact_supervisor", "subagent-message", "subagent-inbox"]
			: [];
	const sharedCli = buildSharedCliArgs({
		agent,
		skillCwd: cwd ?? defaultCwd,
		modelConfig,
		requestedCodemode: controls.codemode,
		session: controls.session,
		extraIncludeTools,
	});
	if (sharedCli.missingSkills.length > 0) {
		return {
			agent: agentName,
			agentSource: agent.source,
			task,
			exitCode: 1,
			messages: [],
			stderr: `找不到技能：${sharedCli.missingSkills.join(", ")}。检查 .pi/skills、.agents/skills 或用户 skills 目录；也可以改用路径。`,
			errorMessage: `找不到技能：${sharedCli.missingSkills.join(", ")}`,
			usage: createUsageStats(),
			failureKind: "runtime",
			step,
		};
	}

	const args: string[] = ["--mode", "json", "-p", ...sharedCli.args];

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: createUsageStats(),
		model: modelConfig.model,
		thinkingLevel: modelConfig.thinkingLevel,
		step,
		maxOutputChars,
	};

	const maxTurns = controls.maxTurns ?? agent.maxTurns;

	// 由子进程事件流驱动；节流器在 Promise 内赋值，完成时由 flushUpdate 强制刷新。
	let emitUpdate = () => {};
	let flushUpdate = () => {};
	let effectiveCwd = cwd ?? defaultCwd;
	let worktreeInfo: WorktreeInfo | undefined;

	try {
		if (controls.worktree ?? agent.worktree) {
			try {
				worktreeInfo = await createWorktree(effectiveCwd, `${agentName}${step ? ` step ${step}` : ""}`);
				effectiveCwd = worktreeInfo.cwd ?? worktreeInfo.path;
			} catch (error) {
				currentResult.exitCode = 1;
				currentResult.stopReason = "error";
				currentResult.failureKind = "runtime";
				currentResult.errorMessage = (error as Error).message;
				return currentResult;
			}
		}
		if (signal?.aborted) throw new Error("Subagent was aborted");
		const boundedSystemPrompt = await buildBoundedSystemPrompt({
			agent,
			cwd: effectiveCwd,
			maxOutputChars,
			parentContext: controls.parentContext,
			teamRoster: controls.teamRoster,
		});
		if (boundedSystemPrompt.trim()) {
			const tmp = await writeTempPromptFile(agent.name, boundedSystemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		if (signal?.aborted) throw new Error("Subagent was aborted");
		let timedOut = false;
		let turnsExceeded = false;
		const exitCode = await new Promise<number>((resolve, reject) => {
			const invocation = resolvePiInvocation(args);
			const proc = spawn(invocation.command, invocation.args, {
				cwd: effectiveCwd,
				shell: false,
				// POSIX 下独立建进程组，超时/取消时可一并终止子代理派生的后代进程树。
				detached: process.platform !== "win32",
				stdio: ["pipe", "pipe", "pipe"],
				// 每层深度 +1；本 agent 的白名单与已持有写锁随环境传给下一层。
				env: buildChildEnvironment(agent, depth, process.env, controls.jobId, controls.heldWriteLockKey),
			});
			// 任务经 stdin 传入：不占用命令行参数长度上限，也不出现在进程列表里。
			// 子进程提前退出时写入会产生 EPIPE，退出码与 stderr 才是权威结果。
			proc.stdin?.on("error", () => {});
			proc.stdin?.end(`Task: ${task}`);

			const timeoutController = new AbortController();
			const timeoutTimer = setTimeout(() => {
				timedOut = true;
				currentResult.stopReason = "timeout";
				currentResult.failureKind = "timeout";
				currentResult.errorMessage = `子代理超过 ${formatDuration(timeoutMs)}未完成，已终止`;
				timeoutController.abort();
			}, timeoutMs);
			const clearTimeoutTimer = () => clearTimeout(timeoutTimer);

			const outputAbort = new AbortController();
			let outputFailed = false;
			let callbackFailed = false;
			let firstCallbackError: unknown;
			const guardOutput = (fn: () => void, cancel = true) => {
				if (callbackFailed) return;
				try {
					fn();
				} catch (error) {
					callbackFailed = true;
					firstCallbackError = error;
					if (cancel) outputAbort.abort();
				}
			};
			// 进度节流：每个子代理最多 10 次/秒；首次立即，中间合并，完成时强制刷新。
			const UPDATE_INTERVAL_MS = 100;
			let lastEmit = 0;
			let updateTimer: ReturnType<typeof setTimeout> | undefined;
			let updatePending = false;
			const emitNow = () => {
				if (!onUpdate) return;
				const output = compactText(getFinalOutput(currentResult.messages), maxOutputChars, "subagent output");
				onUpdate({
					content: [{ type: "text", text: output || "(running...)" }],
					details: makeDetails([currentResult]),
				});
				lastEmit = Date.now();
			};
			const guardedEmit = () => {
				try {
					emitNow();
				} catch (error) {
					// 异步定时器中的异常不能逃逸；记为首错并停止输出。
					callbackFailed = true;
					firstCallbackError = error;
					outputAbort.abort();
				}
			};
			emitUpdate = () => {
				if (!onUpdate || callbackFailed || outputFailed) return;
				const elapsed = Date.now() - lastEmit;
				if (elapsed >= UPDATE_INTERVAL_MS) {
					guardedEmit();
					return;
				}
				updatePending = true;
				if (updateTimer) return;
				updateTimer = setTimeout(() => {
					updateTimer = undefined;
					if (!updatePending || callbackFailed || outputFailed) return;
					updatePending = false;
					guardedEmit();
				}, Math.max(0, UPDATE_INTERVAL_MS - elapsed));
			};
			flushUpdate = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
				updatePending = false;
				if (callbackFailed || outputFailed) return;
				guardedEmit();
			};

			const seenToolCallIds = new ToolIdBuffer();
			const seenSupervisorCalls = new Set<string>();
			const messages = new MessageBuffer(currentResult.messages);
			const stderr = new TailBuffer();
			const syncLimits = () => {
				currentResult.messagesTruncated = messages.truncated;
				currentResult.stderrTruncated = stderr.truncated;
				currentResult.toolIdsTruncated = seenToolCallIds.truncated;
				currentResult.stderr = stderr.text;
			};

			const failOutput = (diagnostic: string) => {
				if (outputFailed) return;
				outputFailed = true;
				currentResult.outputTruncated = true;
				currentResult.failureKind ??= "output";
				currentResult.errorMessage = `${diagnostic}，已停止进程；输出及用量可能不完整`;
				syncLimits();
				outputAbort.abort();
			};
			const rememberToolId = (id: string) => {
				if (seenToolCallIds.add(id)) return true;
				failOutput("工具结果去重超过容量（1024 个标识或单标识 4096 字节）");
				return false;
			};

			const processLine = (line: string) => {
				if (callbackFailed || outputFailed || turnsExceeded || !line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}

				if (event.type === "message_end" && event.message) {
					const msg = event.message as Message;
					if (msg.role === "toolResult" && msg.toolCallId) {
						if (seenToolCallIds.has(msg.toolCallId)) return;
						if (!rememberToolId(msg.toolCallId)) return;
					}
					messages.push(msg);

					if (msg.role === "assistant") {
						accumulateUsage(currentResult.usage, msg.usage);
						if (controls.onSupervisorQuestion && Array.isArray(msg.content)) {
							for (const block of msg.content as any[]) {
								if (block?.type !== "toolCall" || block.name !== "contact_supervisor") continue;
								const questionId = typeof block.id === "string" ? block.id : "";
								if (!questionId || seenSupervisorCalls.has(questionId)) continue;
								seenSupervisorCalls.add(questionId);
								const question = typeof block.arguments?.question === "string"
									? block.arguments.question.trim()
									: "";
								if (!question) continue;
								const extraContext = typeof block.arguments?.context === "string"
									? block.arguments.context.trim()
									: "";
								const fullQuestion = extraContext ? `${question}\n\n上下文：${extraContext}` : question;
								try {
									controls.onSupervisorQuestion({ questionId, question: fullQuestion });
								} catch {
									// 通知失败不阻断子进程输出解析。
								}
							}
						}
						// 逐条上报，父会话统计与子进程实际产生的每条响应一一对应；中断或失败前
						// 已返回的消息同样计入，避免成本漏报。
						const usageRecord = buildUsageRecord(agentName, msg);
						if (usageRecord) recordUsage?.(usageRecord);
						if (
							maxTurns &&
							!turnsExceeded &&
							(currentResult.usage.turns > maxTurns ||
								(currentResult.usage.turns === maxTurns && msg.stopReason === "toolUse"))
						) {
							turnsExceeded = true;
							currentResult.stopReason = "turns";
							currentResult.failureKind = "turns";
							currentResult.errorMessage = `子代理超过最大轮次 ${maxTurns}，已终止`;
							outputAbort.abort();
							return;
						}
						if (!currentResult.model && msg.model) currentResult.model = msg.model;
						// 超时后保留超时原因，避免被终止前的最后一条消息覆盖。
						if (
							msg.stopReason &&
							currentResult.stopReason !== "timeout" &&
							currentResult.stopReason !== "turns"
						)
							currentResult.stopReason = msg.stopReason;
						if (msg.stopReason === "error") currentResult.failureKind ??= "model";
						if (
							msg.errorMessage &&
							currentResult.stopReason !== "timeout" &&
							currentResult.stopReason !== "turns"
						)
							currentResult.errorMessage = msg.errorMessage;
					}
					syncLimits();
					emitUpdate();
				}

				// 0.84.0+：工具结果已随 message_end（role=toolResult）逐条下发，
				// turn_end.toolResults 是权威汇总；此处仅补充遗漏项，用 toolCallId 去重，
				// 避免与 message_end 重复入列。
				if (event.type === "turn_end" && Array.isArray(event.toolResults) && event.toolResults.length > 0) {
					let added = false;
					for (const toolResult of event.toolResults) {
						if (
							toolResult.role === "toolResult" &&
							toolResult.toolCallId &&
							seenToolCallIds.has(toolResult.toolCallId)
						) {
							continue;
						}
						if (toolResult.toolCallId && !rememberToolId(toolResult.toolCallId)) return;
						messages.push(toolResult as Message);
						added = true;
					}
					syncLimits();
					if (added) emitUpdate();
				}
			};

			const lines = new LineBuffer(processLine, () => {
				failOutput("stdout 单行超过 1048576 字节");
			});
			proc.stdout.on("data", (data) => guardOutput(() => lines.write(data)));
			proc.stderr.on("data", (data) => guardOutput(() => {
				stderr.write(data);
				syncLimits();
			}));

			const abortSignal = signal
				? AbortSignal.any([signal, outputAbort.signal, timeoutController.signal])
				: AbortSignal.any([outputAbort.signal, timeoutController.signal]);
			waitForProcess(proc, abortSignal, () => {
				// 关闭后的尾行回调同样保留首错，但无需再取消已关闭的进程。
				guardOutput(() => lines.end(), false);
				stderr.end();
				syncLimits();
			}, (diagnostic) => {
				// 超时原因优先：子进程被终止后的诊断不覆盖它。
				if (currentResult.stopReason === "timeout") return;
				if (diagnostic.includes("输出不完整")) currentResult.outputTruncated = true;
				currentResult.errorMessage = currentResult.errorMessage
					? `${currentResult.errorMessage}\n${diagnostic}` : diagnostic;
			}).then((code) => {
				flushUpdate();
				clearTimeoutTimer();
				if (callbackFailed) reject(firstCallbackError);
				else resolve(turnsExceeded ? 1 : timedOut ? 124 : outputFailed ? 1 : code);
			}, (error) => {
				flushUpdate();
				clearTimeoutTimer();
				if (turnsExceeded) resolve(1);
				else if (timedOut) resolve(124);
				else if (callbackFailed) reject(firstCallbackError);
				else if (outputFailed && !signal?.aborted) resolve(1);
				else reject(error);
			});

			// waitForProcess 已把 error 折算为退出码；这里只留下可行动的诊断，
					// 让「找不到 pi」不再退化成一句莫名的 exitCode 1。
			proc.on("error", (error: NodeJS.ErrnoException) => {
				if (currentResult.spawnError === undefined) {
					currentResult.spawnError = describeSpawnFailure(error, invocation.command, effectiveCwd);
				}
			});
		});

		currentResult.exitCode = exitCode;
		// 启动失败与被启动进程自身失败是两回事：前者必须给出可行动的诊断。
		if (currentResult.spawnError !== undefined) {
			currentResult.failureKind = "spawn";
			throw new Error(`子 agent 进程启动失败：${currentResult.spawnError}`);
		}
		// 统一后置流水线：handback → 空输出 → JSON/Schema → verify 验收 → artifact 落盘。
		applyHandbackContract(agent.handback, currentResult);
		applyEmptyOutputCheck(currentResult);
		await applyOutputSchemaContract(
			{ output: agent.output, outputSchema: agent.outputSchema, cwd: effectiveCwd },
			currentResult,
		);
		await applyAcceptanceContract(
			{
				verify: agent.verify,
				verifyTimeoutMs: resolveAcceptanceTimeout(agent, DEFAULT_ACCEPTANCE_TIMEOUT_MS),
				cwd: effectiveCwd,
				exec: controls.exec,
				skipAcceptance: controls.skipAcceptance,
				signal,
				unsetEnv: agent.unsetEnv,
			},
			currentResult,
		);
		if (signal?.aborted) throw new Error("Subagent was aborted");
		await persistResultArtifact({ sessionId, agentName, task }, currentResult);
		return currentResult;
	} catch (error) {
		currentResult.exitCode = 1;
		const isSpawnFailure = currentResult.failureKind === "spawn" && currentResult.spawnError !== undefined;
		if (currentResult.stopReason !== "timeout") {
			currentResult.stopReason = signal?.aborted ? "aborted" : "error";
			const detail = error instanceof Error ? error.message : "";
			currentResult.errorMessage = signal?.aborted
				? "子任务已取消"
				: isSpawnFailure
					? detail || currentResult.spawnError
					: detail.startsWith("worktree")
						? detail
						: "子任务执行异常，请检查启动配置与工作目录";
		}
		currentResult.failureKind ??= signal?.aborted ? "aborted" : "runtime";
		if (!isSpawnFailure) currentResult.spawnError = undefined;
		try {
			flushUpdate();
		} catch {
			// 错误状态通知失败不能覆盖原始异常，包括 falsy 抛出值。
		}
		throw error;
	} finally {
		if (worktreeInfo) {
			try {
				currentResult.worktree = await finalizeWorktree(
					worktreeInfo,
					`${agentName}${step ? ` step ${step}` : ""}`,
				);
			} catch (error) {
				const message = `worktree 收尾失败：${(error as Error).message}`;
				currentResult.errorMessage = currentResult.errorMessage
					? `${currentResult.errorMessage}\n${message}`
					: message;
				// 任务本身可能已成功，但收尾失败不能被当成成功。
				if (currentResult.exitCode === 0 && currentResult.failureKind === undefined) {
					currentResult.exitCode = 1;
					currentResult.stopReason = "error";
					currentResult.failureKind = "runtime";
				}
			}
		}
		cleanupTempPromptFile(tmpPromptPath, tmpPromptDir);
		// 审计放在 finally，确保 worktree 收尾后的最终状态被记录。
		await recordRunAudit(
			{
				sessionId,
				agentName,
				task,
				durationMs: Date.now() - startedAt,
				maxTurns,
			},
			currentResult,
		);
	}
}

