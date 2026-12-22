/**
 * 模型作用域（model-scope.ts）与启动前拒绝测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
	MODEL_SCOPE_ENV,
	resolveModelScope,
	stripThinkingSuffix,
	matchesModelPattern,
	isModelAllowed,
	findDeniedModel,
} = await jiti.import(new URL("../model-scope.ts", import.meta.url).pathname);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);

test("未设置或全空白时不限制", () => {
	assert.equal(resolveModelScope({}), undefined);
	assert.equal(resolveModelScope({ [MODEL_SCOPE_ENV]: "   " }), undefined);
	assert.equal(resolveModelScope({ [MODEL_SCOPE_ENV]: " , , " }), undefined);
});

test("inherit 展开为父模型，无父模型时 fail-closed 拒绝所有模型", () => {
	assert.deepEqual(
		resolveModelScope({ [MODEL_SCOPE_ENV]: "inherit, magpie/*" }, "magpie/cloud/x"),
		["magpie/cloud/x", "magpie/*"],
	);
	const emptyScope = resolveModelScope({ [MODEL_SCOPE_ENV]: "inherit" }, undefined);
	assert.deepEqual(emptyScope, []);
	assert.equal(isModelAllowed("any/model", emptyScope), false);
});

test("thinking 后缀不影响匹配", () => {
	assert.equal(stripThinkingSuffix("p/m:high"), "p/m");
	assert.equal(stripThinkingSuffix("p/m"), "p/m");
	assert.equal(isModelAllowed("p/m:high", ["p/m"]), true);
	assert.equal(isModelAllowed("p/m", ["p/m:high"]), true);
	assert.equal(isModelAllowed("p/m:low", ["p/m:high"]), true);
});

test("glob 只把 * 当通配符且大小写不敏感", () => {
	assert.equal(matchesModelPattern("magpie/cloud/x", "magpie/*"), true);
	assert.equal(matchesModelPattern("Magpie/Cloud/X", "magpie/*"), true);
	assert.equal(matchesModelPattern("magpie/cloud/x", "magpie/cloud/y"), false);
	assert.equal(matchesModelPattern("a.b/c", "a.b/c"), true);
	assert.equal(matchesModelPattern("axb/c", "a.b/c"), false);
});

test("findDeniedModel 返回第一个越界模型", () => {
	assert.equal(findDeniedModel(["p/a", "p/b"], undefined), undefined);
	assert.equal(findDeniedModel(["p/a", "q/b"], ["p/*"]), "q/b");
	assert.equal(findDeniedModel(["p/a", "q/b"], ["p/*", "q/*"]), undefined);
});

const tools = [];
const fakeExec = async () => ({ code: 0, stdout: "", stderr: "", killed: false });
indexModule.default({
	registerTool: (tool) => tools.push(tool),
	getThinkingLevel: () => "medium",
	registerCommand: () => {},
	exec: fakeExec,
});
const tool = tools[0];

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-model-scope-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(join(agentsDir, "scout.md"), `---\nname: scout\ndescription: scope fixture\ntools: read\n---\nprompt\n`);

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-model-scope" },
};
const previousCli = process.env.PI_SUBAGENT_CLI;
const previousScope = process.env[MODEL_SCOPE_ENV];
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
	if (previousScope === undefined) delete process.env[MODEL_SCOPE_ENV];
	else process.env[MODEL_SCOPE_ENV] = previousScope;
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-model-scope"), { recursive: true, force: true });
});
const invoke = (params) =>
	tool.execute("id", { agentScope: "project", confirmProjectAgents: true, ...params }, undefined, undefined, ctx);
const successScript =
	'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"ok"}],usage:{input:1},stopReason:"stop"}}));';

test("越界模型在启动前被拒绝", async () => {
	process.env[MODEL_SCOPE_ENV] = "test/*";
	try {
		const r = await invoke({ agent: "scout", task: "t", model: "other/model" });
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /不在允许范围/);
		assert.match(r.content[0].text, /other\/model/);
	} finally {
		delete process.env[MODEL_SCOPE_ENV];
	}
});

test("允许范围内的模型正常启动", async () => {
	process.env[MODEL_SCOPE_ENV] = "inherit";
	const restore = withScript(successScript);
	try {
		const r = await invoke({ agent: "scout", task: "t" });
		assert.notEqual(r.isError, true);
		assert.match(r.content[0].text, /ok/);
	} finally {
		restore();
		delete process.env[MODEL_SCOPE_ENV];
	}
});

test("显式覆盖仍在范围内时允许", async () => {
	process.env[MODEL_SCOPE_ENV] = "test/*";
	const restore = withScript(successScript);
	try {
		const r = await invoke({ agent: "scout", task: "t", model: "test/other" });
		assert.notEqual(r.isError, true);
	} finally {
		restore();
		delete process.env[MODEL_SCOPE_ENV];
	}
});
