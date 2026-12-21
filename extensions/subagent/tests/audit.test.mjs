/**
 * 运行审计 JSONL 测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);
const { artifactRoot } = await jiti.import(new URL("../artifact.ts", import.meta.url).pathname);

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-audit-"));
const artifactDir = join(dir, "artifacts");
const previousArtifactDir = process.env.PI_SUBAGENT_ARTIFACT_DIR;
process.env.PI_SUBAGENT_ARTIFACT_DIR = artifactDir;
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(join(agentsDir, "audit.md"), `---\nname: audit\ndescription: audit fixture\n---\nprompt\n`);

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
	sessionManager: { getSessionId: () => "test-session-audit" },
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
	if (previousArtifactDir === undefined) delete process.env.PI_SUBAGENT_ARTIFACT_DIR;
	else process.env.PI_SUBAGENT_ARTIFACT_DIR = previousArtifactDir;
	fs.rmSync(dir, { recursive: true, force: true });
});

test("任务结束后写入 runs.jsonl", async () => {
	const restore = withScript(
		'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"ok"}],usage:{input:4,output:5,cacheRead:6,cacheWrite:7,cost:{total:0.01}},stopReason:"stop"}}));',
	);
	try {
		const r = await tool.execute(
			"id",
			{ agent: "audit", task: "audit task", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual(r.isError, true);
		const file = join(artifactDir, "test-session-audit", "runs.jsonl");
		assert.ok(fs.existsSync(file), "应生成 runs.jsonl");
		const records = fs
			.readFileSync(file, "utf8")
			.split("\n")
			.filter(Boolean)
			.map(JSON.parse);
		assert.equal(records.length, 1);
		const record = records[0];
		assert.equal(record.agent, "audit");
		assert.equal(record.exitCode, 0);
		assert.equal(record.tokens, 22);
		assert.ok(Math.abs(record.costUsd - 0.01) < 1e-9);
		assert.ok(typeof record.durationMs === "number");
		assert.equal(record.failureKind, undefined);
		assert.ok(fs.existsSync(artifactRoot()));
	} finally {
		restore();
	}
});
