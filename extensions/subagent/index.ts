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

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.js";
import { type ResolvedModelConfig, resolveModelConfig, THINKING_LEVELS } from "./model-config.js";
import { waitForProcess } from "./process-lifecycle.js";
import { getFinalOutput, hasTextOutput } from "./message-output.js";
import { createSharedLimiter, mapWithConcurrencyLimit, pruneIdleLimiters } from "./concurrency.js";
import { appendAudit, artifactMaxAgeMs, artifactRoot, ARTIFACT_MAX_AGE_DAYS_ENV, cleanupArtifacts, shouldPersistOutput, writeArtifact } from "./artifact.js";
import {
	DEFAULT_ACCEPTANCE_TIMEOUT_MS,
	runAcceptance,
	resolveAcceptanceTimeout,
	type AcceptanceExec,
	type AcceptanceResult,
} from "./acceptance.js";
import { renderChainTask, validateChainSteps } from "./chain.js";
import { getWriteLock, inferWrites } from "./write-lock.js";
import { createWorktree, finalizeWorktree, type WorktreeInfo } from "./worktree.js";
import { findDeniedModel, MODEL_SCOPE_ENV, resolveModelScope } from "./model-scope.js";
import { checkModel } from "./model-check.js";
import { addUsage, budgetExceeded, MAX_COST_ENV, MAX_TOKENS_ENV, resolveBudget, type BudgetUsage } from "./budget.js";
import { lintAgents } from "./lint.js";
import { collectArtifactStats, formatDoctorReport } from "./doctor.js";
import { LineBuffer, TailBuffer, MessageBuffer, ToolIdBuffer } from "./output-buffer.js";
import { describeSpawnFailure } from "./spawn-failure.js";
import {
	accumulateUsage,
	aggregateUsage,
	buildUsageRecord,
	createUsageStats,
	formatUsageStats,
	type SubagentUsageRecord,
	type UsageStats,
} from "./usage.js";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const COLLAPSED_ITEM_COUNT = 10;
const DEFAULT_MAX_OUTPUT_CHARS = 3000;
const DEFAULT_MAX_PREVIOUS_CHARS = 2400;
/** 子代理默认超时：与主流实现保持同量级，避免卡住主会话。 */
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 60 * 60 * 1000;
/** 整条链的总时限默认值与上限（防止多步累加无限拉长）。 */
const DEFAULT_CHAIN_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_CHAIN_TIMEOUT_MS = 4 * 60 * 60 * 1000;

function compactText(text: string, maxChars = DEFAULT_MAX_OUTPUT_CHARS, label = "output"): string {
	const normalized = text.trim();
	if (normalized.length <= maxChars) return normalized;
	if (maxChars <= 200) return normalized.slice(0, maxChars);
	const marker = `\n\n[${label} truncated: ${normalized.length - maxChars} chars omitted. Ask for full output only if necessary.]\n\n`;
	const head = Math.max(80, Math.floor((maxChars - marker.length) * 0.7));
	const tail = Math.max(40, maxChars - marker.length - head);
	return normalized.slice(0, head).trimEnd() + marker + normalized.slice(-tail).trimStart();
}

