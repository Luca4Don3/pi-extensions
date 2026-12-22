/**
 * Agent discovery and configuration
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { MAX_FORK_TURNS } from "./parent-context.js";

export type AgentScope = "user" | "project" | "both";

export const DISABLE_BUILTINS_ENV = "PI_SUBAGENT_DISABLE_BUILTINS";

/** 宿主可通过环境变量整体禁用内置角色。 */
export function builtinsDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[DISABLE_BUILTINS_ENV]?.trim().toLowerCase() === "true";
}

export interface InputClassifierConfig {
	/** provider/id；用分类器判断任务是否应被拒绝。 */
	model: string;
	question: string;
	/** true 表示拒绝；默认给出保守判据。 */
	trueCriteria?: string;
	falseCriteria?: string;
	threshold?: number;
}

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	maxOutputChars?: number;
	maxPreviousChars?: number;
	/** 子代理可继续派发的 agent 白名单；未设置时不限制。 */
	allowedSubagents?: string[];
	/** 完成后要执行的验收命令；只来自 agent 定义，模型无法传入。 */
	verify?: string;
	/** 验收命令超时；未设置时使用默认值。 */
	verifyTimeoutMs?: number;
	/** 启动子进程前从环境中移除的变量名。 */
	unsetEnv?: string[];
	/** 该 agent 的默认运行超时；调用参数可覆盖。 */
	timeoutMs?: number;
	/** 能力标签；用于按 agentTags 选择。 */
	tags?: string[];
	/** 启动时预读的文件（相对 cwd），内容注入系统提示。 */
	defaultReads?: string[];
	/** 输出格式要求：json 时父进程会校验最终文本。 */
	output?: "json";
	/** 输出 JSON Schema（内联 JSON 或 cwd 相对路径）；存在时隐含 output: json。 */
	outputSchema?: string;
	/** 同一 agent 的最大并发数；未设置表示仅受共享池限制。 */
	maxConcurrency?: number;
	/** 最大 assistant 轮次；超过后终止，未设置表示不限制。 */
	maxTurns?: number;
	/** 是否视为写任务；未声明时根据 tools 推断。 */
	writes?: boolean;
	/** 是否在临时 git worktree 中运行。 */
	worktree?: boolean;
	/** 是否默认启用 codemode；未声明时关闭，且不继承父进程。 */
	codemode?: boolean;
	/** 工具黑名单；在 tools allow-list 之后移除，省略表示不限制。 */
	disallowedTools?: string[];
	/** 是否把当前 git status 快照注入系统提示。 */
	gitStatus?: boolean;
	/** 是否要求子代理在结束前调用 handback 提交结构化结果。 */
	handback?: boolean;
	/** 任务输入最大字符数；超过后拒绝启动。 */
	maxTaskChars?: number;
	/** 任务输入黑名单（大小写不敏感的纯文本子串）。 */
	denyTaskPatterns?: string[];
	/** 启动前是否需要用户人工确认（HITL）。 */
	requiresApproval?: boolean;
	/** 启动前的 decision model 分类器 tripwire。 */
	inputClassifier?: InputClassifierConfig;
	/** 带多少轮父会话上下文（最近 N 个用户消息）或 all；未声明表示不带。 */
	forkTurns?: number | "all";
	/** 是否继承项目/全局 AGENTS.md；false 时传 --no-context-files。 */
	inheritContextFiles?: boolean;
	/** 技能：inherit 继承宿主发现，路径数组预加载指定技能；未设置表示不加载。 */
	skills?: "inherit" | string[];
	/** 扩展加载：none 时传 --no-extensions；未设置表示继承。 */
	extensions?: "none";
	systemPrompt: string;
	source: "builtin" | "user" | "project";
	filePath: string;
}

export interface AgentConflict {
	name: string;
	overriddenSource: "user" | "project";
	winnerSource: "user" | "project";
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
	/** 同名 agent 被另一 scope 覆盖的记录（仅 agentScope: "both"）。 */
	conflicts: AgentConflict[];
	/** 内置角色名，用于 doctor 标注覆盖关系。 */
	builtinNames: string[];
}

