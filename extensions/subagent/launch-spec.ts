/**
 * 子代理公共启动规范：统一普通 JSON 子进程与 live RPC 子进程的
 * handback 校验、技能解析、CLI 参数组装、系统提示构建与临时提示文件生命周期。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./agents.js";
import { readDefaultReads } from "./default-reads.js";
import { buildSubagentOutputPolicy } from "./format.js";
import { readGitStatus } from "./git-status.js";
import { HANDBACK_TOOL, buildHandbackPolicy } from "./handback.js";
import type { ResolvedModelConfig } from "./model-config.js";
import { resolveAgentSkills } from "./skill-paths.js";

/** 校验 agent.handback 是否与 extensions / tools / disallowedTools 冲突。 */
export function validateHandbackConfig(agent: AgentConfig): string | undefined {
	if (!agent.handback) return undefined;
	const denied = new Set((agent.disallowedTools ?? []).map((tool) => tool.trim()));
	if (agent.extensions === "none") {
		return "handback 需要加载扩展，但 agent 配置了 extensions: none。";
	}
	if (agent.tools !== undefined && agent.tools.length === 0) {
		return "handback 需要工具，但 agent 配置了 tools: none。";
	}
	if (denied.has(HANDBACK_TOOL)) {
		return "handback 被 disallowedTools 禁用。";
	}
	return undefined;
}

/** 计算本次运行是否启用 codemode（绝不从父会话继承）。 */
export function isCodemodeEnabled(agent: AgentConfig, requestedCodemode?: boolean): boolean {
	const codemode = requestedCodemode ?? agent.codemode;
	const denied = new Set((agent.disallowedTools ?? []).map((tool) => tool.trim()).filter(Boolean));
	return (
		!denied.has("codemode") &&
		(codemode === true || (codemode === undefined && Boolean(agent.tools?.includes("codemode"))))
	);
}

/** 构造 `--tools` / `--no-tools` / `--exclude-tools` 参数。 */
export function buildToolArgs(
	agent: AgentConfig,
	options: {
		requestedCodemode?: boolean;
		extraIncludeTools?: readonly string[];
		extraExcludeTools?: readonly string[];
	} = {},
): string[] {
	const args: string[] = [];
	const codemode = options.requestedCodemode ?? agent.codemode;
	const denied = new Set((agent.disallowedTools ?? []).map((tool) => tool.trim()).filter(Boolean));
	const codemodeEnabled = isCodemodeEnabled(agent, options.requestedCodemode);
	const exclude = new Set<string>(options.extraExcludeTools ?? []);

	if (agent.tools && agent.tools.length > 0) {
		let tools = agent.tools.filter((tool) => !denied.has(tool));
		if (codemodeEnabled && !tools.includes("codemode")) tools = [...tools, "codemode"];
		else if (codemode === false) tools = tools.filter((tool) => tool !== "codemode");
		for (const extra of options.extraIncludeTools ?? []) {
			if (!denied.has(extra) && !tools.includes(extra)) tools = [...tools, extra];
		}
		if (
			agent.handback &&
			agent.extensions !== "none" &&
			!denied.has(HANDBACK_TOOL) &&
			!tools.includes(HANDBACK_TOOL)
		) {
			tools = [...tools, HANDBACK_TOOL];
		}
		if (tools.length > 0) args.push("--tools", tools.join(","));
		else args.push("--no-tools");
	} else if (agent.tools) {
		// 空数组表示 tools: none；显式 none 优先于 codemode。
		args.push("--no-tools");
	} else {
		for (const tool of denied) exclude.add(tool);
		const addTools: string[] = [];
		if (codemodeEnabled) addTools.push("codemode");
		if (agent.handback && agent.extensions !== "none" && !denied.has(HANDBACK_TOOL)) {
			addTools.push(HANDBACK_TOOL);
		}
		if (addTools.length > 0) args.push("--tools", addTools.map((tool) => `+${tool}`).join(","));
	}
	if (!codemodeEnabled) exclude.add("codemode");
	// 未启用时强制移除，覆盖 settings 的 +codemode；MCP 自动激活不受 CLI exclude 控制。
	if (exclude.size > 0 && !(agent.tools && agent.tools.length === 0)) {
		args.push("--exclude-tools", [...exclude].join(","));
	}
	return args;
}

/** 构造公共的 Pi CLI 启动参数（不含 `--mode json -p` 与 `--append-system-prompt`）。 */
export function buildSharedCliArgs(options: {
	agent: AgentConfig;
	skillCwd: string;
	modelConfig: ResolvedModelConfig;
	requestedCodemode?: boolean;
	session?: { id: string; dir: string };
	extraIncludeTools?: readonly string[];
	extraExcludeTools?: readonly string[];
}): { args: string[]; missingSkills: string[] } {
	const { agent, skillCwd, modelConfig, session } = options;
	const resolvedSkills = resolveAgentSkills(agent.skills, skillCwd);
	if (resolvedSkills.missing.length > 0) {
		return { args: [], missingSkills: resolvedSkills.missing };
	}

	const args: string[] = [];
	if (session) {
		args.push("--session-id", session.id, "--session-dir", session.dir);
	} else {
		args.push("--no-session");
	}
	if (agent.skills !== "inherit") {
		args.push("--no-skills");
		for (const skill of resolvedSkills.paths) {
			args.push("--skill", skill);
		}
	}
	args.push("--no-prompt-templates");
	if (agent.inheritContextFiles === false) args.push("--no-context-files");
	const codemodeEnabled = isCodemodeEnabled(agent, options.requestedCodemode);
	if (agent.extensions === "none" && !agent.tools?.includes("subagent") && !codemodeEnabled) {
		args.push("--no-extensions");
	}
	args.push("--model", modelConfig.model, "--thinking", modelConfig.thinkingLevel);
	args.push(
		...buildToolArgs(agent, {
			requestedCodemode: options.requestedCodemode,
			extraIncludeTools: options.extraIncludeTools,
			extraExcludeTools: options.extraExcludeTools,
		}),
	);
	return { args, missingSkills: [] };
}

/** 拼装注入子代理的完整系统提示。 */
export async function buildBoundedSystemPrompt(options: {
	agent: AgentConfig;
	cwd: string;
	maxOutputChars: number;
	parentContext?: string;
	teamRoster?: string;
}): Promise<string> {
	const { agent, cwd, maxOutputChars, parentContext, teamRoster } = options;
	const preloaded = agent.defaultReads?.length ? await readDefaultReads(cwd, agent.defaultReads) : undefined;
	const gitStatus = agent.gitStatus ? await readGitStatus(cwd) : undefined;
	return [
		agent.systemPrompt.trim(),
		preloaded?.text,
		gitStatus ? `## Git status\n\n\`\`\`\n${gitStatus}\n\`\`\`` : undefined,
		parentContext,
		teamRoster,
		buildSubagentOutputPolicy(maxOutputChars),
		agent.handback ? buildHandbackPolicy() : undefined,
	]
		.filter(Boolean)
		.join("\n\n");
}

/** 异步安全写入临时系统提示文件。 */
export async function writeTempPromptFile(
	agentName: string,
	prompt: string,
	prefix = "pi-subagent-",
): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

/** 清理临时系统提示文件与目录（忽略失败）。 */
export function cleanupTempPromptFile(filePath: string | null, dir: string | null): void {
	if (filePath) {
		try {
			fs.unlinkSync(filePath);
		} catch {
			// ignore
		}
	}
	if (dir) {
		try {
			fs.rmdirSync(dir);
		} catch {
			// ignore
		}
	}
}
