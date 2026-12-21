/**
 * agent 级默认超时与调用级覆盖测试。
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
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-agent-timeout-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
for (const name of ["slow", "override"]) {
	fs.writeFileSync(
		join(agentsDir, `${name}.md`),
		`---\nname: ${name}\ndescription: timeout fixture\ntools: read\ntimeoutMs: 1000\n---\nprompt\n`,
	);
}

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-agent-timeout" },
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
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-agent-timeout"), { recursive: true, force: true });
});

const slowScript =
	'setTimeout(()=>{console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"done"}],usage:{input:1},stopReason:"stop"}}));process.exit(0);},2000);';

test("agent frontmatter 的 timeoutMs 生效", async () => {
	const restore = withScript(slowScript);
	try {
		const started = Date.now();
		const r = await tool.execute(
			"id",
			{ agent: "slow", task: "slow", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			ctx,
		);
		const elapsed = Date.now() - started;
		assert.equal(r.isError, true);
		assert.equal(r.details.results[0].failureKind, "timeout");
		assert.ok(elapsed < 1900, `应在 agent 默认超时附近结束，实际 ${elapsed}ms`);
	} finally {
		restore();
	}
});

test("调用级 timeoutMs 覆盖 agent 默认值", async () => {
	const restore = withScript(slowScript);
	try {
		const r = await tool.execute(
			"id",
			{ agent: "override", task: "longer", agentScope: "project", confirmProjectAgents: true, timeoutMs: 4000 },
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual(r.isError, true);
		assert.match(r.content[0].text, /done/);
	} finally {
		restore();
	}
});
