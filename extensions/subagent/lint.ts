import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentConfig } from "./agents.js";
import { isProtectedSubagentEnvKey } from "./env.js";
import { resolveAgentSkills } from "./skill-paths.js";

/** 只在后台 job 子进程中注册的工具；父会话的 getAllTools 看不到。 */
const BACKGROUND_ONLY_TOOLS = new Set([
	"contact_supervisor",
	"subagent-message",
	"subagent-inbox",
]);

export interface AgentLintIssue {
	agent: string;
	message: string;
}

/**
 * 静态检查 agent 定义；不阻断运行，供 `/subagent-doctor` 展示。
 * toolNames 缺失时跳过工具名检查。
 */
export function lintAgents(
	agents: readonly AgentConfig[],
	toolNames?: ReadonlySet<string>,
	cwd?: string,
): AgentLintIssue[] {
	const issues: AgentLintIssue[] = [];
	const names = new Set(agents.map((agent) => agent.name));
	for (const agent of agents) {
		if (cwd && Array.isArray(agent.skills)) {
			for (const skill of resolveAgentSkills(agent.skills, cwd).missing) {
				issues.push({ agent: agent.name, message: `找不到技能：${skill}` });
			}
		}
		if (agent.handback) {
			if (agent.extensions === "none") {
				issues.push({ agent: agent.name, message: "handback 需要加载扩展，但 extensions: none 会让 handback 工具不可用。" });
			}
			if (agent.tools !== undefined && agent.tools.length === 0) {
				issues.push({ agent: agent.name, message: "handback 需要工具，但 tools: none 会让 handback 工具不可用。" });
			}
			if (agent.disallowedTools?.includes("handback")) {
				issues.push({ agent: agent.name, message: "handback 被 disallowedTools 禁用。" });
			}
		} else if (agent.tools?.includes("handback")) {
			issues.push({ agent: agent.name, message: "tools 含 handback，但未设置 handback: true，子代理不会注册该工具。" });
		}
		if (agent.unsetEnv) {
			for (const key of agent.unsetEnv) {
				if (isProtectedSubagentEnvKey(key)) {
					issues.push({
						agent: agent.name,
						message: `unsetEnv 包含受保护的宿主策略变量 ${key}；运行时会被忽略。`,
					});
				}
			}
		}
		if (agent.allowedSubagents && agent.allowedSubagents.length > 0) {
			for (const allowed of agent.allowedSubagents) {
				if (!names.has(allowed)) {
					issues.push({
						agent: agent.name,
						message: `allowed_subagents 引用了不存在的 agent：${allowed}`,
					});
				}
			}
			const lacksSubagentTool =
				(agent.tools !== undefined && !agent.tools.includes("subagent")) ||
				agent.disallowedTools?.includes("subagent");
			if (lacksSubagentTool) {
				issues.push({
					agent: agent.name,
					message: "声明了 allowed_subagents，但 tools 不含 subagent，白名单不会生效。",
				});
			} else if (agent.extensions === "none" && agent.tools === undefined) {
				issues.push({
					agent: agent.name,
					message: "声明了 allowed_subagents，但 extensions: none 且未显式列出 subagent 工具，嵌套能力会被关闭。",
				});
			}
		}
		if (agent.tools && agent.disallowedTools?.length) {
			const denied = new Set(agent.disallowedTools);
			for (const tool of agent.tools) {
				if (tool === "codemode" || tool === "handback") continue;
				if (denied.has(tool)) {
					issues.push({ agent: agent.name, message: `tools 与 disallowedTools 同时包含 ${tool}；运行时会被禁用。` });
				}
			}
		}
		if (toolNames && toolNames.size > 0 && agent.tools) {
			for (const tool of agent.tools) {
				const isChildHandback = tool === "handback" && agent.handback === true;
				if (!toolNames.has(tool) && !BACKGROUND_ONLY_TOOLS.has(tool) && !isChildHandback) {
					issues.push({ agent: agent.name, message: `tools 包含未知工具：${tool}` });
				}
			}
		}
		if (agent.outputSchema) {
			const trimmed = agent.outputSchema.trim();
			if (trimmed.startsWith("{")) {
				try {
					const parsed = JSON.parse(trimmed);
					if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
						issues.push({ agent: agent.name, message: "outputSchema 必须是 JSON 对象。" });
					}
				} catch {
					issues.push({ agent: agent.name, message: "outputSchema 不是合法 JSON。" });
				}
			} else if (cwd) {
				const root = path.resolve(cwd);
				const file = path.resolve(root, trimmed);
				const rel = path.relative(root, file);
				if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
					issues.push({ agent: agent.name, message: `outputSchema 路径越界：${trimmed}` });
				} else if (!fs.existsSync(file)) {
					issues.push({ agent: agent.name, message: `找不到 outputSchema 文件：${trimmed}` });
				}
			}
		}
		if (agent.codemode === true && agent.tools && agent.tools.length === 0) {
			issues.push({
				agent: agent.name,
				message: "codemode: true 与 tools: none 冲突；没有工具时不会启用 codemode。",
			});
		}
		// 显式 tools 列表包含 codemode 也是默认启用，和 codemode: true 等价。
		const codemodeDefaultOn =
			agent.codemode === true ||
			(agent.codemode === undefined && agent.tools?.includes("codemode") === true);
		if (codemodeDefaultOn && agent.extensions === "none") {
			issues.push({
				agent: agent.name,
				message: "codemode 与 extensions: none 冲突；运行时会忽略扩展禁用以保留 codemode。",
			});
		}
		if (agent.codemode === true && agent.disallowedTools?.includes("codemode")) {
			issues.push({
				agent: agent.name,
				message: "codemode: true 与 disallowedTools 含 codemode 冲突；运行时会关闭 codemode。",
			});
		}
		if (agent.codemode === false && agent.tools?.includes("codemode")) {
			issues.push({
				agent: agent.name,
				message: "tools 含 codemode 但 codemode: false；运行时会被关闭。",
			});
		}
		if (agent.extensions === "none" && agent.tools?.includes("subagent")) {
			issues.push({
				agent: agent.name,
				message: "extensions: none 与 tools 含 subagent 冲突；运行时会忽略扩展禁用以保留嵌套能力。",
			});
		}
	}
	return issues;
}