function buildSubagentOutputPolicy(maxOutputChars: number): string {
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

function formatDuration(ms: number): string {
	if (ms % 60000 === 0) return `${ms / 60000} 分钟`;
	if (ms % 1000 === 0) return `${ms / 1000} 秒`;
	return `${ms} 毫秒`;
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const offset = args.offset as number | undefined;
			const limit = args.limit as number | undefined;
			let text = themeFg("accent", filePath);
			if (offset !== undefined || limit !== undefined) {
				const startLine = offset ?? 1;
				const endLine = limit !== undefined ? startLine + limit - 1 : "";
				text += themeFg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	exitCode: number;
	messages: Message[];
	stderr: string;
	outputTruncated?: boolean;
	messagesTruncated?: boolean;
	stderrTruncated?: boolean;
	toolIdsTruncated?: boolean;
	usage: UsageStats;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	stopReason?: string;
	/** 结构化失败分类；成功时为空。 */
	failureKind?: FailureKind;
	errorMessage?: string;
	/** spawn 失败时的可行动诊断；正常退出时为空。 */
	spawnError?: string;
	/** 完整输出较大时落盘的文件路径。 */
	artifactPath?: string;
	artifactTruncated?: boolean;
	/** output: json 校验通过后的解析结果。 */
	structuredOutput?: unknown;
	/** agent 声明的验收命令结果；未声明时为空。 */
	acceptance?: AcceptanceResult;
	/** worktree 模式的分支与合并信息。 */
	worktree?: WorktreeInfo;
	step?: number;
	maxOutputChars?: number;
}

interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
}

function compactResultForDetails(result: SingleResult, maxChars: number): SingleResult {
	const output = compactText(getFinalOutput(result.messages), maxChars, "subagent output");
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
function withArtifactNote(text: string, result: SingleResult): string {
	if (!result.artifactPath) return text;
	const label = result.artifactTruncated ? "完整输出已截断保存" : "完整输出已保存";
	return `${text}\n\n[${label}: ${result.artifactPath}]`;
}

/** 给模型面向的文本追加 worktree 分支信息。 */
function withWorktreeNote(text: string, result: SingleResult): string {
	if (!result.worktree?.branch) return text;
	return `${text}\n\n[改动已提交到分支 ${result.worktree.branch}；合并: ${result.worktree.mergeCommand}]`;
}

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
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

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

/**
 * 失败分类：父代理可据此决定重试、缩小任务还是放弃。
 * - spawn：子进程无法启动
 * - timeout：超过运行时限
 * - aborted：调用方取消
 * - empty：正常退出但无文本输出
 * - model：模型返回 error 停止原因
 * - output：输出/去重超过容量
 * - runtime：其他执行异常
 * - acceptance：agent 声明的验收命令未通过
 * - budget：单次调用的成本/用量预算已耗尽
 * - schema：agent 要求 JSON 输出但解析失败
 */
export type FailureKind =
	| "spawn"
	| "timeout"
	| "aborted"
	| "empty"
	| "model"
	| "output"
	| "runtime"
	| "acceptance"
	| "budget"
	| "schema";

/** Pi 1.8.0+ 的用量上报入口；旧版宿主没有 `pi.appendUsage`，不会提供回调。 */
type RecordUsage = (record: SubagentUsageRecord) => void;

/** 进程级共享并发池的默认值与上限。 */
const DEFAULT_SHARED_CONCURRENCY = 4;
const MAX_SHARED_CONCURRENCY = 16;
export const MAX_CONCURRENCY_ENV = "PI_SUBAGENT_MAX_CONCURRENCY";

/** 读取共享并发上限；未设置或非法值回退默认值。 */
export function resolveSharedConcurrency(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[MAX_CONCURRENCY_ENV]?.trim();
	if (!raw) return DEFAULT_SHARED_CONCURRENCY;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 1 || value > MAX_SHARED_CONCURRENCY) return DEFAULT_SHARED_CONCURRENCY;
	return value;
}

const sharedLimiter = createSharedLimiter(resolveSharedConcurrency());

// 按 agent 的 maxConcurrency 限制同一角色的并发；未设置时只受共享池限制。
const agentLimiters = new Map<string, ReturnType<typeof createSharedLimiter>>();
function getAgentLimiter(name: string, limit: number): ReturnType<typeof createSharedLimiter> {
	pruneIdleLimiters(agentLimiters);
	const key = `${name}:${limit}`;
	let limiter = agentLimiters.get(key);
	if (!limiter) {
		limiter = createSharedLimiter(limit);
		agentLimiters.set(key, limiter);
	}
	return limiter;
}

// 启动时清理过期落盘文件：避免系统临时目录无限增长；失败不影响加载。
void cleanupArtifacts().catch(() => {});

/** 嵌套深度与白名单环境变量。 */
export const DEPTH_ENV = "PI_SUBAGENT_DEPTH";
export const MAX_DEPTH_ENV = "PI_SUBAGENT_MAX_DEPTH";
export const ALLOWED_AGENTS_ENV = "PI_SUBAGENT_ALLOWED_AGENTS";
export const SKIP_ACCEPTANCE_ENV = "PI_SUBAGENT_ALLOW_SKIP_ACCEPTANCE";
const DEFAULT_MAX_DEPTH = 2;

function readNonNegativeInt(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const value = Number(raw.trim());
	return Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** 当前子代理深度；主会话为 0。 */
export function readSubagentDepth(env: NodeJS.ProcessEnv = process.env): number {
	return readNonNegativeInt(env[DEPTH_ENV]) ?? 0;
}

/** 允许的最大嵌套深度；0 表示不限制。 */
export function resolveMaxDepth(env: NodeJS.ProcessEnv = process.env): number {
	return readNonNegativeInt(env[MAX_DEPTH_ENV]) ?? DEFAULT_MAX_DEPTH;
}

/** 当前子代理允许派发的 agent 列表；未设置表示不限制。 */
export function readAllowedAgents(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
	const raw = env[ALLOWED_AGENTS_ENV]?.trim();
	if (!raw) return undefined;
	const allowed = raw
		.split(",")
		.map((name) => name.trim())
		.filter(Boolean);
	return allowed.length > 0 ? allowed : undefined;
}

/** 构造子进程环境：深度 +1，并把本 agent 的白名单传给下一层。 */
export function buildChildEnvironment(
	agent: { allowedSubagents?: string[]; unsetEnv?: string[] },
	depth: number,
	base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base };
	// 先按 agent 声明移除变量，再写入代码控制的嵌套变量，后者不可被 unsetEnv 覆盖。
	for (const key of agent.unsetEnv ?? []) delete env[key];
	env[DEPTH_ENV] = String(depth + 1);
	// 空字符串表示下一层不受白名单限制，避免继承上一层无关的名单。
	env[ALLOWED_AGENTS_ENV] = agent.allowedSubagents?.join(",") ?? "";
	return env;
}

/** 一次子代理运行的运行时控制项。 */
interface RunControls {
	/** 把 assistant 消息的用量上报给父会话；旧版 Pi 不传。 */
	recordUsage?: RecordUsage;
	/** 单任务超时毫秒数。 */
	timeoutMs?: number;
	/** 当前会话 ID，用于结果落盘目录；不可用时跳过落盘。 */
	sessionId?: string;
	/** 执行验收命令；由 execute 注入。 */
	exec?: AcceptanceExec;
	/** 是否跳过验收（仅宿主授权时由 execute 置位）。 */
	skipAcceptance?: boolean;
	/** 是否在临时 worktree 中运行。 */
	worktree?: boolean;
}

/**
 * 失败结果：非零退出、已知失败停止原因，或空回答。
 * `timeout` 与 `empty` 由 runSingleAgent 在收尾时标注。
 */
function isFailedResult(result: SingleResult): boolean {
	return (
		result.exitCode !== 0 ||
		result.stopReason === "error" ||
		result.stopReason === "aborted" ||
		result.stopReason === "timeout" ||
		result.stopReason === "empty" ||
		result.stopReason === "acceptance" ||
		result.stopReason === "budget" ||
		result.stopReason === "schema"
	);
}

export function formatAvailableAgents(agents: readonly AgentConfig[]): string {
	if (agents.length === 0) {
		return "none（未发现 agent；请在 ~/.pi/agent/agents/*.md 或 .pi/agents/*.md 创建，示例见插件 examples/agents/）";
	}
	return agents.map((agent) => `${agent.name} (${agent.source})`).join(", ");
}

async function runSingleAgent(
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
	// 先取 per-agent 名额，再取共享名额，避免占着共享池等待角色名额。
	const run = () =>
		sharedLimiter.run(
			() =>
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
					controls,
				),
			signal,
		);
	const limit = agents.find((item) => item.name === agentName)?.maxConcurrency;
	const withAgent = () => (limit ? getAgentLimiter(agentName, limit).run(run, signal) : run());
	const agent = agents.find((item) => item.name === agentName);
	const useWorktree = controls.worktree ?? agent?.worktree ?? false;
	// worktree 是独立工作树，不需要仓库写锁；只读任务同样不取锁。
	if (!agent || !inferWrites(agent) || useWorktree) return withAgent();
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
	return getWriteLock(cwd ?? defaultCwd).run(withAgent, signal);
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

	const args: string[] = ["--mode", "json", "-p", "--no-session"];
	// 子代理默认不加载技能；显式声明 skills: inherit 时才继承。
	if (agent.skills !== "inherit") args.push("--no-skills");
	args.push("--no-prompt-templates");
	// 默认继承项目/全局 AGENTS.md；显式关闭时传 --no-context-files。
	if (agent.inheritContextFiles === false) args.push("--no-context-files");
	// extensions: none 与嵌套冲突：需要 subagent 工具时必须保留扩展加载。
	if (agent.extensions === "none" && !agent.tools?.includes("subagent")) args.push("--no-extensions");
	// 本地定制：模型与思考等级由调用前解析（含角色默认与主会话上限封顶）。
	args.push("--model", modelConfig.model, "--thinking", modelConfig.thinkingLevel);
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));
	// 空数组表示 tools: none；未声明表示继承宿主全部工具。
	else if (agent.tools) args.push("--no-tools");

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

	// 审计记录：每任务一行；失败不影响任务结果。
	const recordAudit = async () => {
		if (!sessionId) return;
		try {
			await appendAudit(sessionId, {
				agent: agentName,
				task: task.slice(0, 200),
				exitCode: currentResult.exitCode,
				failureKind: currentResult.failureKind,
				stopReason: currentResult.stopReason,
				tokens:
					currentResult.usage.input +
					currentResult.usage.output +
					currentResult.usage.cacheRead +
					currentResult.usage.cacheWrite,
				costUsd: currentResult.usage.cost,
				durationMs: Date.now() - startedAt,
				artifactPath: currentResult.artifactPath,
			});
		} catch {
			// 审计失败不影响任务。
		}
	};

	// 由子进程事件流驱动；节流器在 Promise 内赋值，完成时由 flushUpdate 强制刷新。
	let emitUpdate = () => {};
	let flushUpdate = () => {};
	let effectiveCwd = cwd ?? defaultCwd;
	let worktreeInfo: WorktreeInfo | undefined;

	try {
		if (controls.worktree ?? agent.worktree) {
			try {
				worktreeInfo = await createWorktree(effectiveCwd, `${agentName}${step ? `-step-${step}` : ""}`);
				effectiveCwd = worktreeInfo.path;
			} catch (error) {
				currentResult.exitCode = 1;
				currentResult.stopReason = "error";
				currentResult.failureKind = "runtime";
				currentResult.errorMessage = (error as Error).message;
				await recordAudit();
				return currentResult;
			}
		}
		if (signal?.aborted) throw new Error("Subagent was aborted");
		const boundedSystemPrompt = `${agent.systemPrompt.trim()}${buildSubagentOutputPolicy(maxOutputChars)}`;
		if (boundedSystemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, boundedSystemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		if (signal?.aborted) throw new Error("Subagent was aborted");
		let timedOut = false;
		const exitCode = await new Promise<number>((resolve, reject) => {
			const invocation = getPiInvocation(args);
			const proc = spawn(invocation.command, invocation.args, {
				cwd: effectiveCwd,
				shell: false,
				stdio: ["pipe", "pipe", "pipe"],
				// 每层深度 +1；本 agent 的白名单随环境传给下一层。
				env: buildChildEnvironment(agent, depth),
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
				if (callbackFailed || outputFailed || !line.trim()) return;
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
						// 逐条上报，父会话统计与子进程实际产生的每条响应一一对应；中断或失败前
						// 已返回的消息同样计入，避免成本漏报。
						const usageRecord = buildUsageRecord(agentName, msg);
						if (usageRecord) recordUsage?.(usageRecord);
						if (!currentResult.model && msg.model) currentResult.model = msg.model;
						// 超时后保留超时原因，避免被终止前的最后一条消息覆盖。
						if (msg.stopReason && currentResult.stopReason !== "timeout")
							currentResult.stopReason = msg.stopReason;
						if (msg.stopReason === "error") currentResult.failureKind ??= "model";
						if (msg.errorMessage && currentResult.stopReason !== "timeout")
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
				else resolve(timedOut ? 124 : outputFailed ? 1 : code);
			}, (error) => {
				flushUpdate();
				clearTimeoutTimer();
				if (timedOut) resolve(124);
				else if (callbackFailed) reject(firstCallbackError);
				else if (outputFailed && !signal?.aborted) resolve(1);
				else reject(error);
			});

			// waitForProcess 已把 error 折算为退出码；这里只留下可行动的诊断，
					// 让「找不到 pi」不再退化成一句莫名的 exitCode 1。
			proc.on("error", (error: NodeJS.ErrnoException) => {
				if (currentResult.spawnError === undefined) {
					currentResult.spawnError = describeSpawnFailure(error, invocation.command);
				}
			});
		});

		currentResult.exitCode = exitCode;
		// 启动失败与被启动进程自身失败是两回事：前者必须给出可行动的诊断。
		if (currentResult.spawnError !== undefined) {
			currentResult.failureKind = "spawn";
			throw new Error(`子 agent 进程启动失败：${currentResult.spawnError}`);
		}
		// 成功退出但没有任何文本：视为失败，避免空回答被当成已完成。
		// 已有失败分类（如 model）时保留原分类，不降级为空回答。
		if (
			currentResult.exitCode === 0 &&
			currentResult.failureKind === undefined &&
			!hasTextOutput(currentResult.messages)
		) {
			currentResult.stopReason = "empty";
			currentResult.failureKind = "empty";
			currentResult.errorMessage = currentResult.errorMessage || "子代理未返回任何文本输出";
		}
		// 输出格式契约：agent 声明 output: json 时由父进程解析校验。
		if (
			agent.output === "json" &&
			currentResult.exitCode === 0 &&
			currentResult.failureKind === undefined &&
			hasTextOutput(currentResult.messages)
		) {
			try {
				currentResult.structuredOutput = parseStructuredOutput(getFinalOutput(currentResult.messages));
			} catch (error) {
				currentResult.failureKind = "schema";
				currentResult.stopReason = "schema";
				currentResult.errorMessage = `输出不是合法 JSON：${(error as Error).message}`;
			}
		}
		// 验收命令只来自 agent frontmatter；模型只能选择 agent，无法传入命令。
		const verifyCommand = agent.verify?.trim();
		if (
			verifyCommand &&
			controls.exec &&
			!controls.skipAcceptance &&
			currentResult.exitCode === 0 &&
			currentResult.failureKind === undefined &&
			hasTextOutput(currentResult.messages) &&
			!signal?.aborted
		) {
			const acceptance = await runAcceptance({
				command: verifyCommand,
				cwd: effectiveCwd,
				timeoutMs: resolveAcceptanceTimeout(agent, DEFAULT_ACCEPTANCE_TIMEOUT_MS),
				signal,
				exec: controls.exec,
			});
			currentResult.acceptance = acceptance;
			if (!acceptance.passed) {
				currentResult.failureKind = "acceptance";
				currentResult.stopReason = "acceptance";
				currentResult.errorMessage = `验收命令失败（${verifyCommand}，exit ${acceptance.exitCode}${acceptance.timedOut ? "，超时" : ""}）：${acceptance.output || "(无输出)"}`;
			}
		}
		// 完整输出较大时落盘（成功与失败都保留），模型只接收摘要与路径。
		if (sessionId && hasTextOutput(currentResult.messages)) {
			const fullOutput = getFinalOutput(currentResult.messages);
			if (shouldPersistOutput(fullOutput)) {
				try {
					const artifact = await writeArtifact({
						sessionId,
						agent: agentName,
						task,
						output: fullOutput,
						model: currentResult.model,
						usage: currentResult.usage,
						status: currentResult.failureKind ? `failed (${currentResult.failureKind})` : "ok",
					});
					currentResult.artifactPath = artifact.path;
					currentResult.artifactTruncated = artifact.truncated;
				} catch {
					// 落盘是附加能力，不能因为它失败而让任务失败。
				}
			}
		}
		await recordAudit();
		return currentResult;
	} catch (error) {
		currentResult.exitCode = 1;
		if (currentResult.stopReason !== "timeout") {
			currentResult.stopReason = signal?.aborted ? "aborted" : "error";
			const detail = error instanceof Error ? error.message : "";
			currentResult.errorMessage = signal?.aborted
				? "子任务已取消"
				: detail.startsWith("worktree")
					? detail
					: "子任务执行异常，请检查启动配置与工作目录";
		}
		currentResult.failureKind ??= signal?.aborted ? "aborted" : "runtime";
		currentResult.spawnError = undefined;
		try {
			flushUpdate();
		} catch {
			// 错误状态通知失败不能覆盖原始异常，包括 falsy 抛出值。
		}
		await recordAudit();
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
			}
		}
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
	}
}

