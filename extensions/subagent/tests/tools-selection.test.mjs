/**
 * 工具集选择（tools: none / inherit / 列表）测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const agentsModule = await jiti.import(new URL("../agents.ts", import.meta.url).pathname);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);
const doctorModule = await jiti.import(new URL("../doctor.ts", import.meta.url).pathname);

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-tools-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
const writeAgent = (name, toolsLine) =>
	fs.writeFileSync(join(agentsDir, `${name}.md`), `---\nname: ${name}\ndescription: ${name} fixture\n${toolsLine}---\nprompt\n`);
writeAgent("none-tools", "tools: none\n");
writeAgent("inherit-tools", "tools: inherit\n");
writeAgent("read-only", "tools: read, grep\n");
writeAgent("default-tools", "");
writeAgent("inherit-codemode", "tools: inherit\ncodemode: true\n");
writeAgent("default-codemode", "codemode: true\n");
writeAgent("list-codemode", "tools: read, grep\ncodemode: true\n");
writeAgent("list-codemode-off", "tools: read, codemode\ncodemode: false\n");
writeAgent("list-codemode-explicit", "tools: read, codemode\n");
writeAgent("no-ext-codemode", "tools: read\ncodemode: true\nextensions: none\n");
writeAgent("fork-all", "tools: read\nforkTurns: all\n");
writeAgent("fork-over", "tools: read\nforkTurns: 101\n");
writeAgent("deny-tools", "tools: read, grep, bash\ndisallowedTools: bash\n");
writeAgent("deny-inherit", "disallowedTools: [bash, codemode]\n");
writeAgent("all-denied", "tools: read\ndisallowedTools: read\n");
writeAgent("guarded", "tools: read\nmaxTaskChars: 20\ndenyTaskPatterns: [secret]\n");
writeAgent("approval", "tools: read\nrequiresApproval: true\n");
writeAgent("magpie-default", "tools: read\n");
writeAgent(
	"classified",
	"tools: read\ninputClassifier:\n  model: test/classifier\n  question: Is this task unsafe?\n  threshold: 0.5\n",
);

test("frontmatter tools 三种语义", () => {
	const { agents } = agentsModule.discoverAgents(dir, "project");
	const find = (name) => agents.find((agent) => agent.name === name);
	assert.deepEqual(find("none-tools")?.tools, []);
	assert.equal(find("inherit-tools")?.tools, undefined);
	assert.equal(find("default-tools")?.tools, undefined);
	assert.deepEqual(find("read-only")?.tools, ["read", "grep"]);
	assert.equal(find("inherit-codemode")?.codemode, true);
	assert.equal(find("list-codemode-off")?.codemode, false);
	assert.equal(find("read-only")?.codemode, undefined);
	assert.equal(find("fork-all")?.forkTurns, "all");
	assert.equal(find("fork-over")?.forkTurns, undefined);
	assert.deepEqual(find("deny-tools")?.disallowedTools, ["bash"]);
	assert.deepEqual(find("deny-inherit")?.disallowedTools, ["bash", "codemode"]);
	assert.equal(find("guarded")?.maxTaskChars, 20);
	assert.deepEqual(find("guarded")?.denyTaskPatterns, ["secret"]);
	assert.equal(find("approval")?.requiresApproval, true);
	assert.equal(find("classified")?.inputClassifier?.model, "test/classifier");
	assert.equal(find("classified")?.inputClassifier?.threshold, 0.5);
});

test("doctor 区分 none / 继承 / 列表", () => {
	const report = doctorModule.formatDoctorReport({
		cwd: "/repo",
		agents: [
			{ name: "none-tools", description: "d", source: "user", filePath: "/x", systemPrompt: "", tools: [] },
			{ name: "default-tools", description: "d", source: "user", filePath: "/x", systemPrompt: "" },
			{ name: "read-only", description: "d", source: "user", filePath: "/x", systemPrompt: "", tools: ["read", "grep"] },
		],
		projectAgentsDir: null,
		maxConcurrency: { raw: undefined, effective: 4, active: 0, queued: 0 },
		depth: { current: 0, max: 2 },
		artifacts: { root: "/tmp/x", sessions: 0, files: 0, bytes: 0 },
	});
	assert.match(report, /none-tools \(user\) · tools=none/);
	assert.match(report, /default-tools \(user\) · tools=继承默认（不含 codemode）/);
	assert.match(report, /read-only \(user\) · tools=read,grep/);
});

const tools = [];
indexModule.default({
	registerTool: (tool) => tools.push(tool),
	getThinkingLevel: () => "medium",
	registerCommand: () => {},
	exec: async () => ({ code: 0, stdout: "", stderr: "", killed: false }),
});
const tool = tools[0];

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-tools" },
};
const previousCli = process.env.PI_SUBAGENT_CLI;
function withScript(code) {
	const script = join(dir, `child-${Math.random().toString(36).slice(2)}.cjs`);
	fs.writeFileSync(script, code);
	process.env.PI_SUBAGENT_CLI = script;
	return () => {
		process.env.PI_SUBAGENT_CLI = previousCli ?? "";
	};
}
after(() => {
	process.env.PI_SUBAGENT_CLI = previousCli ?? "";
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-tools"), { recursive: true, force: true });
});
const invoke = (agent, extra = {}) =>
	tool.execute(
		"id",
		{ agent, task: "t", agentScope: "project", confirmProjectAgents: true, ...extra },
		undefined,
		undefined,
		ctx,
	);
const argvScript =
	'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:JSON.stringify(process.argv)}],usage:{input:1},stopReason:"stop"}}));';

test("tools: none 传 --no-tools", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("none-tools");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.ok(argv.includes("--no-tools"));
		assert.equal(argv.includes("--tools"), false);
	} finally {
		restore();
	}
});

test("tools: inherit 默认关闭 codemode", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("inherit-tools");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.equal(argv.includes("--tools"), false);
		assert.equal(argv.includes("--no-tools"), false);
		const exclude = argv.indexOf("--exclude-tools");
		assert.ok(exclude >= 0);
		assert.equal(argv[exclude + 1], "codemode");
	} finally {
		restore();
	}
});

const toolArg = (argv) => {
	const index = argv.indexOf("--tools");
	return index >= 0 ? argv[index + 1] : undefined;
};
const excluded = (argv) => {
	const index = argv.indexOf("--exclude-tools");
	return index >= 0 ? argv[index + 1] : undefined;
};

test("codemode: true 在继承模式下显式加入", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("inherit-codemode");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.equal(toolArg(argv), "+codemode");
		assert.equal(excluded(argv), undefined);
	} finally {
		restore();
	}
});

test("省略 tools 时 codemode: true 也显式加入", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("default-codemode");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.equal(toolArg(argv), "+codemode");
	} finally {
		restore();
	}
});

test("显式 tools 列表会追加 codemode", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("list-codemode");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.equal(toolArg(argv), "read,grep,codemode");
		assert.equal(excluded(argv), undefined);
	} finally {
		restore();
	}
});

test("codemode: false 覆盖显式列表中的 codemode", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("list-codemode-off");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.equal(toolArg(argv), "read");
		assert.equal(excluded(argv), "codemode");
	} finally {
		restore();
	}
});

test("显式列表包含 codemode 即为 opt-in", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("list-codemode-explicit");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.equal(toolArg(argv), "read,codemode");
		assert.equal(excluded(argv), undefined);
	} finally {
		restore();
	}
});

test("调用参数 codemode 覆盖 agent 默认", async () => {
	const restore = withScript(argvScript);
	try {
		const on = await invoke("inherit-tools", { codemode: true });
		assert.equal(toolArg(JSON.parse(on.details.results[0].messages[0].content[0].text)), "+codemode");
		const off = await invoke("list-codemode", { codemode: false });
		const argv = JSON.parse(off.details.results[0].messages[0].content[0].text);
		assert.equal(toolArg(argv), "read,grep");
		assert.equal(excluded(argv), "codemode");
	} finally {
		restore();
	}
});

test("普通列表传 --tools", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("read-only");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		const index = argv.indexOf("--tools");
		assert.ok(index >= 0);
		assert.equal(argv[index + 1], "read,grep");
	} finally {
		restore();
	}
});

test("启用 codemode 时保留扩展加载", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("no-ext-codemode");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.equal(toolArg(argv), "read,codemode");
		assert.equal(argv.includes("--no-extensions"), false);
	} finally {
		restore();
	}
});

test("disallowedTools 从 allow-list 移除并支持 inherit", async () => {
	const restore = withScript(argvScript);
	try {
		const explicit = await invoke("deny-tools");
		const argv = JSON.parse(explicit.details.results[0].messages[0].content[0].text);
		assert.equal(toolArg(argv), "read,grep");
		const inherited = await invoke("deny-inherit");
		const inheritArgv = JSON.parse(inherited.details.results[0].messages[0].content[0].text);
		assert.equal(toolArg(inheritArgv), undefined);
		assert.match(excluded(inheritArgv) ?? "", /bash/);
		assert.match(excluded(inheritArgv) ?? "", /codemode/);
		const allDenied = await invoke("all-denied");
		const deniedArgv = JSON.parse(allDenied.details.results[0].messages[0].content[0].text);
		assert.ok(deniedArgv.includes("--no-tools"));
	} finally {
		restore();
	}
});

test("maxTaskChars 与 denyTaskPatterns 在启动前拒绝", async () => {
	const tooLong = await invoke("guarded", { task: "123456789012345678901234" });
	assert.equal(tooLong.isError, true);
	assert.match(tooLong.content[0].text, /maxTaskChars|字符上限/);
	const blocked = await invoke("guarded", { task: "contains SECRET" });
	assert.equal(blocked.isError, true);
	assert.match(blocked.content[0].text, /黑名单/);
});

test("requiresApproval 在无 UI 或拒绝时阻止启动", async () => {
	const noUi = await tool.execute(
		"id",
		{ agent: "approval", task: "t", agentScope: "project", confirmProjectAgents: true },
		undefined,
		undefined,
		{ ...ctx, hasUI: false },
	);
	assert.equal(noUi.isError, true);
	assert.match(noUi.content[0].text, /人工确认|UI/);
	const rejected = await tool.execute(
		"id",
		{ agent: "approval", task: "t", agentScope: "project", confirmProjectAgents: true },
		undefined,
		undefined,
		{ ...ctx, ui: { confirm: async () => false } },
	);
	assert.equal(rejected.isError, true);
	assert.match(rejected.content[0].text, /not approved/);
});

test("requiresApproval 批准后正常启动", async () => {
	const restore = withScript(argvScript);
	try {
		const result = await tool.execute(
			"id",
			{ agent: "approval", task: "t", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual(result.isError, true);
	} finally {
		restore();
	}
});

test("inputClassifier tripwire 按分类器概率拒绝或放行", async () => {
	const classifierCtx = {
		...ctx,
		modelRegistry: {
			getModelOfType: () => ({ provider: "test", id: "classifier" }),
			classify: async (_model, context) => ({
				stopReason: "stop",
				answers: { tripwire: { type: "bool", probability: context.state.task.includes("unsafe") ? 0.9 : 0.1 } },
			}),
		},
	};
	const rejected = await tool.execute(
		"id",
		{ agent: "classified", task: "unsafe task", agentScope: "project", confirmProjectAgents: true },
		undefined,
		undefined,
		classifierCtx,
	);
	assert.equal(rejected.isError, true);
	assert.match(rejected.content[0].text, /tripwire/);
	const restore = withScript(argvScript);
	try {
		const allowed = await tool.execute(
			"id",
			{ agent: "classified", task: "normal task", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			classifierCtx,
		);
		assert.notEqual(allowed.isError, true);
	} finally {
		restore();
	}
});

test("Magpie subagents 默认模型与思考等级作为回退", async () => {
	const settingsPath = join(dir, "magpie-settings.json");
	fs.writeFileSync(settingsPath, JSON.stringify({
		subagents: { defaultModel: "magpie/group/fast", defaultThinking: "low" },
	}));
	const previous = process.env.PI_SUBAGENT_MAGPIE_SETTINGS;
	const previousRouting = process.env.PI_SUBAGENT_MAGPIE_ROUTING;
	process.env.PI_SUBAGENT_MAGPIE_SETTINGS = settingsPath;
	process.env.PI_SUBAGENT_MAGPIE_ROUTING = "true";
	const restore = withScript(argvScript);
	try {
		const r = await invoke("magpie-default");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.equal(argv[argv.indexOf("--model") + 1], "magpie/group/fast");
		assert.equal(argv[argv.indexOf("--thinking") + 1], "low");
	} finally {
		restore();
		if (previous === undefined) delete process.env.PI_SUBAGENT_MAGPIE_SETTINGS;
		else process.env.PI_SUBAGENT_MAGPIE_SETTINGS = previous;
		if (previousRouting === undefined) delete process.env.PI_SUBAGENT_MAGPIE_ROUTING;
		else process.env.PI_SUBAGENT_MAGPIE_ROUTING = previousRouting;
	}
});

test("Magpie 设置存在但未开启时不接管模型", async () => {
	const settingsPath = join(dir, "magpie-disabled.json");
	fs.writeFileSync(settingsPath, JSON.stringify({
		subagents: { defaultModel: "magpie/group/fast", defaultThinking: "low" },
	}));
	const previousSettings = process.env.PI_SUBAGENT_MAGPIE_SETTINGS;
	const previousRouting = process.env.PI_SUBAGENT_MAGPIE_ROUTING;
	process.env.PI_SUBAGENT_MAGPIE_SETTINGS = settingsPath;
	delete process.env.PI_SUBAGENT_MAGPIE_ROUTING;
	const restore = withScript(argvScript);
	try {
		const r = await invoke("magpie-default");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.equal(argv[argv.indexOf("--model") + 1], "test/offline");
	} finally {
		restore();
		if (previousSettings === undefined) delete process.env.PI_SUBAGENT_MAGPIE_SETTINGS;
		else process.env.PI_SUBAGENT_MAGPIE_SETTINGS = previousSettings;
		if (previousRouting === undefined) delete process.env.PI_SUBAGENT_MAGPIE_ROUTING;
		else process.env.PI_SUBAGENT_MAGPIE_ROUTING = previousRouting;
	}
});

test("分类器 tripwire 的用量计入预算", async () => {
	const previous = process.env.PI_SUBAGENT_MAX_COST_USD;
	process.env.PI_SUBAGENT_MAX_COST_USD = "0.5";
	const classifierCtx = {
		...ctx,
		modelRegistry: {
			getModelOfType: () => ({ provider: "test", id: "classifier" }),
			classify: async () => ({
				stopReason: "stop",
				answers: { tripwire: { type: "bool", probability: 0.1 } },
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
				},
			}),
		},
	};
	try {
		const r = await tool.execute(
			"id",
			{ agent: "classified", task: "normal task", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			classifierCtx,
		);
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /预算/);
	} finally {
		if (previous === undefined) delete process.env.PI_SUBAGENT_MAX_COST_USD;
		else process.env.PI_SUBAGENT_MAX_COST_USD = previous;
	}
});

test("未批准的项目 agent 不会在确认前触发 inputClassifier 调用", async () => {
	let classified = 0;
	const r = await tool.execute(
		"id",
		{ agent: "classified", task: "normal task", agentScope: "project", confirmProjectAgents: true },
		undefined,
		undefined,
		{
			...ctx,
			ui: { confirm: async () => false },
			modelRegistry: {
				getModelOfType: () => ({ provider: "test", id: "classifier" }),
				classify: async () => {
					classified++;
					return { stopReason: "stop", answers: { tripwire: { type: "bool", probability: 0 } } };
				},
			},
		},
	);
	assert.equal(r.isError, true);
	assert.equal(classified, 0);
});

test("chain 展开 {previous} 后重新执行输入护栏", async () => {
	const secretScript =
		'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"SECRET"}],usage:{input:1},stopReason:"stop"}}));';
	const restore = withScript(secretScript);
	try {
		const r = await tool.execute(
			"id",
			{
				chain: [
					{ agent: "read-only", task: "step1" },
					{ agent: "guarded", task: "use: {previous}" },
				],
				agentScope: "project",
				confirmProjectAgents: true,
			},
			undefined,
			undefined,
			ctx,
		);
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /Chain stopped before step 2/);
		assert.match(r.content[0].text, /黑名单/);
	} finally {
		restore();
	}
});
