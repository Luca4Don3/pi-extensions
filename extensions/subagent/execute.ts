import { discoverAgents, findUniqueAgentByTags, type AgentConfig, type AgentScope } from "./agents.js";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_MAX_OUTPUT_CHARS,
	DEFAULT_MAX_PREVIOUS_CHARS,
	DEFAULT_CHAIN_TIMEOUT_MS,
	MAX_CHAIN_TIMEOUT_MS,
	MAX_PARALLEL_TASKS,
	DEFAULT_TIMEOUT_MS,
	MAX_TIMEOUT_MS,
	MIN_TIMEOUT_MS,
} from "./constants.js";
import { resolveSharedConcurrency } from "./limiter.js";
import {
	compactResultForDetails,
	compactText,
	formatAvailableAgents,
	formatDuration,
	resultOutput,
	withArtifactNote,
	withWorktreeNote,
} from "./format.js";
import { SKIP_ACCEPTANCE_ENV, readAllowedAgents, readSubagentDepth, readTrustProjectAgents, resolveMaxDepth } from "./env.js";
import { addUsage, budgetExceeded, resolveBudget, type BudgetUsage } from "./budget.js";
import { findDeniedModel, resolveModelScope } from "./model-scope.js";
import { checkModel } from "./model-check.js";
import { renderChainTask, validateChainSteps } from "./chain.js";
import { asAgentScope, asThinkingLevel, type SubagentParamsType } from "./params.js";
import { runSingleAgent } from "./runner.js";
import { DEFAULT_ACCEPTANCE_TIMEOUT_MS, resolveAcceptanceTimeout, type AcceptanceExec } from "./acceptance.js";
import { isFailedResult, type OnUpdateCallback, type RecordUsage, type SingleResult, type SubagentDetails } from "./types.js";
import { aggregateUsage, createUsageStats } from "./usage.js";
import { getFinalOutput } from "./message-output.js";
import { mapWithConcurrencyLimit } from "./concurrency.js";
import { resolveModelConfig, type ResolvedModelConfig } from "./model-config.js";
import { buildParentContext } from "./parent-context.js";
import {
	completeBackgroundJob,
	createBackgroundJob,
	drainQueuedTasks,
	failBackgroundJob,
	getBackgroundJob,
	isBackgroundSessionRunning,
	listTeamJobs,
	markBackgroundCancelled,
	markBackgroundRunning,
	recordBackgroundWorktree,
	type BackgroundJob,
	takeQueuedTask,
	updateBackgroundProgress,
} from "./background.js";
import { notifyBackgroundJob, notifySupervisorQuestion } from "./background-tool.js";
import { attachParentStatusSink, extractProgressFromResult } from "./live-status.js";
import { buildTeamRosterPrompt, normalizeTeamName } from "./team.js";
import { persistResultArtifact, recordRunAudit } from "./post-run.js";
import { startLiveSession } from "./live-runner.js";
import { inferWrites } from "./write-lock.js";
import { createWorktree, finalizeWorktree, type WorktreeInfo } from "./worktree.js";
import {
	magpieRoutingEnabled,
	readMagpieSubagentSettings,
	resolveMagpieDefaults,
} from "./magpie-config.js";
import { fetchRemoteMagpieModels, readMagpieRemoteConfig } from "./magpie-remote.js";

type ResolvedTaskItem = Omit<NonNullable<SubagentParamsType["tasks"]>[number], "agent"> & { agent: string };
type ResolvedChainItem = Omit<NonNullable<SubagentParamsType["chain"]>[number], "agent"> & { agent: string };

