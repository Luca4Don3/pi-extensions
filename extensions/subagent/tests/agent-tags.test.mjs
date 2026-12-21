/**
 * agentTags 选择逻辑测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { findUniqueAgentByTags, discoverAgents } = await jiti.import(
	new URL("../agents.ts", import.meta.url).pathname,
);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);

const agents = [
	{ name: "scout", tags: ["recon", "read-only"] },
	{ name: "planner", tags: ["recon", "plan"] },
	{ name: "worker", tags: ["implement"] },
];

test("所有标签匹配且唯一时选中", () => {
	assert.equal(findUniqueAgentByTags(agents, ["RECON", "read-only"]).agent?.name, "scout");
	assert.equal(findUniqueAgentByTags(agents, [" implement "]).agent?.name, "worker");
});

test("多个匹配要求改用名称", () => {
	const result = findUniqueAgentByTags(agents, ["recon"]);
	assert.equal(result.agent, undefined);
	assert.match(result.error, /匹配多个/);
});

test("无匹配时列出可用标签", () => {
	const result = findUniqueAgentByTags(agents, ["nope"]);
	assert.equal(result.agent, undefined);
	assert.match(result.error, /可用标签/);
});

test("空标签拒绝", () => {
	assert.match(findUniqueAgentByTags(agents, []).error, /不能为空/);
});

test("内置角色带能力标签", () => {
	const result = discoverAgents("/tmp", "project");
	const scout = result.agents.find((agent) => agent.name === "scout" && agent.source === "builtin");
	assert.deepEqual(scout.tags, ["recon", "read-only", "explore"]);
});

test("parallel 与 chain 的每个步骤都支持 agentTags", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agent-tags-runner-"));
	const agentsDir = path.join(dir, ".pi", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentsDir, "alpha.md"),
		"---\nname: alpha\ndescription: alpha\ntools: read\ntags: alpha-tag\n---\nprompt\n",
	);
	fs.writeFileSync(
		path.join(agentsDir, "beta.md"),
		"---\nname: beta\ndescription: beta\ntools: read\ntags: beta-tag\n---\nprompt\n",
	);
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
		sessionManager: { getSessionId: () => "test-session-agent-tags" },
	};
	const previousCli = process.env.PI_SUBAGENT_CLI;
	const script = path.join(dir, "child.cjs");
	fs.writeFileSync(
		script,
		'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"ok"}],usage:{input:1},stopReason:"stop"}}));',
	);
	process.env.PI_SUBAGENT_CLI = script;
	try {
		const tasks = await tool.execute(
			"id",
			{
				tasks: [
					{ agentTags: ["alpha-tag"], task: "a" },
					{ agentTags: ["beta-tag"], task: "b" },
				],
				agentScope: "project",
				confirmProjectAgents: true,
			},
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual(tasks.isError, true);
		assert.deepEqual(tasks.details.results.map((result) => result.agent), ["alpha", "beta"]);

		const chain = await tool.execute(
			"id",
			{ chain: [{ agentTags: ["alpha-tag"], task: "a" }], agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual(chain.isError, true);
		assert.equal(chain.details.results[0].agent, "alpha");
	} finally {
		process.env.PI_SUBAGENT_CLI = previousCli ?? "";
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(path.join(os.tmpdir(), "pi-subagent-outputs", "test-session-agent-tags"), { recursive: true, force: true });
	}
});
