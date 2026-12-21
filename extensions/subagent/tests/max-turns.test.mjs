/**
 * 最大 assistant 轮次测试。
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
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-max-turns-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(
	join(agentsDir, "loop.md"),
	`---\nname: loop\ndescription: turns fixture\ntools: read\nmaxTurns: 2\n---\nprompt\n`,
);

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-max-turns" },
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
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-max-turns"), { recursive: true, force: true });
});

test("超过 maxTurns 时终止并标记 turns", async () => {
	const lines = Array.from({ length: 5 }, (_, i) =>
		JSON.stringify({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: `turn-${i}` }], usage: { input: 1 }, stopReason: "stop" },
		}),
	).join("\n");
	const restore = withScript(`process.stdout.write(${JSON.stringify(lines + "\n")});`);
	try {
		const r = await tool.execute(
			"id",
			{ agent: "loop", task: "loop", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(r.isError, true);
		const result = r.details.results[0];
		assert.equal(result.failureKind, "turns");
		assert.equal(result.stopReason, "turns");
		assert.ok(result.usage.turns >= 3, `应在第 3 轮终止，实际 ${result.usage.turns}`);
		assert.match(result.errorMessage, /最大轮次/);
	} finally {
		restore();
	}
});
