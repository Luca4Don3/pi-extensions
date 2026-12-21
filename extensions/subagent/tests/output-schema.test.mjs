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
const { validateAgainstSchema, loadOutputSchema } = await jiti.import(
	new URL("../output-schema.ts", import.meta.url).pathname,
);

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
fs.writeFileSync(
	join(dir, "schema.json"),
	JSON.stringify({
		type: "object",
		required: ["ok"],
		properties: { ok: { type: "boolean" } },
		additionalProperties: false,
	}),
);
fs.writeFileSync(
	join(agentsDir, "schema-out.md"),
	`---\nname: schema-out\ndescription: schema fixture\ntools: read\noutputSchema: schema.json\n---\nprompt\n`,
);

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-schema" },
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

test("JSON Schema 子集校验", () => {
	const schema = {
		type: "object",
		required: ["ok"],
		properties: { ok: { type: "boolean" }, items: { type: "array", items: { type: "string" } } },
		additionalProperties: false,
	};
	assert.deepEqual(validateAgainstSchema({ ok: true }, schema), []);
	assert.match(validateAgainstSchema({ ok: "yes" }, schema).join(";"), /期望 boolean/);
	assert.match(validateAgainstSchema({}, schema).join(";"), /缺少必填字段 ok/);
	assert.match(validateAgainstSchema({ ok: true, extra: 1 }, schema).join(";"), /不允许的字段 extra/);
	assert.match(validateAgainstSchema({ ok: true, items: [1] }, schema).join(";"), /items\[0\]/);
});

test("loadOutputSchema 支持内联与文件路径并拒绝越界", async () => {
	assert.deepEqual(await loadOutputSchema('{"type":"object"}', "/tmp"), { type: "object" });
	await assert.rejects(loadOutputSchema("../outside.json", "/tmp"), /工作目录内/);
	const root = fs.mkdtempSync(join(tmpdir(), "pi-schema-link-"));
	const outside = fs.mkdtempSync(join(tmpdir(), "pi-schema-outside-"));
	try {
		fs.writeFileSync(join(outside, "schema.json"), "{}");
		try {
			fs.symlinkSync(join(outside, "schema.json"), join(root, "link.json"));
			await assert.rejects(loadOutputSchema("link.json", root), /工作目录内/);
		} catch {
			// symlink 不可用时跳过。
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	}
});

test("outputSchema 通过时保留 structuredOutput", async () => {
	const restore = withScript(
		'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:JSON.stringify({ok:true})}],usage:{input:1},stopReason:"stop"}}));',
	);
	try {
		const r = await tool.execute(
			"id",
			{ agent: "schema-out", task: "json", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual(r.isError, true);
		assert.deepEqual(r.details.results[0].structuredOutput, { ok: true });
	} finally {
		restore();
	}
});

test("outputSchema 不通过时标记 schema", async () => {
	const restore = withScript(
		'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:JSON.stringify({ok:"yes"})}],usage:{input:1},stopReason:"stop"}}));',
	);
	try {
		const r = await tool.execute(
			"id",
			{ agent: "schema-out", task: "json", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(r.isError, true);
		assert.equal(r.details.results[0].failureKind, "schema");
		assert.match(r.content[0].text, /outputSchema/);
	} finally {
		restore();
	}
});
