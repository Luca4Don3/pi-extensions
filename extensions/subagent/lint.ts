import type { AgentConfig } from "./agents.js";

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
): AgentLintIssue[] {
	const issues: AgentLintIssue[] = [];
	const names = new Set(agents.map((agent) => agent.name));
	for (const agent of agents) {
		if (agent.allowedSubagents) {
			for (const allowed of agent.allowedSubagents) {
				if (!names.has(allowed)) {
					issues.push({
						agent: agent.name,
						message: `allowed_subagents 引用了不存在的 agent：${allowed}`,
					});
				}
			}
			if (!agent.tools?.includes("subagent")) {
				issues.push({
					agent: agent.name,
					message: "声明了 allowed_subagents，但 tools 不含 subagent，白名单不会生效。",
				});
			}
		}
		if (toolNames && agent.tools) {
			for (const tool of agent.tools) {
				if (!toolNames.has(tool)) {
					issues.push({ agent: agent.name, message: `tools 包含未知工具：${tool}` });
				}
			}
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
