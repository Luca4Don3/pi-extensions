import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import type { AgentScope } from "./agents.js";
import { THINKING_LEVELS } from "./model-config.js";
import { DEFAULT_CHAIN_TIMEOUT_MS, DEFAULT_MAX_OUTPUT_CHARS, DEFAULT_MAX_PREVIOUS_CHARS, DEFAULT_TIMEOUT_MS, MAX_CHAIN_TIMEOUT_MS, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS } from "./constants.js";
import { MAX_FORK_TURNS } from "./parent-context.js";
import { formatDuration } from "./format.js";

const TaskThinkingSchema = StringEnum(THINKING_LEVELS, {
	description: "按本任务难度选择思考等级，不得高于主会话；优先于调用级 thinking。省略时侦查默认为 low，其他角色为 medium，并按主会话上限封顶。",
});

const AgentTagsSchema = Type.Array(Type.String({ minLength: 1 }), {
	minItems: 1,
	description: "按能力标签选择 agent（所有标签都需匹配，且只能匹配一个 agent）；与 agent 互斥。",
});

const CodemodeSchema = Type.Optional(
	Type.Boolean({
		description:
			"本次任务是否启用 codemode。省略时使用 agent 的 codemode 配置；两者都未声明则关闭。父会话的 codemode 状态不会自动继承。",
	}),
);

const ForkTurnsSchema = Type.Optional(
	Type.Integer({
		minimum: 0,
		maximum: MAX_FORK_TURNS,
		description:
			`带多少轮父会话上下文（最近 N 个用户消息，0 表示不带）；省略时使用 agent 的 forkTurns。只包含 user/assistant 文本与压缩摘要，不包含工具结果。`,
	}),
);

const TaskItem = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke" })),
	agentTags: Type.Optional(AgentTagsSchema),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	thinking: Type.Optional(TaskThinkingSchema),
	codemode: CodemodeSchema,
	forkTurns: ForkTurnsSchema,
});