const TaskThinkingSchema = StringEnum(THINKING_LEVELS, {
	description: "按本任务难度选择思考等级，不得高于主会话；优先于调用级 thinking。省略时侦查默认为 low，其他角色为 medium，并按主会话上限封顶。",
});

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	thinking: Type.Optional(TaskThinkingSchema),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	id: Type.Optional(
		Type.String({
			description:
				"Optional unique id for this step's output; later steps can reference it as {steps.id}. Allowed: letters, digits, _, ., -.",
		}),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	thinking: Type.Optional(TaskThinkingSchema),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

/**
 * `params` 的类型来源随宿主版本变化。
 *
 * Pi 1.5 起工具参数校验换到 `@earendil-works/pi-schema`，`StringEnum` 的返回类型
 * 不再是 TypeBox 的 `TUnsafe<T>`，`Static` 在部分 tsconfig 下退化成 `{}`。
 * 运行期生成的仍是 `{type:"string", enum:[...]}`，校验结果正确；这里只把类型
 * 收回声明式的联合类型，不改变任何运行行为。
 */
const AGENT_SCOPES: readonly AgentScope[] = ["user", "project", "both"];

function asAgentScope(value: unknown): AgentScope {
	return AGENT_SCOPES.includes(value as AgentScope) ? (value as AgentScope) : "user";
}

function asThinkingLevel(value: unknown): ThinkingLevel | undefined {
	return THINKING_LEVELS.includes(value as ThinkingLevel) ? (value as ThinkingLevel) : undefined;
}

/**
 * 宿主授权用的环境变量名：只有宿主显式把它设为 true 时，
 * 才允许跳过项目级 agent 的确认。
 *
 * 该授权刻意不由工具参数提供：confirmProjectAgents 是模型可控输入，
 * 模型传 false 只表示“本次调用请求跳过确认”，本身不是可信授权。
 */
export const TRUST_PROJECT_AGENTS_ENV = "PI_SUBAGENT_TRUST_PROJECT_AGENTS";

/** 读取宿主授权；未设置视为未授权；非法值显式报错且不回显原值。 */
export function readTrustProjectAgents(env: Record<string, string | undefined> = process.env): boolean {
	const raw = env[TRUST_PROJECT_AGENTS_ENV];
	if (raw === undefined) return false;
	const value = raw.trim();
	if (value !== "true" && value !== "false") {
		throw new Error(`${TRUST_PROJECT_AGENTS_ENV} 必须为 true 或 false`);
	}
	return value === "true";
}

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({
			description:
				"Request to skip the project-agent confirmation for this call. Default: true. " +
				"This is model-controlled input, not a trusted authorization: the skip only takes effect when the host sets PI_SUBAGENT_TRUST_PROJECT_AGENTS=true.",
			default: true,
		}),
	),
	// No schema defaults: an omitted override must preserve per-agent configuration.
	maxOutputChars: Type.Optional(
		Type.Number({
			description: `Override the max characters returned per agent. Omit to use the agent configuration, falling back to ${DEFAULT_MAX_OUTPUT_CHARS}.`,
		}),
	),
	maxPreviousChars: Type.Optional(
		Type.Number({
			description: `Override the max characters passed between chain steps. Omit to use the previous agent configuration, falling back to ${DEFAULT_MAX_PREVIOUS_CHARS}.`,
		}),
	),
	timeoutMs: Type.Optional(
		Type.Number({
			minimum: MIN_TIMEOUT_MS,
			maximum: MAX_TIMEOUT_MS,
			description: `单次子代理的超时毫秒数（所有模式共用），范围 ${MIN_TIMEOUT_MS}–${MAX_TIMEOUT_MS}；省略时 ${formatDuration(DEFAULT_TIMEOUT_MS)}。`,
		}),
	),
	worktree: Type.Optional(
		Type.Boolean({
			description:
				"是否在临时 git worktree 中运行。改动会提交到新分支并在结果中返回分支名与合并命令；仅对 git 仓库有效。",
		}),
	),
	acceptance: Type.Optional(
		Type.Boolean({
			description:
				"是否执行 agent 的 verify 验收。省略或 true 都执行；false 仅在宿主设置 PI_SUBAGENT_ALLOW_SKIP_ACCEPTANCE=true 时生效。",
		}),
	),
	chainTimeoutMs: Type.Optional(
		Type.Number({
			minimum: MIN_TIMEOUT_MS,
			maximum: MAX_CHAIN_TIMEOUT_MS,
			description: `整条链的总时限毫秒数（仅 chain 模式），省略时 ${formatDuration(DEFAULT_CHAIN_TIMEOUT_MS)}；每一步仍受 timeoutMs 限制。`,
		}),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
	model: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				"覆盖本次调用的模型（适用于所有执行模式）；省略时继承主会话当前模型。接受 provider/id，可带 :thinking 后缀，后缀等级受主会话上限封顶。",
		}),
	),
	thinking: Type.Optional(TaskThinkingSchema),
});

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate one self-contained task to a specialized subagent that runs with its own context window.",
			"",
			"Use it when the raw output would flood your context and you will not need the details later (repo-wide recon, long command output, multi-file search), when several genuinely independent investigations can run at once, or when you want a focused review/plan pass.",
			"Do it yourself when the change is local to a file you already know, the answer is already in your context, the step needs the user's confirmation, or delegation would just add a round trip.",
			"",
			"Cost: each call spawns a separate pi process that cannot see your conversation, so the task must be self-contained; the reply is a compressed summary and startup adds latency.",
			"",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			'Default agent scope is "user" (~/.pi/agent/agents). Set agentScope: "both" or "project" to include project-local agents.',
			"Project-local agents require confirmation unless the host authorizes skipping it with PI_SUBAGENT_TRUST_PROJECT_AGENTS=true; the confirmProjectAgents parameter is model-controlled and never grants that trust.",
		].join("\n"),
		promptSnippet:
			"Delegate a self-contained task to an isolated subagent when raw output would flood your context; choose among discovered agents by their description",
		promptGuidelines: [
			"Decide per task rather than defaulting to delegation: delegate self-contained work whose raw output you would not reuse; do the work directly when it is a small edit at a known location, a single command, or something already answered in your context.",
			"Never delegate before understanding the problem — survey just enough yourself to write a self-contained task, then hand off the expensive part.",
			"Each subagent cannot see your conversation: the task must carry all needed context, and its reply is a compressed summary, so ask for the details you will actually need.",
			"Do not delegate trivial edits, steps that need the user's confirmation, or work whose answer is already in your context — that only adds a round trip.",
			"Use parallel mode only for genuinely independent tasks that share neither files nor ordering; otherwise run them one at a time.",
			"Use chain mode only when each step consumes the previous step's output on the same target (e.g. agent A → agent B → agent C). Do not run a chain as a ritual for routine changes.",
			"If a subagent returns an unclear or insufficient summary, re-run it with a narrower task instead of guessing from the summary.",
			"Subagents run locally without SSH access; remote deployment and server operations belong in the main session.",
		],

		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const agentScope: AgentScope = asAgentScope(params.agentScope);
			// 结果落盘按会话隔离；旧版宿主缺少该方法时跳过落盘。
			const sessionId = ctx.sessionManager?.getSessionId?.();
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;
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

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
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
				if (params.agent) requested.add(params.agent);
				if (params.tasks) for (const task of params.tasks) requested.add(task.agent);
				if (params.chain) for (const step of params.chain) requested.add(step.agent);
				const denied = [...requested].filter((name) => !allowedSubagents.includes(name));
				if (denied.length > 0) {
					return {
						content: [
							{
								type: "text",
								text: `当前 agent 仅允许派发: ${allowedSubagents.join(", ")}；拒绝: ${denied.join(", ")}。`,
							},
						],
						details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						isError: true,
					};
				}
			}

			// 信任边界：环境配置非法在使用前显式失败，不回显原值。
			let hostTrustsProjectAgents = false;
			try {
				hostTrustsProjectAgents = readTrustProjectAgents(process.env);
			} catch (error) {
				return {
					content: [{ type: "text", text: `配置错误：${(error as Error).message}` }],
					details: makeDetails("single")([]),
					isError: true,
				};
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
				const resolveTaskConfig = (agent: string, thinking?: unknown) => {
					const agentModel = agents.find((item) => item.name === agent)?.model;
					return resolveModelConfig(
						parentModelConfig,
						{
							model: params.model ?? agentModel,
							thinking: asThinkingLevel(thinking) ?? asThinkingLevel(params.thinking),
						},
						agent,
					);
				};
				modelConfigs = hasChain
					? params.chain!.map((step) => resolveTaskConfig(step.agent, step.thinking))
					: hasTasks
						? params.tasks!.map((task) => resolveTaskConfig(task.agent, task.thinking))
						: [resolveTaskConfig(params.agent ?? "")];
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
				};
			}

			// confirmProjectAgents:false 只是模型请求跳过确认；只有宿主显式授权才真正跳过。
			// 未设置或 false 一律按需确认：有 UI 询问，无 UI 拒绝，不静默放行。
			const maySkipProjectConfirm = confirmProjectAgents === false && hostTrustsProjectAgents;
			if ((agentScope === "project" || agentScope === "both") && !maySkipProjectConfirm) {
				const requestedAgentNames = new Set<string>();
				if (params.chain) for (const step of params.chain) requestedAgentNames.add(step.agent);
				if (params.tasks) for (const t of params.tasks) requestedAgentNames.add(t.agent);
				if (params.agent) requestedAgentNames.add(params.agent);

				const projectAgentsRequested = Array.from(requestedAgentNames)
					.map((name) => agents.find((a) => a.name === name))
					.filter((a): a is AgentConfig => a?.source === "project");

				if (projectAgentsRequested.length > 0) {
					if (!ctx.hasUI) return {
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

			if (params.chain && params.chain.length > 0) {
				const chainError = validateChainSteps(params.chain);
				if (chainError) {
					return {
						content: [{ type: "text", text: chainError }],
						details: makeDetails("chain")([]),
						isError: true,
					};
				}
				const results: SingleResult[] = [];
				let previousOutput = "";
				const stepOutputs = new Map<string, string>();
				// 整条链共享一个总时限，避免多步累加把主代理卡住数小时。
				const chainDeadline = Date.now() + chainTimeoutMs;

				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const taskWithContext = renderChainTask(step.task, previousOutput, stepOutputs);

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
						{ recordUsage, timeoutMs: Math.min(resolveTimeout(step.agent), remainingMs), sessionId, exec: execAcceptance, skipAcceptance, worktree: params.worktree },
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
					previousOutput = compactText(getFinalOutput(result.messages), getAgentPreviousLimit(step.agent), "previous step output");
					if (step.id) {
						stepOutputs.set(
							step.id.trim(),
							compactText(getFinalOutput(result.messages), getAgentPreviousLimit(step.agent), "step output"),
						);
					}
				}
				const lastResult = results[results.length - 1];
				const finalOutput = compactText(getFinalOutput(lastResult.messages), getResultOutputLimit(lastResult), "subagent output");
				return {
					content: [{ type: "text", text: withWorktreeNote(withArtifactNote(finalOutput || "(无输出)", lastResult), lastResult) }],
					details: makeDetails("chain")(results),
				};
			}

			if (params.tasks && params.tasks.length > 0) {
				if (params.tasks.length > MAX_PARALLEL_TASKS)
					return {
						content: [
							{
								type: "text",
								text: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
							},
						],
						details: makeDetails("parallel")([]),
					};

				// Track all results for streaming updates
				const allResults: SingleResult[] = new Array(params.tasks.length);

				// Initialize placeholder results
				for (let i = 0; i < params.tasks.length; i++) {
					allResults[i] = {
						agent: params.tasks[i].agent,
						agentSource: "unknown",
						task: params.tasks[i].task,
						exitCode: -1, // -1 = still running
						messages: [],
						stderr: "",
						usage: createUsageStats(),
						maxOutputChars: getAgentOutputLimit(params.tasks[i].agent),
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
					results = await mapWithConcurrencyLimit(params.tasks, MAX_CONCURRENCY, async (t, index, combinedSignal) => {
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
							// 保留各子任务最新输出与用量，取消后也要更新最终状态。
							(partial) => {
								if (partial.details?.results[0]) {
									allResults[index] = partial.details.results[0];
									emitParallelUpdate();
								}
							},
							makeDetails("parallel"),
							modelConfigs[index],
							getAgentOutputLimit(t.agent),
							{ recordUsage, timeoutMs: resolveTimeout(t.agent), sessionId, exec: execAcceptance, skipAcceptance, worktree: params.worktree },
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
					const output = getFinalOutput(r.messages);
					const preview = output.slice(0, 100) + (output.length > 100 ? "..." : "");
					const kind = r.failureKind || r.stopReason || "error";
					return `[${r.agent}] ${succeeded(r) ? "completed" : `failed (${kind})`}: ${preview || "(no output)"}`;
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

			if (params.agent && params.task) {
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
					params.agent,
					params.task,
					params.cwd,
					undefined,
					signal,
					onUpdate,
					makeDetails("single"),
					modelConfigs[0],
					getAgentOutputLimit(params.agent),
					{ recordUsage, timeoutMs: resolveTimeout(params.agent ?? ""), sessionId, exec: execAcceptance, skipAcceptance, worktree: params.worktree },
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
				const finalOutput = compactText(getFinalOutput(result.messages), getResultOutputLimit(result), "subagent output");
				return {
					content: [{ type: "text", text: withWorktreeNote(withArtifactNote(finalOutput || "(no output)", result), result) }],
					details: makeDetails("single")([result]),
				};
			}

			const available = formatAvailableAgents(agents);
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single")([]),
			};
		},

		renderCall(args, theme, _context) {
			const scope: AgentScope = asAgentScope(args.agentScope);
			if (args.chain && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `链式 (${args.chain.length} 步)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i];
					// Clean up {previous} placeholder for display
					const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
					const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", step.agent) +
						theme.fg("dim", ` ${preview}`);
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... 还有 ${args.chain.length - 3} 个`)}`;
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `并行 (${args.tasks.length} 个任务)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... 还有 ${args.tasks.length - 3} 个`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(无输出)", 0, 0);
			}

			const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
				const toShow = limit ? items.slice(-limit) : items;
				const skipped = limit && items.length > limit ? items.length - limit : 0;
				let text = "";
				if (skipped > 0) text += theme.fg("muted", `前 ${skipped} 项已省略\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
						text += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
					}
				}
				return text.trimEnd();
			};

			if (details.mode === "single" && details.results.length === 1) {
				const r = details.results[0];
				const isError = isFailedResult(r);
				const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);

				if (expanded) {
					let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
					if (isError && r.stopReason) text += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
					if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
					text += `\n${theme.fg("muted", "─── 任务 ───")}`;
					text += `\n${theme.fg("dim", r.task)}`;
					text += `\n${theme.fg("muted", "─── 工具调用 ───")}`;
					const toolCalls = displayItems.filter((i) => i.type === "toolCall");
					if (toolCalls.length === 0) {
						text += `\n${theme.fg("dim", "(none)")}`;
					} else {
						const maxShow = Math.min(toolCalls.length, 30);
						for (let i = 0; i < maxShow; i++) {
							const item = toolCalls[i];
							text += `\n${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}`;
						}
						if (toolCalls.length > maxShow) {
							text += `\n${theme.fg("muted", `... 还有 ${toolCalls.length - maxShow} 次调用`)}`;
						}
					}
					if (finalOutput) {
						text += `\n${theme.fg("muted", "─── 输出 ───")}`;
						const lines = finalOutput.trim().split("\n");
						const maxLines = 60;
						const showLines = lines.slice(0, maxLines);
						text += `\n${theme.fg("toolOutput", showLines.join("\n"))}`;
						if (lines.length > maxLines) {
							text += `\n${theme.fg("muted", `... 前 ${lines.length - maxLines} 行已省略`)}`;
						}
					}
					const usageStr = formatUsageStats(r.usage, r.model);
					if (usageStr) text += `\n\n${theme.fg("dim", usageStr)}`;
					text += `\n${theme.fg("muted", "(Ctrl+O 折叠)")}`;
					return new Text(text, 0, 0);
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
				if (isError && r.stopReason) text += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
				if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(无输出)")}`;
				else {
					text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
				}
				const usageStr = formatUsageStats(r.usage, r.model);
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O 展开)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "chain") {
				const successCount = details.results.filter((r) => r.exitCode === 0).length;
				const icon = successCount === details.results.length ? theme.fg("success", "✓") : theme.fg("error", "✗");

				if (expanded) {
					let text = `${icon} ${theme.fg("toolTitle", theme.bold("chain "))}${theme.fg("accent", `${successCount}/${details.results.length} 步`)}`;

					for (const r of details.results) {
						const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						text += `\n${theme.fg("muted", `\n─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${rIcon}`;
						text += `\n${theme.fg("muted", "任务: ")}${theme.fg("dim", r.task)}`;

						const toolCalls = displayItems.filter((i) => i.type === "toolCall");
						if (toolCalls.length > 0) {
							const maxShow = Math.min(toolCalls.length, 15);
							for (let i = 0; i < maxShow; i++) {
								const item = toolCalls[i];
								text += `\n${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}`;
							}
							if (toolCalls.length > maxShow) {
								text += `\n${theme.fg("muted", `... +${toolCalls.length - maxShow} 次`)}`;
							}
						}

						if (finalOutput) {
							const lines = finalOutput.trim().split("\n");
							const maxLines = 30;
							if (lines.length > maxLines) {
								text += `\n${theme.fg("muted", `... ${lines.length - maxLines} 行已省略`)}`;
							}
							const showLines = lines.slice(-maxLines);
							text += `\n${theme.fg("toolOutput", showLines.join("\n"))}`;
						}

						const stepUsage = formatUsageStats(r.usage, r.model);
						if (stepUsage) text += `\n${theme.fg("dim", stepUsage)}`;
					}

					const totalUsage = formatUsageStats(aggregateUsage(details.results));
					if (totalUsage) text += `\n\n${theme.fg("dim", `总计: ${totalUsage}`)}`;
					text += `\n${theme.fg("muted", "(Ctrl+O 折叠)")}`;
					return new Text(text, 0, 0);
				}

				// Collapsed view
				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", `${successCount}/${details.results.length} 步`);
				for (const r of details.results) {
					const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0) text += `\n${theme.fg("muted", "(无输出)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				const usageStr = formatUsageStats(aggregateUsage(details.results));
				if (usageStr) text += `\n\n${theme.fg("dim", `总计: ${usageStr}`)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O 展开)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = details.results.filter((r) => r.exitCode === -1).length;
				const successCount = details.results.filter((r) => r.exitCode === 0 && r.stopReason !== "error" && r.stopReason !== "aborted").length;
				const failCount = details.results.length - running - successCount;
				const isRunning = running > 0;
				const icon = isRunning
					? theme.fg("warning", "⏳")
					: failCount > 0
						? theme.fg("warning", "◐")
						: theme.fg("success", "✓");
				const status = isRunning
					? `${successCount + failCount}/${details.results.length} 完成, ${running} 运行中`
					: `${successCount}/${details.results.length} 个任务`;

				if (expanded && !isRunning) {
					let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;

					for (const r of details.results) {
						const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						text += `\n${theme.fg("muted", `\n─── `) + theme.fg("accent", r.agent)} ${rIcon}`;
						text += `\n${theme.fg("muted", "任务: ")}${theme.fg("dim", r.task)}`;

						const toolCalls = displayItems.filter((i) => i.type === "toolCall");
						if (toolCalls.length > 0) {
							const maxShow = Math.min(toolCalls.length, 15);
							for (let i = 0; i < maxShow; i++) {
								const item = toolCalls[i];
								text += `\n${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}`;
							}
							if (toolCalls.length > maxShow) {
								text += `\n${theme.fg("muted", `... +${toolCalls.length - maxShow} 次`)}`;
							}
						}

						if (finalOutput) {
							const lines = finalOutput.trim().split("\n");
							const maxLines = 30;
							if (lines.length > maxLines) {
								text += `\n${theme.fg("muted", `... ${lines.length - maxLines} 行已省略`)}`;
							}
							const showLines = lines.slice(-maxLines);
							text += `\n${theme.fg("toolOutput", showLines.join("\n"))}`;
						}

						const taskUsage = formatUsageStats(r.usage, r.model);
						if (taskUsage) text += `\n${theme.fg("dim", taskUsage)}`;
					}

					const totalUsage = formatUsageStats(aggregateUsage(details.results));
					if (totalUsage) text += `\n\n${theme.fg("dim", `总计: ${totalUsage}`)}`;
					text += `\n${theme.fg("muted", "(Ctrl+O 折叠)")}`;
					return new Text(text, 0, 0);
				}

				// Collapsed view (or still running)
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon =
						r.exitCode === -1
							? theme.fg("warning", "⏳")
							: r.exitCode === 0
								? theme.fg("success", "✓")
								: theme.fg("error", "✗");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0)
						text += `\n${theme.fg("muted", r.exitCode === -1 ? "(运行中...)" : "(无输出)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				if (!isRunning) {
					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) text += `\n\n${theme.fg("dim", `总计: ${usageStr}`)}`;
				}
				text += `\n${theme.fg("muted", "(Ctrl+O 展开)")}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(无输出)", 0, 0);
		},
	});

	pi.registerCommand("subagent-doctor", {
		description: "检查 subagent 的 agent、并发、嵌套与结果落盘配置",
		handler: async (_args, ctx) => {
			const discovery = discoverAgents(ctx.cwd, "both");
			const toolNames = new Set((pi.getAllTools?.() ?? []).map((tool) => tool.name));
			const issues = lintAgents(discovery.agents, toolNames);
			const budget = resolveBudget();
			const modelScope = resolveModelScope(
				process.env,
				ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
			);
			const auditMaxAgeDays = Math.round(artifactMaxAgeMs() / 86400000);
			const registryModels = ctx.modelRegistry?.getAll?.() ?? [];
			const candidates = registryModels.map((model) => ({ provider: model.provider, id: model.id }));
			if (candidates.length > 0) {
				for (const agent of discovery.agents) {
					const agentModel = agent.model?.trim();
					if (!agentModel || agentModel.toLowerCase() === "inherit") continue;
					const check = checkModel(agentModel, candidates);
					if (!check.ok) issues.push({ agent: agent.name, message: check.message ?? "模型不可用" });
				}
			}
			const report = formatDoctorReport({
				cwd: ctx.cwd,
				agents: discovery.agents,
				projectAgentsDir: discovery.projectAgentsDir,
				maxConcurrency: {
					raw: process.env[MAX_CONCURRENCY_ENV],
					effective: resolveSharedConcurrency(),
					active: sharedLimiter.active,
					queued: sharedLimiter.queued,
				},
				depth: { current: readSubagentDepth(), max: resolveMaxDepth() },
				artifacts: await collectArtifactStats(artifactRoot()),
				issues,
				conflicts: discovery.conflicts,
				environment: [
					{
						key: MAX_CONCURRENCY_ENV,
						raw: process.env[MAX_CONCURRENCY_ENV],
						effective: String(resolveSharedConcurrency()),
					},
					{
						key: MAX_COST_ENV,
						raw: process.env[MAX_COST_ENV],
						effective: budget?.maxCostUsd !== undefined ? `$${budget.maxCostUsd}` : "未限制",
					},
					{
						key: MAX_TOKENS_ENV,
						raw: process.env[MAX_TOKENS_ENV],
						effective: budget?.maxTokens !== undefined ? String(budget.maxTokens) : "未限制",
					},
					{
						key: MODEL_SCOPE_ENV,
						raw: process.env[MODEL_SCOPE_ENV],
						effective: modelScope?.join(", ") ?? "未限制",
					},
					{
						key: ARTIFACT_MAX_AGE_DAYS_ENV,
						raw: process.env[ARTIFACT_MAX_AGE_DAYS_ENV],
						effective: `${auditMaxAgeDays} 天`,
					},
					{
						key: SKIP_ACCEPTANCE_ENV,
						raw: process.env[SKIP_ACCEPTANCE_ENV],
						effective: process.env[SKIP_ACCEPTANCE_ENV] === "true" ? "允许跳过验收" : "不允许",
					},
				],
			});
			ctx.ui.notify(report, "info");
		},
	});
}
