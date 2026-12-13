/**
 * subagent 的 agent 发现逻辑离线测试（agents.ts）
 *
 * 只测 discoverAgents / formatAgentList 这两个纯函数，
 * 不加载 index.ts（避免依赖 spawn pi 进程与 TUI）。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const module_ = await jiti.import(fileURLToPath(new URL("../agents.ts", import.meta.url)));
const { discoverAgents, formatAgentList, DISABLE_BUILTINS_ENV } = module_;

function agentMarkdown(name, extraFrontmatter = "") {
	return `---\nname: ${name}\ndescription: ${name} desc\ntools: read, grep\nmaxOutputChars: 1234\n${extraFrontmatter}---\n\n你是一个测试 agent。\n`;
}

const projectOnly = (result) => result.agents.filter((agent) => agent.source === "project");

const tempRoots = [];
function makeTempDir() {
	const root = mkdtempSync(join(tmpdir(), "pi-subagent-test-"));
	tempRoots.push(root);
	return root;
}

function makeProject(files) {
	const root = makeTempDir();
	const dir = join(root, ".pi", "agents");
	mkdirSync(dir, { recursive: true });
	for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content, "utf8");
	return root;
}

function cleanupTempRoots() {
	for (const root of tempRoots) {
		try {
			rmSync(root, { recursive: true, force: true });
		} catch {
			// 测试清理失败不影响测试结论；exit 钩子会再尝试一次。
		}
	}
}
after(cleanupTempRoots);
process.once("exit", cleanupTempRoots);

test("1. project scope 解析 frontmatter 各字段", () => {
	const root = makeProject({
		"alpha.md": agentMarkdown("alpha"),
		"beta.md": agentMarkdown("beta", "model: test/model\n"),
	});
	const result = discoverAgents(root, "project");
	assert.deepEqual(
		projectOnly(result).map((agent) => agent.name).sort(),
		["alpha", "beta"],
	);
	const beta = projectOnly(result).find((agent) => agent.name === "beta");
	assert.equal(beta.model, "test/model");
	assert.deepEqual(beta.tools, ["read", "grep"]);
	assert.equal(beta.maxOutputChars, 1234);
	assert.equal(beta.source, "project");
	assert.match(beta.systemPrompt, /你是一个测试 agent/);
});

test("2. 缺少 name 或 description 的文件被跳过", () => {
	const root = makeProject({
		"ok.md": agentMarkdown("ok"),
		"bad.md": "---\ndescription: 只有描述\n---\n正文\n",
	});
	const result = discoverAgents(root, "project");
	assert.deepEqual(
		projectOnly(result).map((agent) => agent.name),
		["ok"],
	);
});

test("3. 非 md 文件被忽略", () => {
	const root = makeProject({
		"notes.txt": "x",
		"a.md": agentMarkdown("a"),
	});
	const result = discoverAgents(root, "project");
	assert.deepEqual(
		projectOnly(result).map((agent) => agent.name),
		["a"],
	);
});

test("4. 从深层目录向上查找 .pi/agents", () => {
	const root = makeProject({ "up.md": agentMarkdown("up") });
	const nested = join(root, "a", "b", "c");
	mkdirSync(nested, { recursive: true });
	const result = discoverAgents(nested, "project");
	assert.deepEqual(
		projectOnly(result).map((agent) => agent.name),
		["up"],
	);
	assert.equal(result.projectAgentsDir, join(root, ".pi", "agents"));
});

test("5. scope=user 时不返回 project agents", () => {
	const root = makeProject({ "p.md": agentMarkdown("p") });
	const result = discoverAgents(root, "user");
	assert.equal(
		result.agents.some((agent) => agent.name === "p"),
		false,
	);
});

test("6. 没有 agents 目录时返回空列表且不抛错", () => {
	const root = makeTempDir();
	const result = discoverAgents(root, "project");
	assert.deepEqual(projectOnly(result), []);
	assert.equal(result.projectAgentsDir, null);
	assert.ok(result.agents.length > 0);
	assert.equal(result.agents.every((agent) => agent.source === "builtin"), true);
});

test("6b. 内置角色始终存在且工具链可用", () => {
	const root = makeTempDir();
	const result = discoverAgents(root, "project");
	const builtin = result.agents.filter((agent) => agent.source === "builtin");
	assert.deepEqual(
		builtin.map((agent) => agent.name).sort(),
		["oracle", "planner", "researcher", "reviewer", "scout", "worker"],
	);
	assert.deepEqual(result.builtinNames.sort(), builtin.map((agent) => agent.name).sort());
	const worker = builtin.find((agent) => agent.name === "worker");
	assert.ok(worker.tools?.includes("edit"));
	assert.ok(worker.tools?.includes("subagent"));
	assert.deepEqual(worker.allowedSubagents, ["scout", "reviewer"]);
	for (const agent of builtin) assert.ok(agent.maxTurns && agent.maxTurns >= 40, `${agent.name} 缺少 maxTurns`);
});

test("7. formatAgentList 的列表与剩余计数", () => {
	const agents = Array.from({ length: 5 }, (_, index) => ({
		name: `a${index}`,
		description: `d${index}`,
		source: "user",
		systemPrompt: "",
		filePath: "",
	}));
	const all = formatAgentList(agents, 10);
	assert.match(all.text, /a0/);
	assert.equal(all.remaining, 0);

	const limited = formatAgentList(agents, 2);
	assert.equal(limited.remaining, 3);
	assert.equal(limited.text.split("; ").length, 2);

	assert.deepEqual(formatAgentList([], 5), { text: "none", remaining: 0 });
});

// ---- 注册契约：调用决策指南必须保持双向（既有「何时用」也有「何时不用」）----

const indexModule = await jiti.import(fileURLToPath(new URL("../index.ts", import.meta.url)));
const registeredTools = [];
const registeredCommands = [];
const previousMailboxJobId = process.env.PI_SUBAGENT_JOB_ID;
delete process.env.PI_SUBAGENT_JOB_ID;
indexModule.default({
	registerTool: (tool) => registeredTools.push(tool),
	getThinkingLevel: () => "medium",
	registerCommand: (name) => registeredCommands.push(name),
});
if (previousMailboxJobId === undefined) delete process.env.PI_SUBAGENT_JOB_ID;
else process.env.PI_SUBAGENT_JOB_ID = previousMailboxJobId;
const subagentTool = registeredTools[0];

test("8. 注册 subagent 工具并暴露决策指南", () => {
	assert.equal(subagentTool.name, "subagent");
	assert.equal(typeof subagentTool.promptSnippet, "string");
	assert.ok(Array.isArray(subagentTool.promptGuidelines));
	assert.ok(registeredCommands.includes("subagent-doctor"));
	assert.ok(registeredCommands.includes("subagent-audit"));
	assert.ok(registeredCommands.includes("subagent-jobs"));
	assert.ok(subagentTool.promptGuidelines.length >= 6, "指南条目过少，判断标准不完整");
	const toolNames = registeredTools.map((tool) => tool.name);
	for (const childOnly of ["contact_supervisor", "subagent-message", "subagent-inbox"]) {
		assert.equal(toolNames.includes(childOnly), false, `${childOnly} 不应注册到主会话`);
	}
});

test("9. 指南必须同时给出「该用」与「不该用」的判据", () => {
	const text = [subagentTool.promptSnippet, subagentTool.description, ...subagentTool.promptGuidelines].join("\n");
	assert.match(text, /do the work directly|Do it yourself/i, "缺少「直接自己做」的判据");
	assert.match(text, /already in your context/i, "缺少「答案已在上下文」的判据");
	assert.match(text, /cannot see your conversation/i, "缺少「子 agent 看不到主对话」的提示");
	assert.match(text, /Do not delegate|Do not run a chain/i, "缺少反向约束");
});

test("10. 指南不得再出现过强鼓励委派的措辞", () => {
	const text = [subagentTool.promptSnippet, subagentTool.description, ...subagentTool.promptGuidelines].join("\n");
	assert.doesNotMatch(text, /use subagents freely/i, "不应鼓励无条件使用");
	assert.doesNotMatch(text, /default flow for any feature work/i, "不应把 chain 当成默认流程");
	assert.doesNotMatch(text, /before making changes/i, "不应要求改动前一律委派");
});

test("11. description 必须包含成本与自包含要求", () => {
	assert.match(subagentTool.description, /cannot see your conversation/i);
	assert.match(subagentTool.description, /compressed summary/i);
	assert.match(subagentTool.description, /self-contained/i);
});

test("11a. 提示词不写死具体角色名", () => {
	const text = [subagentTool.promptSnippet, subagentTool.description, ...subagentTool.promptGuidelines].join("\n");
	assert.doesNotMatch(text, /scout|planner|coder|reviewer/i, "角色应由 agent 目录定义，提示词不得预设");
});

test("11c. 提示词要求每次委派判断 codemode", () => {
	const text = [subagentTool.promptSnippet, subagentTool.description, ...subagentTool.promptGuidelines].join("\n");
	assert.match(text, /codemode/i, "必须提到 codemode");
	assert.match(text, /opt-in|not inherited|does not apply/i, "必须说明 codemode 不继承");
	assert.match(text, /codemode: true/i, "必须说明何时启用");
	assert.match(text, /codemode: false/i, "必须说明如何关闭角色默认");
	assert.match(text, /parallel|per task|per step/i, "必须覆盖 parallel/chain 的逐步判断");
});

test("11d. 提示词要求 forkTurns 默认自包含", () => {
	const text = [subagentTool.promptSnippet, subagentTool.description, ...subagentTool.promptGuidelines].join("\n");
	assert.match(text, /forkTurns/i, "必须提到 forkTurns");
	assert.match(text, /self-contained|sensitive/i, "必须说明默认自包含与敏感性");
});

test("11b. 无 agent 时给出创建指引", () => {
	const empty = indexModule.formatAvailableAgents([]);
	assert.match(empty, /未发现 agent/);
	assert.match(empty, /agents\/\*\.md/);
	const listed = indexModule.formatAvailableAgents([{ name: "custom", source: "user" }]);
	assert.match(listed, /custom \(user\)/);
});

// ---- usage.ts：token 用量统计（纯函数，抽取后可独立测试）----

const usageModule = await jiti.import(fileURLToPath(new URL("../usage.ts", import.meta.url)));

test("12. createUsageStats 返回全零", () => {
	assert.deepEqual(usageModule.createUsageStats(), {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		contextTokens: 0,
		turns: 0,
	});
});

test("13. accumulateUsage 累加计数，上下文占用为覆盖而非累加", () => {
	const usage = usageModule.createUsageStats();
	usageModule.accumulateUsage(usage, {
		input: 100,
		output: 20,
		cacheRead: 5,
		cacheWrite: 3,
		cost: { total: 0.01 },
		totalTokens: 500,
	});
	usageModule.accumulateUsage(usage, { input: 50, output: 10, totalTokens: 700 });
	usageModule.accumulateUsage(usage, undefined); // 缺 usage 也要计一轮
	assert.equal(usage.turns, 3);
	assert.equal(usage.input, 150);
	assert.equal(usage.output, 30);
	assert.equal(usage.cacheRead, 5);
	assert.equal(usage.cacheWrite, 3);
	assert.equal(usage.cost, 0.01);
	assert.equal(usage.contextTokens, 700, "上下文占用应取最后一条消息的值");
});

test("14. aggregateUsage 汇总多次运行，且不累加上下文占用", () => {
	const a = usageModule.createUsageStats();
	usageModule.accumulateUsage(a, { input: 10, output: 1, cost: { total: 0.001 }, totalTokens: 100 });
	const b = usageModule.createUsageStats();
	usageModule.accumulateUsage(b, { input: 20, output: 2, cost: { total: 0.002 }, totalTokens: 200 });
	const total = usageModule.aggregateUsage([{ usage: a }, { usage: b }]);
	assert.equal(total.input, 30);
	assert.equal(total.output, 3);
	assert.equal(total.turns, 2);
	assert.ok(Math.abs(total.cost - 0.003) < 1e-9);
	assert.equal(total.contextTokens, 0);
});

test("15. formatUsageStats 输出各项且不产生空段", () => {
	const usage = usageModule.createUsageStats();
	usageModule.accumulateUsage(usage, {
		input: 3200,
		output: 840,
		cacheRead: 12000,
		cost: { total: 0.0031 },
		totalTokens: 16000,
	});
	const text = usageModule.formatUsageStats(usage, "test/model");
	assert.match(text, /1 turn\b/);
	assert.match(text, /↑3\.2k/);
	assert.match(text, /↓840/);
	assert.match(text, /R12k/);
	assert.match(text, /\$0\.0031/);
	assert.match(text, /ctx:16k/);
	assert.match(text, /test\/model/);
	assert.doesNotMatch(text, /\s{2,}/, "不应出现连续空格");
	assert.equal(usageModule.formatUsageStats(usageModule.createUsageStats()), "", "全零时返回空串");
});

test("16. formatTokens 的进制边界", () => {
	const f = usageModule.formatTokens;
	assert.equal(f(0), "0");
	assert.equal(f(999), "999");
	assert.equal(f(1000), "1.0k");
	assert.equal(f(9999), "10.0k");
	assert.equal(f(10000), "10k");
	assert.equal(f(999999), "1000k");
	assert.equal(f(1000000), "1.0M");
});

// ---- PI_SUBAGENT_TRUST_PROJECT_AGENTS：宿主授权的严格解析 ----

const { readTrustProjectAgents, TRUST_PROJECT_AGENTS_ENV } = indexModule;

test("17. 宿主授权只接受严格 true/false，未设置为未授权", () => {
	assert.equal(TRUST_PROJECT_AGENTS_ENV, "PI_SUBAGENT_TRUST_PROJECT_AGENTS");
	assert.equal(readTrustProjectAgents({}), false);
	assert.equal(readTrustProjectAgents({ PI_SUBAGENT_TRUST_PROJECT_AGENTS: undefined }), false);
	assert.equal(readTrustProjectAgents({ PI_SUBAGENT_TRUST_PROJECT_AGENTS: " true " }), true);
	assert.equal(readTrustProjectAgents({ PI_SUBAGENT_TRUST_PROJECT_AGENTS: "false" }), false);
	for (const bad of ["TRUE", "1", "yes", "true false", ""]) {
		assert.throws(
			() => readTrustProjectAgents({ PI_SUBAGENT_TRUST_PROJECT_AGENTS: bad }),
			/PI_SUBAGENT_TRUST_PROJECT_AGENTS 必须为 true 或 false/,
			`非法值必须报错：${JSON.stringify(bad)}`,
		);
	}
});

test("18. 文档与 schema 都不得把 confirmProjectAgents 宣称为可信授权", () => {
	const confirm = subagentTool.parameters.properties.confirmProjectAgents;
	assert.equal(confirm.type, "boolean");
	assert.match(confirm.description, /model-controlled|not a trusted authorization/i, "schema 必须说明该参数不是可信授权");
	assert.match(subagentTool.description, /PI_SUBAGENT_TRUST_PROJECT_AGENTS/, "工具描述必须指向宿主环境授权");
});

test("7b. 宿主可整体禁用内置角色", () => {
	const root = makeProject({});
	const previous = process.env[DISABLE_BUILTINS_ENV];
	process.env[DISABLE_BUILTINS_ENV] = "true";
	try {
		const result = discoverAgents(root, "project");
		assert.deepEqual(result.builtinNames, []);
		assert.deepEqual(projectOnly(result), []);
	} finally {
		if (previous === undefined) delete process.env[DISABLE_BUILTINS_ENV];
		else process.env[DISABLE_BUILTINS_ENV] = previous;
	}
});

test("YAML 数组与内联 outputSchema 解析", () => {
	const root = makeProject({
		"array.md": '---\nname: array\ndescription: array fixture\ntools: [read, grep]\ntags: [Recon, read-only]\ndefaultReads: [README.md, AGENTS.md]\noutputSchema: {"type":"object"}\n---\nbody\n',
	});
	const result = discoverAgents(root, "project");
	const agent = projectOnly(result).find((item) => item.name === "array");
	assert.deepEqual(agent.tools, ["read", "grep"]);
	assert.deepEqual(agent.tags, ["recon", "read-only"]);
	assert.deepEqual(agent.defaultReads, ["README.md", "AGENTS.md"]);
	assert.equal(agent.outputSchema, '{"type":"object"}');
});

test("内置角色 codemode 默认策略", () => {
	const result = discoverAgents(tmpdir(), "project");
	const builtin = (name) => result.agents.find((agent) => agent.name === name && agent.source === "builtin");
	for (const name of ["scout", "reviewer", "worker", "researcher"]) {
		assert.equal(builtin(name)?.codemode, true, `${name} 应默认启用 codemode`);
	}
	for (const name of ["planner", "oracle"]) {
		assert.equal(builtin(name)?.codemode, undefined, `${name} 不应默认启用 codemode`);
	}
});