const ChainItem = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke" })),
	agentTags: Type.Optional(AgentTagsSchema),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	id: Type.Optional(
		Type.String({
			description:
				"Optional unique id for this step's output; later steps can reference it as {steps.id}. Allowed: letters, digits, _, ., -.",
		}),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	thinking: Type.Optional(TaskThinkingSchema),
	codemode: CodemodeSchema,
	forkTurns: ForkTurnsSchema,
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Builtin agents always load; "user" and "project" add those directories. Default: "user".',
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

export function asAgentScope(value: unknown): AgentScope {
	return AGENT_SCOPES.includes(value as AgentScope) ? (value as AgentScope) : "user";
}

export function asThinkingLevel(value: unknown): ThinkingLevel | undefined {
	return THINKING_LEVELS.includes(value as ThinkingLevel) ? (value as ThinkingLevel) : undefined;
}

/**
 * 宿主授权用的环境变量名：只有宿主显式把它设为 true 时，
 * 才允许跳过项目级 agent 的确认。
 *
 * 该授权刻意不由工具参数提供：confirmProjectAgents 是模型可控输入，
 * 模型传 false 只表示“本次调用请求跳过确认”，本身不是可信授权。
 */
export const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	agentTags: Type.Optional(AgentTagsSchema),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	codemode: CodemodeSchema,
	forkTurns: ForkTurnsSchema,
	background: Type.Optional(
		Type.Boolean({
			description: "在后台启动子代理并立即返回 jobId；支持 single，或配合 team 参数以 parallel 方式启动整个团队。完成后会发送通知。",
		}),
	),
	team: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				"可选团队名称（1–64 位字母/数字/._-，需配合 background:true）；自动向子代理注入同团队成员表，支持同级按角色/jobId 点对点通信与 to:\"team\" 广播，并支持配合 tasks 批量拉起后台团队。",
		}),
	),
	live: Type.Optional(
		Type.Boolean({
			description:
				"使用 RPC 长连接后台子代理（需同时设置 background:true，仅支持 single）；支持按轮写锁/verify/JSON/handback、运行中 send steer 以及 close/退出时收尾 worktree，不支持 taskId 续聊与 contact_supervisor。",
		}),
	),
	taskId: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				"恢复一个后台 job 的子会话（来自 background 返回的 jobId）；只支持 single，需同时提供 task。",
		}),
	),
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
	maxTurns: Type.Optional(
		Type.Number({
			minimum: 1,
			maximum: 10000,
			description: "最大 assistant 轮次；超过后终止子代理。省略时使用 agent 配置，未配置则不限制。",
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

export type SubagentParamsType = Static<typeof SubagentParams>;

export const BackgroundJobsParams = Type.Object({
	action: StringEnum([
		"list",
		"tree",
		"graph",
		"team",
		"status",
		"wait",
		"cancel",
		"interrupt",
		"send",
		"message",
		"inbox",
		"wait_agent",
		"close",
		"reply",
	] as const, {
		description:
			"list/tree/graph/team: 查看任务或团队成员；status: 查看详情；wait: 等待完成；cancel/interrupt: 取消；send: 续聊或 live steer；message/inbox/wait_agent: 邮箱收发与等待（message 传 team 可广播）；reply: 回复子代理提问；close: 关闭 live 会话并收尾 worktree。",
	}),
	team: Type.Optional(
		Type.String({
			minLength: 1,
			description: "按团队名称过滤（list/tree/graph/team），或在 message 时向该团队全部运行中成员广播。",
		}),
	),
	jobId: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				"后台任务 ID（status/wait/cancel/interrupt/send/message/inbox/wait_agent/close/reply 必填）",
		}),
	),
	task: Type.Optional(Type.String({ minLength: 1, description: "send 时要排队或 steer 的任务" })),
	text: Type.Optional(Type.String({ minLength: 1, description: "message 或 reply 时要发送的文本" })),
	fromJobId: Type.Optional(Type.String({ minLength: 1, description: "message/wait_agent 的来源 job ID（可选）" })),
	replyTo: Type.Optional(
		Type.String({
			minLength: 1,
			description: "reply 时要回复的问题 ID（来自子代理提问通知的 questionId）",
		}),
	),
	afterTs: Type.Optional(Type.Number({ description: "inbox/wait_agent 只匹配此时间戳之后的消息" })),
	timeoutMs: Type.Optional(
		Type.Number({
			minimum: 100,
			maximum: 600_000,
			description: "wait/wait_agent 的超时毫秒数，默认 300000；超时不会取消任务。",
		}),
	),
});

export type BackgroundJobsParamsType = Static<typeof BackgroundJobsParams>;

export const SubagentMessageParams = Type.Object({
	text: Type.String({ minLength: 1, description: "要发送给父代理/团队的消息" }),
	to: Type.Optional(
		Type.String({
			minLength: 1,
			description: "可选目标：同级成员的 jobId 或 agent 名，\"team\" 表示向同团队全部运行中成员广播；不填表示发给父代理。",
		}),
	),
});

export const SubagentInboxParams = Type.Object({
	afterTs: Type.Optional(Type.Number({ description: "只返回此时间戳之后的消息" })),
});

export const ContactSupervisorParams = Type.Object({
	question: Type.String({
		minLength: 1,
		description: "要问父代理的问题；请写清阻塞点、已尝试的方案和需要的决定。",
	}),
	context: Type.Optional(
		Type.String({
			description: "可选的补充上下文（错误、选项、相关文件路径），父代理回复时会看到。",
		}),
	),
	timeoutMs: Type.Optional(
		Type.Number({
			minimum: 100,
			maximum: 600_000,
			description: "等待父代理回复的超时毫秒数，默认 600000（10 分钟）。",
		}),
	),
});

export type ContactSupervisorParamsType = Static<typeof ContactSupervisorParams>;
