/**
 * 启动前模型校验（model-check.ts）与 agent model 生效测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { checkModel } = await jiti.import(new URL("../model-check.ts", import.meta.url).pathname);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);

const candidates = [
	{ provider: "test", id: "offline" },
	{ provider: "test", id: "other" },
	{ provider: "magpie", id: "offline" },
	{ provider: "anthropic", id: "claude-sonnet-4" },
];

test("精确 provider/id 通过，大小写不敏感", () => {
	assert.equal(checkModel("test/offline", candidates).ok, true);
	assert.equal(checkModel("TEST/Offline", candidates).ok, true);
	assert.equal(checkModel("test/offline:high", candidates).ok, true);
});

test("唯一裸 id 通过，歧义裸 id 要求 provider/id", () => {
	assert.equal(checkModel("other", candidates).ok, true);
	const ambiguous = checkModel("offline", candidates);
	assert.equal(ambiguous.ok, false);
	assert.match(ambiguous.message, /多个 provider/);
	assert.deepEqual(ambiguous.suggestions, ["test/offline", "magpie/offline"]);
});

test("未知模型给出相近候选", () => {
	const result = checkModel("test/offlin", candidates);
	assert.equal(result.ok, false);
	assert.match(result.message, /未知模型/);
	assert.ok(result.suggestions.includes("test/offline"));
});

test("空 registry 不阻断", () => {
	assert.equal(checkModel("anything/unknown", []).ok, true);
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
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-model-check-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(join(agentsDir, "scout.md"), `---\nname: scout\ndescription: plain\ntools: read\n---\nprompt\n`);
fs.writeFileSync(
	join(agentsDir, "pinned.md"),
	`---\nname: pinned\ndescription: pinned\ntools: read\nmodel: test/offline\n---\nprompt\n`,
);
fs.writeFileSync(
	join(agentsDir, "inherited.md"),
	`---\nname: inherited\ndescription: inherit\ntools: read\nmodel: inherit\n---\nprompt\n`,
);

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-model-check" },
	modelRegistry: { getAll: () => candidates.map((c) => ({ provider: c.provider, id: c.id })) },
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
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-model-check"), { recursive: true, force: true });
});
const invoke = (params) =>
	tool.execute("id", { agentScope: "project", confirmProjectAgents: true, ...params }, undefined, undefined, ctx);
const modelEcho =
	'const i=process.argv.indexOf("--model");const m=i>=0?process.argv[i+1]:"none";console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"model:"+m}],usage:{input:1},stopReason:"stop"}}));';

test("未知模型在启动前被拒绝", async () => {
	const restore = withScript(modelEcho);
	try {
		const r = await invoke({ agent: "scout", task: "t", model: "test/offlin" });
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /未知模型 test\/offlin/);
		assert.match(r.content[0].text, /相近候选/);
	} finally {
		restore();
	}
});

test("agent frontmatter model 生效", async () => {
	const restore = withScript(modelEcho);
	try {
		const r = await invoke({ agent: "pinned", task: "t" });
		assert.notEqual(r.isError, true);
		assert.match(r.content[0].text, /model:test\/offline/);
	} finally {
		restore();
	}
});

test("model: inherit 展开为父模型", async () => {
	const restore = withScript(modelEcho);
	try {
		const r = await invoke({ agent: "inherited", task: "t" });
		assert.notEqual(r.isError, true);
		assert.match(r.content[0].text, /model:test\/offline/);
	} finally {
		restore();
	}
});