function readInputClassifier(value: unknown): InputClassifierConfig | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	const model = typeof raw.model === "string" ? raw.model.trim() : "";
	const question = typeof raw.question === "string" ? raw.question.trim() : "";
	const slash = model.indexOf("/");
	if (!model || !question || slash <= 0 || slash === model.length - 1) return undefined;
	const thresholdRaw =
		typeof raw.threshold === "number"
			? raw.threshold
			: typeof raw.threshold === "string" && raw.threshold.trim() !== ""
				? Number(raw.threshold)
				: Number.NaN;
	const threshold =
		Number.isFinite(thresholdRaw) && thresholdRaw >= 0 && thresholdRaw <= 1 ? thresholdRaw : 0.5;
	const trueRaw = raw.trueCriteria ?? raw.true_criteria;
	const falseRaw = raw.falseCriteria ?? raw.false_criteria;
	const trueCriteria = typeof trueRaw === "string" && trueRaw.trim() ? trueRaw.trim() : undefined;
	const falseCriteria = typeof falseRaw === "string" && falseRaw.trim() ? falseRaw.trim() : undefined;
	return {
		model,
		question,
		trueCriteria,
		falseCriteria,
		threshold,
	};
}

function readForkTurns(value: unknown): number | "all" | undefined {
	if (typeof value === "boolean" || value === null || value === undefined || Array.isArray(value)) return undefined;
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed) return undefined;
		if (trimmed.toLowerCase() === "all") return "all";
		const parsed = Number(trimmed);
		return Number.isInteger(parsed) && parsed >= 0 && parsed <= MAX_FORK_TURNS ? parsed : undefined;
	}
	if (typeof value !== "number") return undefined;
	return Number.isInteger(value) && value >= 0 && value <= MAX_FORK_TURNS ? value : undefined;
}

function readBoolean(value: unknown): boolean | undefined {
	if (value === true || value === false) return value;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (normalized === "true") return true;
		if (normalized === "false") return false;
	}
	return undefined;
}

function readStringList(value: unknown): string[] | undefined {
	const items = Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: typeof value === "string"
			? value.split(",")
			: undefined;
	if (!items) return undefined;
	const list = items.map((item) => item.trim()).filter(Boolean);
	return list.length > 0 ? list : undefined;
}

