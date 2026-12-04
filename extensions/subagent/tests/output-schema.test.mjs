/**
 * output: json 校验测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);
const { parseStructuredOutput } = indexModule;

test("parseStructuredOutput 接受裸 JSON 与围栏 JSON", () => {
	assert.deepEqual(parseStructuredOutput('{"ok":true}'), { ok: true });
	assert.deepEqual(parseStructuredOutput('```json\n{"ok":true}\n```'), { ok: true });
	assert.deepEqual(parseStructuredOutput('```\n{"ok":false}\n```'), { ok: false });
	assert.throws(() => parseStructuredOutput("not json"), /无法解析/);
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
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-schema-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(join(agentsDir, "json-out.md"), `---\nname: json-out\ndescription: schema fixture\ntools: read\noutput: json\n---\nprompt\n`);

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-schema" },
};
const previousArgv1 = process.argv[1];
function withScript(code) {
	const script = join(dir, `child-${Math.random().toString(36).slice(2)}.cjs`);
	fs.writeFileSync(script, code);
	process.argv[1] = script;
	return () => {
		process.argv[1] = previousArgv1;
	};
}
after(() => {
	process.argv[1] = previousArgv1;
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-schema"), { recursive: true, force: true });
});
const invoke = () =>
	tool.execute("id", { agent: "json-out", task: "json", agentScope: "project", confirmProjectAgents: true }, undefined, undefined, ctx);

test("合法 JSON 通过并保留 structuredOutput", async () => {
	const restore = withScript(
		'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"{\\"ok\\":true}"}],usage:{input:1},stopReason:"stop"}}));',
	);
	try {
		const r = await invoke();
		assert.notEqual(r.isError, true);
		assert.deepEqual(r.details.results[0].structuredOutput, { ok: true });
	} finally {
		restore();
	}
});

test("非法 JSON 标记 failureKind=schema", async () => {
	const restore = withScript(
		'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"not json"}],usage:{input:1},stopReason:"stop"}}));',
	);
	try {
		const r = await invoke();
		assert.equal(r.isError, true);
		assert.equal(r.details.results[0].failureKind, "schema");
		assert.match(r.content[0].text, /schema/);
	} finally {
		restore();
	}
});