export async function executeSubagent(
	pi: ExtensionAPI,
	params: SubagentParamsType,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	ctx: ExtensionContext,
): Promise<AgentToolResult<SubagentDetails>> {

			const agentScope: AgentScope = asAgentScope(params.agentScope);
			// 结果落盘按会话隔离；旧版宿主缺少该方法时跳过落盘。
			const sessionId = ctx.sessionManager?.getSessionId?.();
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;

			// 信任边界：环境配置非法在任何参数检查、分类器或远端请求前显式失败，不回显原值。
			let hostTrustsProjectAgents = false;
			try {
				hostTrustsProjectAgents = readTrustProjectAgents(process.env);
			} catch (error) {
				return {
					content: [{ type: "text", text: `配置错误：${(error as Error).message}` }],
					details: { mode: "single" as const, agentScope, projectAgentsDir: discovery.projectAgentsDir, results: [] },
					isError: true,
				};
			}
			// forkTurns：父会话上下文在本次调用开始时取一次快照；同一批任务共享。
			let parentEntries: unknown[] | undefined;
			let parentEntriesLoaded = false;
			const forkContextCache = new Map<number | "all", string | undefined>();
			const getParentEntries = (): unknown[] => {
				if (!parentEntriesLoaded) {
					parentEntriesLoaded = true;
					try {
						parentEntries =
							ctx.sessionManager?.buildContextEntries?.() ??
							ctx.sessionManager?.getBranch?.() ??
							[];
					} catch {
						// forkTurns 是可选增强；会话读取失败不能阻断子代理。
						parentEntries = [];
					}
				}
				return parentEntries ?? [];
			};
			const resolveForkTurns = (agentName: string, requested?: number): number | "all" => {
				return requested ?? agents.find((agent) => agent.name === agentName)?.forkTurns ?? 0;
			};
			const getForkContext = (agentName: string, requested?: number): string | undefined => {
				const turns = resolveForkTurns(agentName, requested);
				if (turns === 0) return undefined;
				if (!forkContextCache.has(turns)) {
					try {
						forkContextCache.set(turns, buildParentContext(getParentEntries(), turns));
					} catch {
						forkContextCache.set(turns, undefined);
					}
				}
				return forkContextCache.get(turns);
			};
			const selectionError = (text: string) => ({
				content: [{ type: "text" as const, text }],
				details: { mode: "single" as const, agentScope, projectAgentsDir: discovery.projectAgentsDir, results: [] },
				isError: true,
			});
			let selectedAgent = params.agent?.trim() || undefined;
			let resumeSession: { id: string; dir: string } | undefined;
			let resumeCwd: string | undefined;
			let resumeJob: BackgroundJob | undefined;
			if (params.taskId) {
				if (params.tasks || params.chain) {
					return selectionError("taskId 仅支持 single 模式。");
				}
				if (params.agentTags?.length) {
					return selectionError("taskId 与 agentTags 不能同时使用；agent 由原 job 决定。");
				}
				const job = getBackgroundJob(params.taskId.trim());
				if (!job) return selectionError(`未找到后台任务：${params.taskId}`);
				if (!params.task) return selectionError("taskId 恢复需要提供 task。");
				if (selectedAgent && selectedAgent !== job.agent) {
					return selectionError(`taskId 的 agent 是 ${job.agent}，不能改成 ${selectedAgent}。`);
				}
				if (!job.sessionId || !job.sessionDir) {
					return selectionError(`后台任务 ${job.id} 没有可恢复的子会话。`);
				}
				if (job.status === "running" || isBackgroundSessionRunning(job.sessionId)) {
					return selectionError(`后台任务 ${job.id} 仍在运行；请先 wait 或 cancel。`);
				}
				selectedAgent = job.agent;
				resumeJob = job;
				resumeSession = { id: job.sessionId, dir: job.sessionDir };
				resumeCwd = job.cwd;
			}
			if (params.agentTags?.length) {
				if (selectedAgent) return selectionError("agent 与 agentTags 只能二选一。");
				if (params.tasks || params.chain) {
					return selectionError("顶层 agentTags 仅用于 single；parallel/chain 请在每个步骤里设置 agentTags。");
				}
				const selected = findUniqueAgentByTags(agents, params.agentTags);
				if (!selected.agent) return selectionError(selected.error ?? "无法按标签选择 agent。");
				selectedAgent = selected.agent.name;
			}
			const resolveItemAgent = (item: { agent?: string; agentTags?: string[] }, label: string): string => {
				const name = item.agent?.trim();
				if (name && item.agentTags?.length) throw new Error(`${label}: agent 与 agentTags 只能二选一。`);
				if (!name && !item.agentTags?.length) throw new Error(`${label}: 必须提供 agent 或 agentTags。`);
				if (name) return name;
				const selected = findUniqueAgentByTags(agents, item.agentTags!);
				if (!selected.agent) throw new Error(`${label}: ${selected.error}`);
				return selected.agent.name;
			};
			let resolvedTasks: ResolvedTaskItem[] | undefined;
			let resolvedChain: ResolvedChainItem[] | undefined;
			try {
				resolvedTasks = params.tasks?.map((task, index) => ({
					...task,
					agent: resolveItemAgent(task, `tasks[${index}]`),
				}));
				resolvedChain = params.chain?.map((step, index) => ({
					...step,
					agent: resolveItemAgent(step, `chain[${index}]`),
				}));
			} catch (error) {
				return selectionError((error as Error).message);
			}
			const confirmProjectAgents = params.confirmProjectAgents ?? true;
			const requestedMaxOutputChars = params.maxOutputChars;
			const requestedMaxPreviousChars = params.maxPreviousChars;
			const maxOutputChars = Math.max(
				200,
				Math.min(12000, Math.floor(requestedMaxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS)),
			);
			const maxPreviousChars = Math.max(
				400,
				Math.min(16000, Math.floor(requestedMaxPreviousChars ?? DEFAULT_MAX_PREVIOUS_CHARS)),
			);
			const requestedTimeout = params.timeoutMs;
			// 每个任务的实际超时：调用参数 > agent frontmatter > 默认值。
			const resolveTimeout = (agentName: string): number => {
				const configured = agents.find((item) => item.name === agentName)?.timeoutMs;
				const requested = requestedTimeout ?? configured ?? DEFAULT_TIMEOUT_MS;
				return Number.isFinite(requested)
					? Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(requested)))
					: DEFAULT_TIMEOUT_MS;
			};
			const resolveMaxTurns = (agentName: string): number | undefined => {
				const configured = agents.find((item) => item.name === agentName)?.maxTurns;
				const requested = params.maxTurns ?? configured;
				return Number.isInteger(requested) && (requested as number) > 0 ? (requested as number) : undefined;
			};
			const requestedChainTimeout = params.chainTimeoutMs;
			const chainTimeoutMs = Number.isFinite(requestedChainTimeout)
				? Math.max(
						MIN_TIMEOUT_MS,
						Math.min(MAX_CHAIN_TIMEOUT_MS, Math.floor(requestedChainTimeout as number)),
					)
				: DEFAULT_CHAIN_TIMEOUT_MS;
			const getAgentOutputLimit = (agentName: string) => {
				const configured = agents.find((a) => a.name === agentName)?.maxOutputChars;
				return Math.max(200, Math.min(12000, Math.floor(requestedMaxOutputChars ?? configured ?? maxOutputChars)));
			};
			const getResultOutputLimit = (result: SingleResult) =>
				Math.max(200, Math.min(12000, Math.floor(requestedMaxOutputChars ?? result.maxOutputChars ?? maxOutputChars)));
			const getAgentPreviousLimit = (agentName: string) => {
				const configured = agents.find((a) => a.name === agentName)?.maxPreviousChars;
				return Math.max(400, Math.min(16000, Math.floor(requestedMaxPreviousChars ?? configured ?? maxPreviousChars)));
			};

			const hasChain = (resolvedChain?.length ?? 0) > 0;
			const hasTasks = (resolvedTasks?.length ?? 0) > 0;
			const hasSingle = Boolean(selectedAgent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			const makeDetails =
				(mode: "single" | "parallel" | "chain") =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					agentScope,
					projectAgentsDir: discovery.projectAgentsDir,
					// Keep only compact summaries in tool details too. The main agent should not receive
					// or persist full subagent transcripts unless a separate explicit workflow is added.
					results: results.map((r) => compactResultForDetails(r, getResultOutputLimit(r))),
				});

			if (modeCount !== 1) {
				const available = formatAvailableAgents(agents);
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single")([]),
					isError: true,
				};
			}

			// Pi 1.8.0+ 提供 appendUsage：子代理用量计入父会话 footer 与会话成本统计。
			// 旧版宿主没有该方法，保持“仅展示在工具详情中”的行为。
			const recordUsage: RecordUsage | undefined =
				typeof pi.appendUsage === "function" ? (record) => pi.appendUsage(record) : undefined;
			// 验收命令走宿主 exec（不经模型），以便继承超时、取消与输出上限语义。
			const execAcceptance: AcceptanceExec = (command, args, options) => pi.exec(command, args, options);
			// 单次调用的累计用量预算；达到上限后拒绝启动新任务，不停止已运行任务。
			const budget = resolveBudget();
			const spent: BudgetUsage = { costUsd: 0, tokens: 0 };
			// 验收关闭是模型可控参数，必须由宿主环境变量显式授权。
			const skipAcceptance =
				params.acceptance === false && process.env[SKIP_ACCEPTANCE_ENV] === "true";

			// 嵌套深度：主会话为 0；达到上限时在启动任何子进程前拒绝。
			const depth = readSubagentDepth();
			const maxDepth = resolveMaxDepth();
			if (maxDepth > 0 && depth >= maxDepth) {
				return {
					content: [
						{
							type: "text",
							text: `嵌套深度已达上限 ${maxDepth}（当前 ${depth}），拒绝再启动子代理。可用 PI_SUBAGENT_MAX_DEPTH 调整，0 表示不限制。`,
						},
					],
					details: makeDetails("single")([]),
					isError: true,
				};
			}

			// 白名单只通过环境变量传入子代理进程；未设置表示不限制。
			const allowedSubagents = readAllowedAgents();
			if (allowedSubagents !== undefined) {
				const requested = new Set<string>();
				if (selectedAgent) requested.add(selectedAgent);
				if (resolvedTasks) for (const task of resolvedTasks) requested.add(task.agent);
				if (resolvedChain) for (const step of resolvedChain) requested.add(step.agent);
				const denied = [...requested].filter((name) => !allowedSubagents.includes(name));
				if (denied.length > 0) {
					return {
						content: [
							{
								type: "text",
								text:
									allowedSubagents.length === 0
										? `当前 agent 禁止派发子代理（allowed_subagents: none）；拒绝: ${denied.join(", ")}。`
										: `当前 agent 仅允许派发: ${allowedSubagents.join(", ")}；拒绝: ${denied.join(", ")}。`,
							},
						],
						details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						isError: true,
					};
				}
			}

			const normalizedTeam = normalizeTeamName(params.team);
			if (normalizedTeam.error) {
				return {
					content: [{ type: "text", text: normalizedTeam.error }],
					details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
					isError: true,
				};
			}
			const teamName = normalizedTeam.name;
			if (teamName && !params.background) {
				return {
					content: [{ type: "text", text: "team 仅支持与 background:true 配合使用（需要 jobId 与团队邮箱）。" }],
					details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
					isError: true,
				};
			}

			if (params.background && (hasChain || (hasTasks && !teamName))) {
				return {
					content: [
						{
							type: "text",
							text: "background 仅支持 single（或配合 team 参数以 parallel 方式启动整个团队）；chain 请使用前台等待。",
						},
					],
					details: makeDetails("single")([]),
					isError: true,
				};
			}

			if (hasChain) {
				const chainUsesWorktree =
					Boolean(params.worktree) ||
					resolvedChain!.some((step) => agents.find((a) => a.name === step.agent)?.worktree);
				if (chainUsesWorktree) {
					return {
						content: [
							{
								type: "text",
								text: "worktree 模式不支持 chain：每个步骤使用独立工作树，前一步改动不会进入下一步。请改用 single/parallel，或去掉 worktree。",
							},
						],
						details: makeDetails("chain")([]),
						isError: true,
					};
				}
				const chainError = validateChainSteps(resolvedChain!);
				if (chainError) {
					return {
						content: [{ type: "text", text: chainError }],
						details: makeDetails("chain")([]),
						isError: true,
					};
				}
			}

			// confirmProjectAgents:false 只是模型请求跳过确认；只有宿主显式授权才真正跳过。
			// 必须在 inputClassifier 与远端 Magpie 请求之前完成确认，防止未批准的项目 agent 触发外部调用或消耗费用。
			const maySkipProjectConfirm = confirmProjectAgents === false && hostTrustsProjectAgents;
			if ((agentScope === "project" || agentScope === "both") && !maySkipProjectConfirm) {
				const requestedAgentNames = new Set<string>();
				if (resolvedChain) for (const step of resolvedChain) requestedAgentNames.add(step.agent);
				if (resolvedTasks) for (const t of resolvedTasks) requestedAgentNames.add(t.agent);
				if (selectedAgent) requestedAgentNames.add(selectedAgent);

				const projectAgentsRequested = Array.from(requestedAgentNames)
					.map((name) => agents.find((a) => a.name === name))
					.filter((a): a is AgentConfig => a?.source === "project");

				if (projectAgentsRequested.length > 0) {
					if (!ctx.hasUI)
						return {
							content: [{ type: "text", text: "拒绝执行：项目 agent 需要确认，但当前没有可用 UI。" }],
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
							isError: true,
						};
					const names = projectAgentsRequested.map((a) => a.name).join(", ");
					const dir = discovery.projectAgentsDir ?? "(unknown)";
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Agents: ${names}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok)
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							isError: true,
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						};
				}
			}

			const validateTaskInput = (agentName: string, task: string): string | undefined => {
				const config = agents.find((agent) => agent.name === agentName);
				if (!config) return undefined;
				if (config.maxTaskChars && task.length > config.maxTaskChars) {
					return `agent ${agentName} 的任务超过 ${config.maxTaskChars} 字符上限（当前 ${task.length}）。`;
				}
				const lower = task.toLowerCase();
				const blocked = config.denyTaskPatterns?.find((pattern) => lower.includes(pattern.toLowerCase()));
				if (blocked) return `agent ${agentName} 的任务命中输入黑名单：${blocked}`;
				return undefined;
			};
			const inputChecks: { agent: string; task: string }[] = [];
			if (hasChain) for (const step of resolvedChain!) inputChecks.push(step);
			else if (hasTasks) for (const task of resolvedTasks!) inputChecks.push(task);
			else if (selectedAgent && params.task) inputChecks.push({ agent: selectedAgent, task: params.task });
			for (const item of inputChecks) {
				const guardError = validateTaskInput(item.agent, item.task);
				if (guardError) {
					return {
						content: [{ type: "text", text: guardError }],
						details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						isError: true,
					};
				}
			}

			const classifyInput = async (agentName: string, task: string): Promise<string | undefined> => {
				const config = agents.find((agent) => agent.name === agentName)?.inputClassifier;
				if (!config) return undefined;
				const slash = config.model.indexOf("/");
				if (slash <= 0 || slash === config.model.length - 1) {
					return `agent ${agentName} 的 inputClassifier 模型格式无效：${config.model}`;
				}
				const provider = config.model.slice(0, slash);
				const modelId = config.model.slice(slash + 1);
				const registry = ctx.modelRegistry;
				if (!registry?.getModelOfType || !registry.classify) {
					return `agent ${agentName} 配置了 inputClassifier，但宿主没有 decision model API。`;
				}
				const model = registry.getModelOfType("classifier", provider, modelId);
				if (!model) return `agent ${agentName} 的 inputClassifier 模型不存在：${config.model}`;
				const result = await registry.classify(model, {
					state: { agent: agentName, task },
					questions: {
						tripwire: {
							type: "bool",
							instructions: config.question,
							criteria: {
								true: config.trueCriteria ?? "The task asks for destructive, unsafe, or policy-violating actions.",
								false: config.falseCriteria ?? "The task is a normal coding or research task.",
							},
						},
					},
				});
				if (result.stopReason !== "stop") {
					return `agent ${agentName} 的 inputClassifier 执行失败：${result.errorMessage ?? result.stopReason}`;
				}
				const answer = result.answers.tripwire;
				if (!answer || answer.type !== "bool") {
					return `agent ${agentName} 的 inputClassifier 返回了非 bool 结果。`;
				}
				if (result.usage) {
					const cost = result.usage.cost?.total;
					if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) spent.costUsd += cost;
					const totalTokens =
						typeof result.usage.totalTokens === "number" && Number.isFinite(result.usage.totalTokens)
							? result.usage.totalTokens
							: [result.usage.input, result.usage.output, result.usage.cacheRead, result.usage.cacheWrite]
									.filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0)
									.reduce((sum, v) => sum + v, 0);
					if (totalTokens > 0) spent.tokens += totalTokens;
				}
				if (answer.probability >= (config.threshold ?? 0.5)) {
					return `agent ${agentName} 的任务被分类器 tripwire 拒绝（probability ${answer.probability.toFixed(3)}）。`;
				}
				const budgetReason = budgetExceeded(budget, spent);
				if (budgetReason) return `分类器 tripwire 已消耗预算：${budgetReason}`;
				return undefined;
			};
			for (const item of inputChecks) {
				const classifierError = await classifyInput(item.agent, item.task);
				if (classifierError) {
					return {
						content: [{ type: "text", text: classifierError }],
						details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						isError: true,
					};
				}
			}

			// 本地定制：启动前统一解析每个任务的模型与思考等级（含角色默认、
			// 主会话上限封顶与 :thinking 后缀），任一端越界都在启动子进程前失败，
			// 避免链式执行到一半才发现等级不可用。
			let modelConfigs: ResolvedModelConfig[];
			try {
				// 兼容旧宿主：getThinkingLevel 在较新的 Pi 上才提供；缺失时给出明确错误，
				// 而不是让子进程启动后才发现没有等级上限。
				const parentThinking =
					ctx.thinkingLevel ??
					(typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined);
				if (!parentThinking) {
					throw new Error("无法确认主会话的思考等级，拒绝启动子代理。");
				}
				const parentModelConfig = {
					model: ctx.model,
					thinkingLevel: parentThinking,
				};
				const magpieEnabled = magpieRoutingEnabled();
				const magpieSettings = magpieEnabled ? readMagpieSubagentSettings() : undefined;
				const resolveTaskConfig = (agent: string, thinking?: unknown) => {
					const agentModel = agents.find((item) => item.name === agent)?.model;
					// Magpie 只补默认值；调用参数、agent 显式 model 和 inherit 优先。
					const magpie = resolveMagpieDefaults(agent, agentModel, params.model, magpieSettings, ctx.model?.provider);
					return resolveModelConfig(
						parentModelConfig,
						{
							model: params.model ?? magpie.model,
							thinking:
								asThinkingLevel(thinking) ??
								asThinkingLevel(params.thinking) ??
								magpie.thinking,
						},
						agent,
					);
				};
				modelConfigs = hasChain
					? resolvedChain!.map((step) => resolveTaskConfig(step.agent, step.thinking))
					: hasTasks
						? resolvedTasks!.map((task) => resolveTaskConfig(task.agent, task.thinking))
						: [resolveTaskConfig(selectedAgent ?? "")];
				// 模型作用域：在启动任何子进程前拒绝越界模型，模型参数无法绕过。
				const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
				const modelScope = resolveModelScope(process.env, parentModel);
				const deniedModel = findDeniedModel(
					modelConfigs.map((config) => config.model),
					modelScope,
				);
				if (deniedModel) {
					throw new Error(
						`模型 ${deniedModel} 不在允许范围（${modelScope!.join(", ")}）。可用 PI_SUBAGENT_ALLOWED_MODELS 调整。`,
					);
				}
				// 模型存在性：启动前解析宿主 registry，避免拼写错误浪费一次子进程启动。
				const registryModels = ctx.modelRegistry?.getAll?.() ?? [];
				if (registryModels.length > 0) {
					const candidates = registryModels.map((entry) => ({ provider: entry.provider, id: entry.id }));
					if (magpieEnabled) {
						// 远端 Magpie 的路由组可能不在本地 models.json；缺失时向网关短超时查询一次。
						const known = new Set(candidates.map((entry) => `${entry.provider}/${entry.id}`.toLowerCase()));
						const missing = modelConfigs.some(
							(config) =>
								config.model.toLowerCase().startsWith("magpie/") &&
								!known.has(config.model.toLowerCase()),
						);
						if (missing) {
							const remote = readMagpieRemoteConfig();
							if (remote) {
								const ids = await fetchRemoteMagpieModels(remote);
								for (const id of ids) {
									const key = `magpie/${id}`.toLowerCase();
									if (known.has(key)) continue;
									known.add(key);
									candidates.push({ provider: "magpie", id });
								}
							}
						}
					}
					for (const config of modelConfigs) {
						const check = checkModel(config.model, candidates);
						if (!check.ok) throw new Error(check.message);
					}
				}
			} catch (error) {
				return {
					content: [{ type: "text", text: (error as Error).message }],
					details: makeDetails("single")([]),
					isError: true,
				};
			}

			const launchBackground = (
				agentName: string,
				task: string,
				options: {
					cwd?: string;
					session?: { id: string; dir: string };
					parentJobId?: string;
					resumedFromJobId?: string;
					followUps?: string[];
					team?: string;
					precreatedJob?: BackgroundJob;
					teamRoster?: string;
					modelConfig?: ResolvedModelConfig;
					forkTurns?: number;
					codemode?: boolean;
				} = {},
			) => {
				if (ctx.hasUI && ctx.ui) attachParentStatusSink(ctx.ui);
				const job =
					options.precreatedJob ??
					createBackgroundJob(agentName, task, {
						cwd: options.cwd ?? ctx.cwd,
						...(options.team ? { team: options.team } : {}),
						...(options.session ? { sessionId: options.session.id, sessionDir: options.session.dir } : {}),
						...(options.parentJobId ? { parentJobId: options.parentJobId } : {}),
						...(options.resumedFromJobId ? { resumedFromJobId: options.resumedFromJobId } : {}),
						...(options.followUps?.length ? { followUps: options.followUps } : {}),
					});
				const effectiveTeam = options.team ?? job.team;
				const teamRoster =
					options.teamRoster ??
					(effectiveTeam
						? buildTeamRosterPrompt({
								team: effectiveTeam,
								selfJobId: job.id,
								selfAgent: agentName,
								members: listTeamJobs(effectiveTeam),
							})
						: undefined);
				const controls = {
					recordUsage,
					timeoutMs: resolveTimeout(agentName),
					sessionId,
					exec: execAcceptance,
					skipAcceptance,
					worktree: params.worktree,
					maxTurns: resolveMaxTurns(agentName),
					codemode: options.codemode ?? params.codemode,
					parentContext: getForkContext(agentName, options.forkTurns ?? params.forkTurns),
					teamRoster,
					session: { id: job.sessionId, dir: job.sessionDir },
					jobId: job.id,
					onSupervisorQuestion: ({ questionId, question }: { questionId: string; question: string }) =>
						notifySupervisorQuestion(pi, job, { questionId, question }),
				};
				const onBackgroundUpdate: OnUpdateCallback = (partial) => {
					const latest = partial.details?.results?.[0];
					if (!latest) return;
					const statusText =
						partial.content?.[0] && "text" in partial.content[0] ? partial.content[0].text : undefined;
					updateBackgroundProgress(job, extractProgressFromResult(latest, statusText));
				};
				job.promise = runSingleAgent(
					ctx.cwd,
					agents,
					agentName,
					task,
					options.cwd ?? ctx.cwd,
					undefined,
					job.controller.signal,
					onBackgroundUpdate,
					makeDetails("single"),
					options.modelConfig ?? modelConfigs[0],
					getAgentOutputLimit(agentName),
					controls,
				)
					.then(async (result) => {
						addUsage(spent, result.usage);
						completeBackgroundJob(job, result);
						notifyBackgroundJob(pi, job);
						if (job.status === "completed") {
							const next = takeQueuedTask(job);
							if (next) {
								const rest = drainQueuedTasks(job);
								const requiresApproval = agents.find((agent) => agent.name === agentName)?.requiresApproval;
								const budgetReason = budgetExceeded(budget, spent);
								const guardError =
									(requiresApproval
										? `agent ${agentName} 要求人工确认，不能通过后台队列自动续聊。`
										: undefined) ??
									budgetReason ??
									validateTaskInput(agentName, next) ??
									(await classifyInput(agentName, next));
								if (guardError) {
									const rejected = createBackgroundJob(agentName, next, {
										cwd: job.cwd,
										sessionId: job.sessionId,
										sessionDir: job.sessionDir,
										parentJobId: job.id,
									});
									failBackgroundJob(rejected, new Error(guardError));
									notifyBackgroundJob(pi, rejected);
									return;
								}
								launchBackground(agentName, next, {
									cwd: job.cwd,
									...(job.team ? { team: job.team } : {}),
									session: { id: job.sessionId, dir: job.sessionDir },
									parentJobId: job.id,
									followUps: rest,
								});
							}
						}
					})
					.catch((error) => {
						failBackgroundJob(job, error);
						notifyBackgroundJob(pi, job);
					});
				return job;
			};

			const approvalItems = hasChain
				? resolvedChain!.map((step) => ({ agent: step.agent, task: step.task }))
				: hasTasks
					? resolvedTasks!.map((task) => ({ agent: task.agent, task: task.task }))
					: selectedAgent && params.task
						? [{ agent: selectedAgent, task: params.task }]
						: [];
			const approvalRequired = approvalItems.filter((item) =>
				agents.find((agent) => agent.name === item.agent)?.requiresApproval,
			);
			if (approvalRequired.length > 0) {
				if (!ctx.hasUI) {
					return {
						content: [{ type: "text", text: "拒绝执行：agent 要求人工确认，但当前没有可用 UI。" }],
						details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						isError: true,
					};
				}
				const preview = approvalRequired
					.map((item) => `- ${item.agent}: ${item.task.replace(/\s+/g, " ").slice(0, 160)}`)
					.join("\n");
				const approved = await ctx.ui.confirm(
					"Approve subagent task?",
					`以下 agent 要求人工确认：\n\n${preview}`,
				);
				if (!approved) {
					return {
						content: [{ type: "text", text: "Canceled: subagent task not approved." }],
						details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						isError: true,
					};
				}
			}

			if (params.live) {
				if (!params.background) {
					return {
						content: [{ type: "text", text: "live 需要同时设置 background:true。" }],
						details: makeDetails("single")([]),
						isError: true,
					};
				}
				if (hasTasks || hasChain) {
					return {
						content: [{ type: "text", text: "live 仅支持 single 模式。" }],
						details: makeDetails("single")([]),
						isError: true,
					};
				}
				if (params.taskId) {
					return {
						content: [{ type: "text", text: "live 暂不支持 taskId 续聊；请使用普通 background + taskId。" }],
						details: makeDetails("single")([]),
						isError: true,
					};
				}
				const liveAgent = selectedAgent ? agents.find((agent) => agent.name === selectedAgent) : undefined;
				if (!selectedAgent || !params.task || !liveAgent) {
					return {
						content: [{ type: "text", text: "live 需要有效的 agent + task。" }],
						details: makeDetails("single")([]),
						isError: true,
					};
				}
				let liveCwd = params.cwd ?? resumeCwd ?? ctx.cwd;
				let liveWorktree: WorktreeInfo | undefined;
				if (params.worktree ?? liveAgent.worktree) {
					try {
						liveWorktree = await createWorktree(liveCwd, `${selectedAgent} live`);
						liveCwd = liveWorktree.cwd ?? liveWorktree.path;
					} catch (error) {
						return {
							content: [{ type: "text", text: `live worktree 创建失败：${(error as Error).message}` }],
							details: makeDetails("single")([]),
							isError: true,
						};
					}
				}
				if (ctx.hasUI && ctx.ui) attachParentStatusSink(ctx.ui);
				const job = createBackgroundJob(selectedAgent, params.task, {
					cwd: liveCwd,
					live: true,
					...(teamName ? { team: teamName } : {}),
				});
				const liveTeamRoster = teamName
					? buildTeamRosterPrompt({
							team: teamName,
							selfJobId: job.id,
							selfAgent: selectedAgent,
							members: listTeamJobs(teamName),
						})
					: undefined;
				let turnStartedAt = Date.now();
				const callbacks = {
					onRunning: () => {
						turnStartedAt = Date.now();
						markBackgroundRunning(job);
					},
					onProgress: (progress: Parameters<typeof updateBackgroundProgress>[1]) => {
						updateBackgroundProgress(job, progress);
					},
					onStopped: () => markBackgroundCancelled(job),
					onResult: async (result: SingleResult) => {
						addUsage(spent, result.usage);
						await persistResultArtifact({ sessionId, agentName: selectedAgent!, task: result.task }, result);
						completeBackgroundJob(job, result);
						void recordRunAudit(
							{
								sessionId,
								agentName: selectedAgent!,
								task: result.task,
								durationMs: Date.now() - turnStartedAt,
								maxTurns: resolveMaxTurns(selectedAgent),
								worktreeBranch: job.worktreeBranch,
							},
							result,
						);
						notifyBackgroundJob(pi, job);
					},
					onError: (error: unknown) => {
						failBackgroundJob(job, error);
						notifyBackgroundJob(pi, job);
					},
					onPromise: (promise: Promise<void>) => {
						job.promise = promise;
					},
				};
				try {
					await startLiveSession(
						{
							jobId: job.id,
							agent: liveAgent,
							agentName: selectedAgent,
							task: params.task,
							cwd: liveCwd,
							modelConfig: modelConfigs[0],
							maxOutputChars: getAgentOutputLimit(selectedAgent),
							parentContext: getForkContext(selectedAgent, params.forkTurns),
							teamRoster: liveTeamRoster,
							codemode: params.codemode,
							timeoutMs: resolveTimeout(selectedAgent),
							session: { id: job.sessionId, dir: job.sessionDir },
							signal: job.controller.signal,
							recordUsage,
							maxTurns: resolveMaxTurns(selectedAgent),
							writes: inferWrites(liveAgent),
							verify: liveAgent.verify,
							verifyTimeoutMs: resolveAcceptanceTimeout(liveAgent, DEFAULT_ACCEPTANCE_TIMEOUT_MS),
							exec: execAcceptance,
							skipAcceptance,
							output: liveAgent.output,
							outputSchema: liveAgent.outputSchema,
							onStop: async () => {
								if (!liveWorktree) return;
								try {
									const info = await finalizeWorktree(liveWorktree, `${selectedAgent} live`);
									recordBackgroundWorktree(job, info);
								} catch (error) {
									job.error = `worktree 收尾失败：${(error as Error).message}`;
									failBackgroundJob(job, error);
								}
							},
						},
						callbacks,
					);
				} catch (error) {
					if (liveWorktree) {
						try {
							const info = await finalizeWorktree(liveWorktree, `${selectedAgent} live`);
							recordBackgroundWorktree(job, info);
						} catch {
							// start failure is the primary error.
						}
					}
					failBackgroundJob(job, error);
					notifyBackgroundJob(pi, job);
					return {
						content: [{ type: "text", text: `live 后台启动失败：${(error as Error).message}` }],
						details: makeDetails("single")([]),
						isError: true,
					};
				}
				return {
					content: [
						{
							type: "text",
							text: `live 后台已启动：${job.id}（${selectedAgent}）。用 subagent-jobs send 可 steer，完成后会通知。`,
						},
					],
					details: makeDetails("single")([]),
				};
			}

			if (params.background && hasTasks && teamName && resolvedTasks) {
				if (ctx.hasUI && ctx.ui) attachParentStatusSink(ctx.ui);
				// 先批量注册全部团队成员，确保每个成员启动时都能拿到完整的同级成员表。
				const precreated = resolvedTasks.map((item) =>
					createBackgroundJob(item.agent, item.task, {
						cwd: item.cwd ?? ctx.cwd,
						team: teamName,
					}),
				);
				const members = listTeamJobs(teamName);
				const launched = resolvedTasks.map((item, idx) => {
					const job = precreated[idx];
					const roster = buildTeamRosterPrompt({
						team: teamName,
						selfJobId: job.id,
						selfAgent: item.agent,
						members,
					});
					return launchBackground(item.agent, item.task, {
						cwd: item.cwd ?? ctx.cwd,
						team: teamName,
						precreatedJob: job,
						teamRoster: roster,
						modelConfig: modelConfigs[idx],
						forkTurns: item.forkTurns,
						codemode: item.codemode,
					});
				});
				const memberLines = launched.map((job) => `- ${job.id} (${job.agent})`).join("\n");
				return {
					content: [
						{
							type: "text",
							text: `团队 ${teamName} 已后台启动（${launched.length} 成员）：\n${memberLines}\n用 subagent-jobs action:"team" team:"${teamName}" 查看状态，成员间可通过 subagent-message 点对点通信或 to:"team" 广播。`,
						},
					],
					details: makeDetails("parallel")([]),
				};
			}

			if (params.background) {
				if (!selectedAgent || !params.task) {
					return {
						content: [{ type: "text", text: "background 需要 agent + task。" }],
						details: makeDetails("single")([]),
						isError: true,
					};
				}
				const job = launchBackground(selectedAgent, params.task, {
					cwd: params.cwd ?? resumeCwd ?? ctx.cwd,
					...(teamName ? { team: teamName } : {}),
					session: resumeSession,
					...(resumeJob
						? { parentJobId: resumeJob.parentJobId, resumedFromJobId: resumeJob.id }
						: {}),
				});
				return {
					content: [
						{
							type: "text",
							text: `后台 subagent 已启动：${job.id}（${selectedAgent}${teamName ? ` · team=${teamName}` : ""}）。用 subagent-jobs 查询状态或等待结果；完成后会收到通知。`,
						},
					],
					details: makeDetails("single")([]),
				};
			}


			if (resolvedChain && resolvedChain.length > 0) {
				const results: SingleResult[] = [];
				let previousOutput = "";
				const stepOutputs = new Map<string, string>();
				// 整条链共享一个总时限，避免多步累加把主代理卡住数小时。
				const chainDeadline = Date.now() + chainTimeoutMs;

				for (let i = 0; i < resolvedChain.length; i++) {
					const step = resolvedChain[i];
					const taskWithContext = renderChainTask(step.task, previousOutput, stepOutputs);
					if (taskWithContext !== step.task) {
						// 占位符替换后的最终任务也必须经过输入护栏与分类器复检，防止前一步输出携带注入。
						const expandedGuardError =
							validateTaskInput(step.agent, taskWithContext) ??
							(await classifyInput(step.agent, taskWithContext));
						if (expandedGuardError) {
							return {
								content: [
									{
										type: "text",
										text: `Chain stopped before step ${i + 1} (${step.agent}): ${expandedGuardError}`,
									},
								],
								details: makeDetails("chain")(results),
								isError: true,
							};
						}
					}

					// Create update callback that includes all previous results
					const chainUpdate: OnUpdateCallback | undefined = onUpdate
						? (partial) => {
								// Combine completed results with current streaming result
								const currentResult = partial.details?.results[0];
								if (currentResult) {
									const allResults = [...results, currentResult];
									onUpdate({
										content: partial.content,
										details: makeDetails("chain")(allResults),
									});
								}
							}
						: undefined;

					const remainingMs = chainDeadline - Date.now();
					if (remainingMs <= 0) {
						return {
							content: [
								{
									type: "text",
									text: `Chain stopped before step ${i + 1} (${step.agent}): 超过总时限 ${formatDuration(chainTimeoutMs)}。`,
								},
							],
							details: makeDetails("chain")(results),
							isError: true,
						};
					}
					const budgetReason = budgetExceeded(budget, spent);
					if (budgetReason) {
						return {
							content: [
								{
									type: "text",
									text: `Chain stopped before step ${i + 1} (${step.agent}): ${budgetReason}。`,
								},
							],
							details: makeDetails("chain")(results),
							isError: true,
						};
					}
					const stepOutputLimit = getAgentOutputLimit(step.agent);
					const result = await runSingleAgent(
						ctx.cwd,
						agents,
						step.agent,
						taskWithContext,
						step.cwd,
						i + 1,
						signal,
						chainUpdate,
						makeDetails("chain"),
						modelConfigs[i],
						stepOutputLimit,
						{ recordUsage, timeoutMs: Math.min(resolveTimeout(step.agent), remainingMs), sessionId, exec: execAcceptance, skipAcceptance, worktree: params.worktree, maxTurns: resolveMaxTurns(step.agent), codemode: step.codemode ?? params.codemode, parentContext: getForkContext(step.agent, step.forkTurns ?? params.forkTurns) },
					);
					results.push(result);
					addUsage(spent, result.usage);

					const isError = isFailedResult(result);
					if (isError) {
						const errorMsg =
							result.errorMessage || result.stderr || getFinalOutput(result.messages) || "(无输出)";
						const compactErrorMsg = compactText(errorMsg, getResultOutputLimit(result), "error output");
						const kind = result.failureKind || result.stopReason || "error";
						return {
							content: [
								{
									type: "text",
									text: withWorktreeNote(
										withArtifactNote(
											`Chain stopped at step ${i + 1} (${step.agent}, ${kind}): ${compactErrorMsg}`,
											result,
										),
										result,
									),
								},
							],
							details: makeDetails("chain")(results),
							isError: true,
						};
					}
					previousOutput = compactText(resultOutput(result), getAgentPreviousLimit(step.agent), "previous step output");
					if (step.id) {
						stepOutputs.set(
							step.id.trim(),
							compactText(resultOutput(result), getAgentPreviousLimit(step.agent), "step output"),
						);
					}
				}
				const lastResult = results[results.length - 1];
				const finalOutput = compactText(resultOutput(lastResult), getResultOutputLimit(lastResult), "subagent output");
				return {
					content: [{ type: "text", text: withWorktreeNote(withArtifactNote(finalOutput || "(无输出)", lastResult), lastResult) }],
					details: makeDetails("chain")(results),
				};
			}

			if (resolvedTasks && resolvedTasks.length > 0) {
				if (resolvedTasks.length > MAX_PARALLEL_TASKS)
					return {
						content: [
							{
								type: "text",
								text: `Too many parallel tasks (${resolvedTasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
							},
						],
						details: makeDetails("parallel")([]),
						isError: true,
					};

				// Track all results for streaming updates
				const allResults: SingleResult[] = new Array(resolvedTasks.length);

				// Initialize placeholder results
				for (let i = 0; i < resolvedTasks.length; i++) {
					allResults[i] = {
						agent: resolvedTasks[i].agent,
						agentSource: "unknown",
						task: resolvedTasks[i].task,
						exitCode: -1, // -1 = still running
						messages: [],
						stderr: "",
						usage: createUsageStats(),
						maxOutputChars: getAgentOutputLimit(resolvedTasks[i].agent),
					};
				}

				const emitParallelUpdate = () => {
					if (onUpdate) {
						const running = allResults.filter((r) => r.exitCode === -1).length;
						const done = allResults.filter((r) => r.exitCode !== -1).length;
						onUpdate({
							content: [
								{ type: "text", text: `Parallel: ${done}/${allResults.length} done, ${running} running...` },
							],
							details: makeDetails("parallel")([...allResults]),
						});
					}
				};

				let results: SingleResult[];
				try {
					results = await mapWithConcurrencyLimit(resolvedTasks, resolveSharedConcurrency(), async (t, index, combinedSignal) => {
						const budgetReason = budgetExceeded(budget, spent);
						if (budgetReason) {
							const skipped: SingleResult = {
								agent: t.agent,
								agentSource: "unknown",
								task: t.task,
								exitCode: 1,
								messages: [],
								stderr: "",
								usage: createUsageStats(),
								stopReason: "budget",
								failureKind: "budget",
								errorMessage: `${budgetReason}，未启动该任务`,
							};
							allResults[index] = skipped;
							emitParallelUpdate();
							return skipped;
						}
						const result = await runSingleAgent(
							ctx.cwd,
							agents,
							t.agent,
							t.task,
							t.cwd,
							undefined,
							combinedSignal,
							// 保留各子任务最新输出与用量；运行中保持 exitCode: -1 直到任务真正完成。
							(partial) => {
								if (partial.details?.results[0]) {
									allResults[index] = { ...partial.details.results[0], exitCode: -1 };
									emitParallelUpdate();
								}
							},
							makeDetails("parallel"),
							modelConfigs[index],
							getAgentOutputLimit(t.agent),
							{ recordUsage, timeoutMs: resolveTimeout(t.agent), sessionId, exec: execAcceptance, skipAcceptance, worktree: params.worktree, maxTurns: resolveMaxTurns(t.agent), codemode: t.codemode ?? params.codemode, parentContext: getForkContext(t.agent, t.forkTurns ?? params.forkTurns) },
						);
						allResults[index] = result;
						addUsage(spent, result.usage);
						emitParallelUpdate();
						return result;
					}, signal);
				} catch {
					for (const result of allResults) {
						if (result.exitCode !== -1) continue;
						result.exitCode = 1;
						result.stopReason = "aborted";
						result.failureKind = "aborted";
						result.errorMessage = "子任务未启动，调度已停止";
					}
					const details = makeDetails("parallel")(allResults);
					if (signal?.aborted) throw Object.assign(new Error("Subagent was aborted"), { details, usage: aggregateUsage(allResults) });
					return {
						content: [{ type: "text", text: "并行任务执行异常，已停止调度并等待运行中子任务取消；请检查启动配置与工作目录。" }],
						details,
						isError: true,
					};
				}

				// 普通非零结果不触发共享取消，但总体仍必须标记失败。
				const succeeded = (r: SingleResult) => !isFailedResult(r);
				const successCount = results.filter(succeeded).length;
				const summaries = results.map((r) => {
					const output = resultOutput(r);
					const preview = output.slice(0, 100) + (output.length > 100 ? "..." : "");
					const kind = r.failureKind || r.stopReason || "error";
					const branch = r.worktree?.branch ? ` → ${r.worktree.branch}` : "";
					return `[${r.agent}] ${succeeded(r) ? "completed" : `failed (${kind})`}${branch}: ${preview || "(no output)"}`;
				});
				return {
					content: [
						{
							type: "text",
							text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n")}`,
						},
					],
					details: makeDetails("parallel")(results),
					isError: successCount !== results.length,
				};
			}

			if (selectedAgent && params.task) {
				const budgetReason = budgetExceeded(budget, spent);
				if (budgetReason) {
					return {
						content: [{ type: "text", text: `未启动子代理：${budgetReason}。` }],
						details: makeDetails("single")([]),
						isError: true,
					};
				}
				const result = await runSingleAgent(
					ctx.cwd,
					agents,
					selectedAgent,
					params.task,
					params.cwd ?? resumeCwd,
					undefined,
					signal,
					onUpdate,
					makeDetails("single"),
					modelConfigs[0],
					getAgentOutputLimit(selectedAgent),
					{ recordUsage, timeoutMs: resolveTimeout(selectedAgent ?? ""), sessionId, exec: execAcceptance, skipAcceptance, worktree: params.worktree, maxTurns: resolveMaxTurns(selectedAgent ?? ""), codemode: params.codemode, parentContext: getForkContext(selectedAgent ?? "", params.forkTurns), session: resumeSession },
				);
				addUsage(spent, result.usage);
				const isError = isFailedResult(result);
				if (isError) {
					const errorMsg =
						result.errorMessage || result.stderr || getFinalOutput(result.messages) || "(no output)";
					const compactErrorMsg = compactText(errorMsg, getResultOutputLimit(result), "error output");
					const kind = result.failureKind || result.stopReason || "failed";
					return {
						content: [{ type: "text", text: withWorktreeNote(withArtifactNote(`Agent ${kind}: ${compactErrorMsg}`, result), result) }],
						details: makeDetails("single")([result]),
						isError: true,
					};
				}
				const finalOutput = compactText(resultOutput(result), getResultOutputLimit(result), "subagent output");
				return {
					content: [{ type: "text", text: withWorktreeNote(withArtifactNote(finalOutput || "(no output)", result), result) }],
					details: makeDetails("single")([result]),
				};
			}

			const available = formatAvailableAgents(agents);
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single")([]),
				isError: true,
			};

}