function loadAgentsFromDir(dir: string, source: AgentConfig["source"]): AgentConfig[] {
	const agents: AgentConfig[] = [];

	if (!fs.existsSync(dir)) {
		return agents;
	}

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	} catch {
		return agents;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}

		let parsedFrontmatter: ReturnType<typeof parseFrontmatter<Record<string, string>>>;
		try {
			parsedFrontmatter = parseFrontmatter<Record<string, string>>(content);
		} catch {
			continue;
		}
		const { frontmatter, body } = parsedFrontmatter;
		const raw = frontmatter as unknown as Record<string, unknown>;

		const name = typeof raw.name === "string" ? raw.name.trim() : "";
		const description = typeof raw.description === "string" ? raw.description.trim() : "";
		if (!name || !description) {
			continue;
		}
		const model = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : undefined;

		// tools 三种语义：未声明/inherit = 继承宿主全部；none/[] = 不加载工具；
		// 其余为逗号分隔或 YAML 数组白名单。
		const toolsRaw = raw.tools;
		let tools: string[] | undefined;
		if (typeof toolsRaw === "string") {
			const value = toolsRaw.trim();
			if (value.toLowerCase() === "none") {
				tools = [];
			} else if (value.toLowerCase() !== "inherit") {
				const parsed = value
					.split(",")
					.map((t: string) => t.trim())
					.filter(Boolean);
				tools = parsed.length > 0 ? parsed : undefined;
			}
		} else if (Array.isArray(toolsRaw)) {
			const parsed = readStringList(toolsRaw);
			if (!parsed || (parsed.length === 1 && parsed[0].toLowerCase() === "none")) {
				tools = [];
			} else if (parsed.length === 1 && parsed[0].toLowerCase() === "inherit") {
				tools = undefined;
			} else {
				tools = parsed;
			}
		}

		const maxOutputChars = Number(frontmatter.maxOutputChars);
		const maxPreviousChars = Number(frontmatter.maxPreviousChars);
		// 兼容两种常见键名：allowed_subagents 与 subagent_agents。
		// 显式 none / [] 表示禁止派发任何子代理，不能退化成未声明（不限制）。
		const allowedRaw = raw.allowed_subagents ?? raw.subagent_agents;
		let allowedSubagents: string[] | undefined;
		if (typeof allowedRaw === "string" && allowedRaw.trim().toLowerCase() === "none") {
			allowedSubagents = [];
		} else if (Array.isArray(allowedRaw)) {
			const parsed = readStringList(allowedRaw);
			if (!parsed || (parsed.length === 1 && parsed[0].toLowerCase() === "none")) {
				allowedSubagents = [];
			} else {
				allowedSubagents = parsed;
			}
		} else {
			allowedSubagents = readStringList(allowedRaw);
		}
		const verifyRaw = raw.verify;
		const verify = typeof verifyRaw === "string" && verifyRaw.trim() ? verifyRaw.trim() : undefined;
		const verifyTimeoutMs = Number(frontmatter.verifyTimeoutMs);
		const unsetEnv = readStringList(raw.unsetEnv) ?? [];
		const inheritContextFiles = readBoolean(raw.inheritContextFiles) === false ? false : undefined;
		const skillsRaw = raw.skills;
		let skills: "inherit" | string[] | undefined;
		if (typeof skillsRaw === "string" && skillsRaw.trim().toLowerCase() === "inherit") {
			skills = "inherit";
		} else if (typeof skillsRaw === "string" && skillsRaw.trim().toLowerCase() === "none") {
			// 显式不加载：与未声明行为一致，但让 doctor 能区分“没写”和“写了 none”。
			skills = [];
		} else if (Array.isArray(skillsRaw) && skillsRaw.length === 0) {
			skills = [];
		} else {
			skills = readStringList(skillsRaw);
		}
		const extensionsRaw = frontmatter.extensions;
		const extensions =
			typeof extensionsRaw === "string" && extensionsRaw.trim().toLowerCase() === "none" ? "none" : undefined;
		const timeoutMsRaw = Number(frontmatter.timeoutMs);
		const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw >= 1000 ? timeoutMsRaw : undefined;
		const outputRaw = frontmatter.output;
		const outputSchemaRaw = raw.outputSchema;
		const outputSchema =
			typeof outputSchemaRaw === "string"
				? outputSchemaRaw.trim() || undefined
				: outputSchemaRaw && typeof outputSchemaRaw === "object"
					? JSON.stringify(outputSchemaRaw)
					: undefined;
		const output =
			outputSchema || (typeof outputRaw === "string" && outputRaw.trim().toLowerCase() === "json")
				? "json"
				: undefined;
		const maxConcurrencyRaw = Number(frontmatter.maxConcurrency);
		const maxConcurrency =
			Number.isInteger(maxConcurrencyRaw) && maxConcurrencyRaw > 0 ? maxConcurrencyRaw : undefined;
		const maxTurnsRaw = Number(frontmatter.maxTurns);
		const maxTurns = Number.isInteger(maxTurnsRaw) && maxTurnsRaw > 0 ? maxTurnsRaw : undefined;
		const tagsRaw = readStringList(raw.tags);
		const tags = tagsRaw
			? [...new Set(tagsRaw.map((tag) => tag.toLowerCase()))]
			: undefined;
		const defaultReads = readStringList(raw.defaultReads);
		const writesRaw = frontmatter.writes;
		const writesValue = writesRaw === undefined ? undefined : String(writesRaw).trim().toLowerCase();
		const writes = writesValue === "true" ? true : writesValue === "false" ? false : undefined;
		const worktreeRaw = frontmatter.worktree;
		const worktreeValue = worktreeRaw === undefined ? undefined : String(worktreeRaw).trim().toLowerCase();
		const worktree = worktreeValue === "true" ? true : worktreeValue === "false" ? false : undefined;
		const codemode = readBoolean(raw.codemode);
		const forkTurns = readForkTurns(raw.forkTurns);
		const disallowedTools = readStringList(raw.disallowedTools ?? raw.disallowed_tools);
		const gitStatus = readBoolean(raw.gitStatus ?? raw.git_status);
		const handback = readBoolean(raw.handback);
		const maxTaskCharsRaw = Number(raw.maxTaskChars ?? raw.max_task_chars);
		const maxTaskChars =
			Number.isInteger(maxTaskCharsRaw) && maxTaskCharsRaw > 0 ? maxTaskCharsRaw : undefined;
		const denyTaskPatterns = readStringList(raw.denyTaskPatterns ?? raw.deny_task_patterns);
		const requiresApproval = readBoolean(raw.requiresApproval ?? raw.requires_approval);
		const inputClassifier = readInputClassifier(raw.inputClassifier ?? raw.input_classifier);

		agents.push({
			name,
			description,
			// 保留空数组：它表示 none，而不是未声明。
			tools,
			model,
			maxOutputChars: Number.isFinite(maxOutputChars) && maxOutputChars > 0 ? maxOutputChars : undefined,
			maxPreviousChars: Number.isFinite(maxPreviousChars) && maxPreviousChars > 0 ? maxPreviousChars : undefined,
			allowedSubagents,
			verify,
			verifyTimeoutMs:
				Number.isFinite(verifyTimeoutMs) && verifyTimeoutMs >= 1000 ? verifyTimeoutMs : undefined,
			unsetEnv: unsetEnv.length > 0 ? unsetEnv : undefined,
			timeoutMs,
			tags,
			defaultReads,
			output,
			outputSchema,
			maxConcurrency,
			maxTurns,
			writes,
			worktree,
			codemode,
			forkTurns,
			disallowedTools,
			gitStatus,
			handback,
			maxTaskChars,
			denyTaskPatterns,
			requiresApproval,
			inputClassifier,
			inheritContextFiles,
			skills,
			extensions,
			systemPrompt: body,
			source,
			filePath,
		});
	}

	return agents;
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function findNearestProjectAgentsDir(cwd: string): string | null {
	let currentDir = path.resolve(cwd);
	while (true) {
		const candidate = path.join(currentDir, ".pi", "agents");
		if (isDirectory(candidate)) return candidate;
		// 止步于当前仓库根，避免跨出仓库误加载共享父目录（如 /tmp/.pi/agents）。
		if (fs.existsSync(path.join(currentDir, ".git"))) return null;

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

export function discoverAgents(cwd: string, scope: AgentScope): AgentDiscoveryResult {
	const builtinDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "agents");
	const userDir = path.join(getAgentDir(), "agents");
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);

	// 内置角色默认以最低优先级参与；用户/项目同名定义覆盖，宿主可整体禁用。
	const builtinAgents = builtinsDisabled() ? [] : loadAgentsFromDir(builtinDir, "builtin");
	const userAgents = scope === "project" ? [] : loadAgentsFromDir(userDir, "user");
	const projectAgents = scope === "user" || !projectAgentsDir ? [] : loadAgentsFromDir(projectAgentsDir, "project");

	const agentMap = new Map<string, AgentConfig>();
	const conflicts: AgentConflict[] = [];

	for (const agent of builtinAgents) agentMap.set(agent.name, agent);
	for (const agent of userAgents) agentMap.set(agent.name, agent);
	for (const agent of projectAgents) {
		if (agentMap.get(agent.name)?.source === "user") {
			conflicts.push({ name: agent.name, overriddenSource: "user", winnerSource: "project" });
		}
		agentMap.set(agent.name, agent);
	}

	return {
		agents: Array.from(agentMap.values()),
		projectAgentsDir,
		conflicts,
		builtinNames: builtinAgents.map((agent) => agent.name),
	};
}

