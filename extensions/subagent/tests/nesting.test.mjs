/**
 * 嵌套深度与 agent 白名单测试。
 *
 * 覆盖环境变量解析、子进程环境构造、frontmatter 解析与工具层拒绝。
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
const {
	DEPTH_ENV,
	MAX_DEPTH_ENV,
	ALLOWED_AGENTS_ENV,
	readSubagentDepth,
	resolveMaxDepth,
	readAllowedAgents,
	buildChildEnvironment,
} = indexModule;

const tools = [];
indexModule.default({ registerTool: (tool) => tools.push(tool), getThinkingLevel: () => "medium", registerCommand: () => {} });
const tool = tools[0];

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-nesting-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
for (const name of ["worker", "other", "scout"]) {
	fs.writeFileSync(join(agentsDir, `${name}.md`), `---\nname: ${name}\ndescription: ${name} fixture\n---\nfixture prompt\n`);
}
fs.writeFileSync(
	join(agentsDir, "worker.md"),
	`---\nname: worker\ndescription: worker fixture\nallowed_subagents: scout, other\n---\nfixture prompt\n`,
);
fs.writeFileSync(
	join(agentsDir, "other.md"),
	`---\nname: other\ndescription: other fixture\nsubagent_agents: scout\n---\nfixture prompt\n`,
);

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: false,
	sessionManager: { getSessionId: () => "test-session-nesting" },
};

const savedEnv = {};
after(() => {
	for (const key of [DEPTH_ENV, MAX_DEPTH_ENV, ALLOWED_AGENTS_ENV]) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-nesting"), { recursive: true, force: true });
});
function setEnv(key, value) {
	if (!(key in savedEnv)) savedEnv[key] = process.env[key];
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

test("深度解析：未设置或非法值为 0", () => {
	assert.equal(readSubagentDepth({}), 0);
	assert.equal(readSubagentDepth({ [DEPTH_ENV]: "2" }), 2);
	assert.equal(readSubagentDepth({ [DEPTH_ENV]: " 3 " }), 3);
	assert.equal(readSubagentDepth({ [DEPTH_ENV]: "x" }), 0);
	assert.equal(readSubagentDepth({ [DEPTH_ENV]: "-1" }), 0);
});

test("最大深度解析：默认 2，0 表示不限制", () => {
	assert.equal(resolveMaxDepth({}), 2);
	assert.equal(resolveMaxDepth({ [MAX_DEPTH_ENV]: "0" }), 0);
	assert.equal(resolveMaxDepth({ [MAX_DEPTH_ENV]: "4" }), 4);
	assert.equal(resolveMaxDepth({ [MAX_DEPTH_ENV]: "bad" }), 2);
});

test("白名单解析：未设置或空白为不限制", () => {
	assert.equal(readAllowedAgents({}), undefined);
	assert.deepEqual(readAllowedAgents({ [ALLOWED_AGENTS_ENV]: "scout, other" }), ["scout", "other"]);
	assert.equal(readAllowedAgents({ [ALLOWED_AGENTS_ENV]: "  " }), undefined);
});

test("子进程环境：深度 +1，白名单覆盖父级值", () => {
	const env = buildChildEnvironment(
		{ allowedSubagents: ["scout"] },
		1,
		{ [DEPTH_ENV]: "0", [ALLOWED_AGENTS_ENV]: "old", PATH: "/bin" },
	);
	assert.equal(env[DEPTH_ENV], "2");
	assert.equal(env[ALLOWED_AGENTS_ENV], "scout");
	assert.equal(env.PATH, "/bin");

	const cleared = buildChildEnvironment({}, 0, { [ALLOWED_AGENTS_ENV]: "old" });
	assert.equal(cleared[ALLOWED_AGENTS_ENV], "");
	assert.equal(cleared[DEPTH_ENV], "1");
});

test("agent frontmatter 白名单解析（两种键名）", () => {
	const { agents } = agentsModule.discoverAgents(dir, "project");
	assert.deepEqual(agents.find((a) => a.name === "worker")?.allowedSubagents, ["scout", "other"]);
	assert.deepEqual(agents.find((a) => a.name === "other")?.allowedSubagents, ["scout"]);
	assert.equal(agents.find((a) => a.name === "scout")?.allowedSubagents, undefined);
});

test("达到最大深度时在启动前拒绝", async () => {
	setEnv(DEPTH_ENV, "2");
	try {
		const r = await tool.execute(
			"id",
			{ agent: "worker", task: "t", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /嵌套深度已达上限 2/);
	} finally {
		setEnv(DEPTH_ENV, undefined);
	}
});

test("白名单拒绝不在列表中的 agent", async () => {
	setEnv(ALLOWED_AGENTS_ENV, "scout");
	try {
		const r = await tool.execute(
			"id",
			{ agent: "worker", task: "t", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /仅允许派发: scout/);
		assert.match(r.content[0].text, /拒绝: worker/);
	} finally {
		setEnv(ALLOWED_AGENTS_ENV, undefined);
	}
});

test("allowed_subagents: none / [] 保持禁止派发语义，不退化为不限制", async () => {
	fs.writeFileSync(
		join(agentsDir, "leaf-empty.md"),
		`---\nname: leaf-empty\ndescription: leaf fixture\nallowed_subagents: []\n---\nfixture prompt\n`,
	);
	fs.writeFileSync(
		join(agentsDir, "leaf-none.md"),
		`---\nname: leaf-none\ndescription: leaf fixture\nallowed_subagents: none\n---\nfixture prompt\n`,
	);
	const { agents } = agentsModule.discoverAgents(dir, "project");
	assert.deepEqual(agents.find((a) => a.name === "leaf-empty")?.allowedSubagents, []);
	assert.deepEqual(agents.find((a) => a.name === "leaf-none")?.allowedSubagents, []);

	const childEnv = buildChildEnvironment({ allowedSubagents: [] }, 0, {});
	assert.deepEqual(readAllowedAgents(childEnv), []);

	setEnv(ALLOWED_AGENTS_ENV, childEnv[ALLOWED_AGENTS_ENV]);
	try {
		const r = await tool.execute(
			"id",
			{ agent: "scout", task: "t", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /禁止派发子代理/);
		assert.match(r.content[0].text, /拒绝: scout/);
	} finally {
		setEnv(ALLOWED_AGENTS_ENV, undefined);
	}
});
