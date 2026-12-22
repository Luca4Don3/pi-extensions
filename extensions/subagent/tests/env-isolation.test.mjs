/**
 * 子进程环境隔离（unsetEnv）测试。
 *
 * 验证 frontmatter 解析、环境构造，以及真实 fake 子进程看不到被剥离的变量。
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
const { buildChildEnvironment, DEPTH_ENV, ALLOWED_AGENTS_ENV, JOB_ID_ENV } = indexModule;

test("buildChildEnvironment 移除 unsetEnv 中的变量", () => {
	const env = buildChildEnvironment(
		{ unsetEnv: ["TEST_SECRET"] },
		0,
		{ TEST_SECRET: "leak", KEEP: "yes", [DEPTH_ENV]: "0" },
	);
	assert.equal(env.TEST_SECRET, undefined);
	assert.equal(env.KEEP, "yes");
	assert.equal(env[DEPTH_ENV], "1");
	assert.equal(env[ALLOWED_AGENTS_ENV], "");
});

test("代码控制的嵌套变量不会被 unsetEnv 覆盖", () => {
	const env = buildChildEnvironment(
		{ unsetEnv: [DEPTH_ENV, ALLOWED_AGENTS_ENV], allowedSubagents: ["scout"] },
		2,
		{ [DEPTH_ENV]: "0" },
	);
	assert.equal(env[DEPTH_ENV], "3");
	assert.equal(env[ALLOWED_AGENTS_ENV], "scout");
});

test("agent frontmatter 解析 unsetEnv", () => {
	fs.mkdirSync(resolve(".temp"), { recursive: true });
	const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-env-"));
	const agentsDir = join(dir, ".pi", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		join(agentsDir, "clean.md"),
		`---\nname: clean\ndescription: env fixture\nunsetEnv: TEST_SECRET, OTHER_KEY\n---\nprompt\n`,
	);
	try {
		const { agents } = agentsModule.discoverAgents(dir, "project");
		assert.deepEqual(agents.find((a) => a.name === "clean")?.unsetEnv, ["TEST_SECRET", "OTHER_KEY"]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

const tools = [];
indexModule.default({
	registerTool: (tool) => tools.push(tool),
	getThinkingLevel: () => "medium",
	registerCommand: () => {},
	exec: async () => ({ code: 0, stdout: "", stderr: "", killed: false }),
});
const tool = tools[0];

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-env-live-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(
	join(agentsDir, "env-check.md"),
	`---\nname: env-check\ndescription: env live\nunsetEnv: TEST_SECRET\n---\nprompt\n`,
);
const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-env" },
};
const previousCli = process.env.PI_SUBAGENT_CLI;
const previousSecret = process.env.TEST_SECRET;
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
	if (previousSecret === undefined) delete process.env.TEST_SECRET;
	else process.env.TEST_SECRET = previousSecret;
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-env"), { recursive: true, force: true });
});

test("真实子进程看不到 unsetEnv 中的变量", async () => {
	process.env.TEST_SECRET = "leak";
	const restore = withScript(
		'const secret=process.env.TEST_SECRET??"absent";console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"secret:"+secret}],usage:{input:1},stopReason:"stop"}}));',
	);
	try {
		const r = await tool.execute(
			"id",
			{ agent: "env-check", task: "check", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual(r.isError, true);
		assert.match(r.content[0].text, /secret:absent/);
	} finally {
		restore();
		delete process.env.TEST_SECRET;
	}
});

test("buildChildEnvironment 传递 jobId 且深度递增", () => {
	const env = buildChildEnvironment({ allowedSubagents: ["scout"] }, 2, {}, "bg-test-1");
	assert.equal(env[JOB_ID_ENV], "bg-test-1");
	assert.equal(env[DEPTH_ENV], "3");
	assert.equal(env[ALLOWED_AGENTS_ENV], "scout");
});

test("未传 jobId 时前台子进程不继承父 job 身份", () => {
	const env = buildChildEnvironment({}, 0, { PI_SUBAGENT_JOB_ID: "parent-job", PI_SUBAGENT_SUPERVISOR_DISABLED: "1" });
	assert.equal(env[JOB_ID_ENV], undefined);
	assert.equal(env.PI_SUBAGENT_SUPERVISOR_DISABLED, undefined);
});

test("unsetEnv 不能移除宿主 PI_SUBAGENT_* 策略变量", async () => {
	const lintModule = await jiti.import(new URL("../lint.ts", import.meta.url).pathname);
	const env = buildChildEnvironment(
		{
			unsetEnv: [
				"TEST_SECRET",
				"PI_SUBAGENT_ALLOWED_MODELS",
				"PI_SUBAGENT_MAX_COST_USD",
				"PI_SUBAGENT_MAX_TOKENS",
				"PI_SUBAGENT_MAX_DEPTH",
				"pi_subagent_max_concurrency",
			],
		},
		0,
		{
			TEST_SECRET: "strip-me",
			PI_SUBAGENT_ALLOWED_MODELS: "anthropic/*",
			PI_SUBAGENT_MAX_COST_USD: "1.5",
			PI_SUBAGENT_MAX_TOKENS: "50000",
			PI_SUBAGENT_MAX_DEPTH: "1",
			pi_subagent_max_concurrency: "2",
		},
	);
	assert.equal(env.TEST_SECRET, undefined);
	assert.equal(env.PI_SUBAGENT_ALLOWED_MODELS, "anthropic/*");
	assert.equal(env.PI_SUBAGENT_MAX_COST_USD, "1.5");
	assert.equal(env.PI_SUBAGENT_MAX_TOKENS, "50000");
	assert.equal(env.PI_SUBAGENT_MAX_DEPTH, "1");
	assert.equal(env.pi_subagent_max_concurrency, "2");

	const issues = lintModule.lintAgents([
		{
			name: "leaky",
			description: "d",
			systemPrompt: "",
			source: "project",
			filePath: "leaky.md",
			unsetEnv: ["PI_SUBAGENT_ALLOWED_MODELS", "NORMAL_SECRET"],
		},
	]);
	assert.equal(issues.length, 1);
	assert.match(issues[0].message, /PI_SUBAGENT_ALLOWED_MODELS/);
});
