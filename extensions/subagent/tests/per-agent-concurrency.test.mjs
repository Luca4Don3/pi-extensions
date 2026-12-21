/**
 * per-agent 并发配额测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);

const tools = [];
indexModule.default({
	registerTool: (tool) => tools.push(tool),
	getThinkingLevel: () => "medium",
	registerCommand: () => {},
	exec: async () => ({ code: 0, stdout: "", stderr: "", killed: false }),
});
const tool = tools[0];

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-per-agent-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(
	join(agentsDir, "limited.md"),
	`---\nname: limited\ndescription: limited\nmaxConcurrency: 1\ntools: read\n---\nprompt\n`,
);
fs.writeFileSync(join(agentsDir, "unlimited.md"), `---\nname: unlimited\ndescription: unlimited\ntools: read\n---\nprompt\n`);

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-per-agent" },
};
function withScript(code) {
	const script = join(dir, `child-${Math.random().toString(36).slice(2)}.cjs`);
	fs.writeFileSync(script, code);
	const previous = process.env.PI_SUBAGENT_CLI;
	process.env.PI_SUBAGENT_CLI = script;
	return () => {
		if (previous === undefined) delete process.env.PI_SUBAGENT_CLI;
		else process.env.PI_SUBAGENT_CLI = previous;
	};
}
after(() => {
	delete process.env.PI_SUBAGENT_CLI;
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-per-agent"), { recursive: true, force: true });
});
const invoke = (agent) =>
	tool.execute("id", { agent, task: "t", agentScope: "project", confirmProjectAgents: true }, undefined, undefined, ctx);
const sleepScript =
	'setTimeout(()=>{console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"ok"}],usage:{input:1},stopReason:"stop"}}));process.exit(0);},300);';

test("maxConcurrency 限制同 agent 并发", async () => {
	const restore = withScript(sleepScript);
	try {
		const started = Date.now();
		await Promise.all([invoke("limited"), invoke("limited")]);
		const elapsed = Date.now() - started;
		assert.ok(elapsed >= 550, `两个任务应串行，实际 ${elapsed}ms`);
	} finally {
		restore();
	}
});

test("未设置 maxConcurrency 时同 agent 可并行", async () => {
	const restore = withScript(sleepScript);
	try {
		const started = Date.now();
		await Promise.all([invoke("unlimited"), invoke("unlimited")]);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 550, `两个任务应并行，实际 ${elapsed}ms`);
	} finally {
		restore();
	}
});
