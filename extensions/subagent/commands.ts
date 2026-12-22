import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { discoverAgents } from "./agents.js";
import { ARTIFACT_MAX_AGE_DAYS_ENV, artifactMaxAgeMs, artifactRoot } from "./artifact.js";
import { MAX_COST_ENV, MAX_TOKENS_ENV, resolveBudget } from "./budget.js";
import { collectArtifactStats, collectWorktreeStats, formatDoctorReport } from "./doctor.js";
import {
	SKIP_ACCEPTANCE_ENV,
	TRUST_PROJECT_AGENTS_ENV,
	readSubagentDepth,
	readTrustProjectAgents,
	resolveMaxDepth,
} from "./env.js";
import { MAX_CONCURRENCY_ENV, resolveSharedConcurrency, sharedLimiter } from "./limiter.js";
import { collectAuditRecords, formatAuditSummary, summarizeAudit } from "./audit-report.js";
import { listBackgroundJobs } from "./background.js";
import { formatJobTree } from "./background-tool.js";
import { lintAgents } from "./lint.js";
import { MAGPIE_ROUTING_ENV, magpieRoutingEnabled, readMagpieSubagentSettings } from "./magpie-config.js";
import { fetchRemoteMagpieModels, readMagpieRemoteConfig } from "./magpie-remote.js";
import { checkModel } from "./model-check.js";
import { MODEL_SCOPE_ENV, isModelAllowed, resolveModelScope } from "./model-scope.js";
import { describePiCli } from "./pi-cli.js";
import { detectUpstreamPiSubagents } from "./upstream.js";

export function registerDoctorCommand(pi: ExtensionAPI): void {
	pi.registerCommand("subagent-doctor", {
		description: "检查 subagent 的 agent、并发、嵌套与结果落盘配置",
		handler: async (_args, ctx) => {
			const discovery = discoverAgents(ctx.cwd, "both");
			const toolNames = new Set((pi.getAllTools?.() ?? []).map((tool) => tool.name));
			const issues = lintAgents(discovery.agents, toolNames, ctx.cwd);
			const budget = resolveBudget();
			const modelScope = resolveModelScope(
				process.env,
				ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
			);
			const auditMaxAgeDays = Math.round(artifactMaxAgeMs() / 86400000);
			const tagMap = new Map<string, string[]>();
			for (const agent of discovery.agents) {
				for (const tag of agent.tags ?? []) {
					const list = tagMap.get(tag) ?? [];
					list.push(agent.name);
					tagMap.set(tag, list);
				}
			}
			const tagSummary = [...tagMap.entries()]
				.map(([tag, names]) => ({ tag, agents: names.sort() }))
				.sort((a, b) => b.agents.length - a.agents.length || a.tag.localeCompare(b.tag));
			const untaggedAgents = discovery.agents.filter((agent) => !agent.tags?.length).map((agent) => agent.name);
			const magpieEnabled = magpieRoutingEnabled();
			const upstream = detectUpstreamPiSubagents(undefined, ctx.cwd);
			const magpieSettings = magpieEnabled ? readMagpieSubagentSettings() : undefined;
			const registryModels = ctx.modelRegistry?.getAll?.() ?? [];
			const candidates = registryModels.map((model) => ({ provider: model.provider, id: model.id }));
			if (candidates.length > 0 && magpieEnabled) {
				const known = new Set(candidates.map((entry) => `${entry.provider}/${entry.id}`.toLowerCase()));
				const needsRemote = discovery.agents.some((agent) => {
					const m = agent.model?.trim();
					return Boolean(m && m.toLowerCase().startsWith("magpie/") && !known.has(m.toLowerCase()));
				});
				if (needsRemote) {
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
			for (const agent of discovery.agents) {
				const agentModel = agent.model?.trim();
				if (!agentModel || agentModel.toLowerCase() === "inherit") continue;
				if (candidates.length > 0) {
					const check = checkModel(agentModel, candidates);
					if (!check.ok) issues.push({ agent: agent.name, message: check.message ?? "模型不可用" });
				}
				if (modelScope && !isModelAllowed(agentModel, modelScope)) {
					issues.push({
						agent: agent.name,
						message: `模型 ${agentModel} 不在 ${MODEL_SCOPE_ENV} 允许范围内`,
					});
				}
			}
			let trustEffective: string;
			try {
				trustEffective = readTrustProjectAgents(process.env) ? "允许跳过项目确认" : "需要项目确认";
			} catch (error) {
				trustEffective = `非法配置：${(error as Error).message}`;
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
				builtinNames: discovery.builtinNames,
				worktrees: await collectWorktreeStats(),
				tagSummary,
				untaggedAgents,
				magpie: magpieSettings
					? {
						defaultModel: magpieSettings.defaultModel,
						defaultProvider: magpieSettings.defaultProvider,
						defaultThinking: magpieSettings.defaultThinking,
						agentOverrides: Object.keys(magpieSettings.agentOverrides).length,
						providerOverrides: Object.values(magpieSettings.agentOverridesByProvider)
							.reduce((total, overrides) => total + Object.keys(overrides).length, 0),
					}
					: undefined,
				upstream: upstream.found ? { source: upstream.source } : undefined,
				cli: describePiCli(),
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
						key: MAGPIE_ROUTING_ENV,
						raw: process.env[MAGPIE_ROUTING_ENV],
						effective: magpieEnabled ? "开启" : "关闭（默认）",
					},
					{
						key: TRUST_PROJECT_AGENTS_ENV,
						raw: process.env[TRUST_PROJECT_AGENTS_ENV],
						effective: trustEffective,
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

export function registerAuditCommand(pi: ExtensionAPI): void {
	pi.registerCommand("subagent-audit", {
		description: "汇总最近 N 天的 subagent 审计记录（默认 7 天）",
		handler: async (args, ctx) => {
			const parsed = Number.parseInt((args ?? "").trim(), 10);
			const days = Math.max(1, Math.min(90, Number.isFinite(parsed) ? parsed : 7));
			const { records, sessions } = await collectAuditRecords(artifactRoot(), days);
			ctx.ui.notify(formatAuditSummary(summarizeAudit(records, { days, sessions })), "info");
		},
	});
}

export function registerJobsCommand(pi: ExtensionAPI): void {
	pi.registerCommand("subagent-jobs", {
		description: "查看后台 subagent 任务树与完成摘要",
		handler: async (_args, ctx) => {
			const jobs = listBackgroundJobs();
			ctx.ui.notify(jobs.length === 0 ? "没有后台 subagent 任务。" : `后台任务树（${jobs.length}）：\n${formatJobTree(jobs)}`, "info");
		},
	});
}