export function formatAgentList(agents: AgentConfig[], maxItems: number): { text: string; remaining: number } {
	if (agents.length === 0) return { text: "none", remaining: 0 };
	const listed = agents.slice(0, maxItems);
	const remaining = agents.length - listed.length;
	return {
		text: listed.map((a) => `${a.name} (${a.source}): ${a.description}`).join("; "),
		remaining,
	};
}

export function findUniqueAgentByTags(
	agents: readonly AgentConfig[],
	tags: readonly string[],
): { agent?: AgentConfig; error?: string } {
	const normalized = [...new Set(tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean))];
	if (normalized.length === 0) return { error: "agentTags 不能为空。" };
	const matches = agents.filter((agent) => {
		const own = new Set((agent.tags ?? []).map((tag) => tag.toLowerCase()));
		return normalized.every((tag) => own.has(tag));
	});
	if (matches.length === 1) return { agent: matches[0] };
	if (matches.length === 0) {
		const available = [...new Set(agents.flatMap((agent) => agent.tags ?? []))].sort();
		return {
			error: `没有匹配标签 ${normalized.join(", ")} 的 agent。可用标签：${available.join(", ") || "none"}`,
		};
	}
	return {
		error: `标签 ${normalized.join(", ")} 匹配多个 agent：${matches.map((agent) => agent.name).join(", ")}；请改用 agent 名称。`,
	};
}
