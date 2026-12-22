import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import type { AgentScope } from "./agents.js";
import type { AcceptanceExec, AcceptanceResult } from "./acceptance.js";
import type { SubagentUsageRecord, UsageStats } from "./usage.js";
import type { WorktreeInfo } from "./worktree.js";

export type HandbackStatus = "done" | "partial" | "blocked";

/** 子代理通过 `handback` 工具提交的结构化完成信号。 */
export interface HandbackResult {
	summary: string;
	status: HandbackStatus;
	artifacts?: string[];
	next?: string;
}

export interface SingleResult {
	agent: string;
	agentSource: "builtin" | "user" | "project" | "unknown";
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
	/** handback: true 时子代理提交的完成信号。 */
	handback?: HandbackResult;
	/** agent 声明的验收命令结果；未声明时为空。 */
	acceptance?: AcceptanceResult;
	/** worktree 模式的分支与合并信息。 */
	worktree?: WorktreeInfo;
	step?: number;
	maxOutputChars?: number;
}

export interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
}


export type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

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
 * - turns：超过最大 assistant 轮次
 * - handback：agent 要求 handback 但子代理未提交或参数非法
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
	| "schema"
	| "turns"
	| "handback";

/** Pi 1.8.0+ 的用量上报入口；旧版宿主没有 `pi.appendUsage`，不会提供回调。 */
export type RecordUsage = (record: SubagentUsageRecord) => void;

/** 一次子代理运行的运行时控制项。 */
export interface RunControls {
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
	/** 最大 assistant 轮次；未设置表示不限制。 */
	maxTurns?: number;
	/** 本次任务是否启用 codemode；省略时回落到 agent 配置，默认关闭。 */
	codemode?: boolean;
	/** 注入子代理系统提示的父会话上下文快照。 */
	parentContext?: string;
	/** 注入子代理系统提示的 Agent Team 成员表与通信指南。 */
	teamRoster?: string;
	/** 持久化子会话；后台/续聊使用。未设置时传 --no-session。 */
	session?: { id: string; dir: string };
	/** 当前后台 job ID；写入子进程环境，供嵌套 job 建立父子关系。 */
	jobId?: string;
	/** 子代理调用 contact_supervisor 时的通知回调（仅普通后台 job）。 */
	onSupervisorQuestion?: (question: { questionId: string; question: string }) => void;
	/** 当前调用已持有的仓库写锁键（用于向子进程透传以防止嵌套写死锁）。 */
	heldWriteLockKey?: string;
}

/**
 * 失败结果：非零退出、已知失败停止原因，或空回答。
 * `timeout` 与 `empty` 由 runSingleAgent 在收尾时标注。
 */
export function isFailedResult(result: SingleResult): boolean {
	return (
		result.exitCode !== 0 ||
		result.stopReason === "error" ||
		result.stopReason === "aborted" ||
		result.stopReason === "timeout" ||
		result.stopReason === "empty" ||
		result.stopReason === "acceptance" ||
		result.stopReason === "budget" ||
		result.stopReason === "schema" ||
		result.stopReason === "turns" ||
		result.stopReason === "handback"
	);
}
