/**
 * 链式命名输出（chain.ts）与 `{steps.id}` 集成测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { validateChainSteps, renderChainTask } = await jiti.import(
	new URL("../chain.ts", import.meta.url).pathname,
);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);

test("渲染 {previous} 与 {steps.id}", () => {
	const steps = new Map([
		["review", "审查结论"],
		["tests", "测试结论"],
	]);
	assert.equal(renderChainTask("A {previous}", "上一步", steps), "A 上一步");
	assert.equal(renderChainTask("{steps.review} / {steps.tests}", "", steps), "审查结论 / 测试结论");
	assert.equal(renderChainTask("{steps.missing}", "", steps), "{steps.missing}");
});

test("校验重复、非法与未知引用", () => {
	assert.equal(validateChainSteps([{ task: "a" }]), undefined);
	assert.equal(validateChainSteps([{ id: "x", task: "a" }, { id: "x", task: "b" }]), "链式步骤 id 重复：x");
	assert.equal(validateChainSteps([{ id: "bad id", task: "a" }]), "链式步骤 id 只能包含字母、数字、下划线、点和短横线：bad id");
	assert.equal(validateChainSteps([{ id: "", task: "a" }]), "链式步骤的 id 不能为空。");
	assert.equal(
		validateChainSteps([{ task: "{steps.nope}" }]),
		"链式步骤引用了不存在的 id：{steps.nope}",
	);
	assert.equal(
		validateChainSteps([{ id: "one", task: "a" }, { task: "{steps.one}" }]),
		undefined,
	);
});

const tools = [];
indexModule.default({ registerTool: (tool) => tools.push(tool), getThinkingLevel: () => "medium", registerCommand: () => {} });
const tool = tools[0];

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-chain-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(join(agentsDir, "echo.md"), `---\nname: echo\ndescription: echo\ntools: read\n---\nprompt\n`);

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-chain" },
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
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-chain"), { recursive: true, force: true });
});
const invoke = (params) =>
	tool.execute("id", { agentScope: "project", confirmProjectAgents: true, ...params }, undefined, undefined, ctx);

test("链式步骤可通过 {steps.id} 引用任意前置输出", async () => {
	const restore = withScript(
		'let input="";process.stdin.on("data",(d)=>input+=d);process.stdin.on("end",()=>{console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"got:"+input}],usage:{input:1},stopReason:"stop"}}));});',
	);
	try {
		const r = await invoke({
			chain: [
				{ id: "first", agent: "echo", task: "alpha" },
				{ id: "second", agent: "echo", task: "beta" },
				{ agent: "echo", task: "third {steps.first} {steps.second}" },
			],
		});
		assert.notEqual(r.isError, true);
		assert.match(r.content[0].text, /got:.*alpha/);
		assert.match(r.content[0].text, /got:.*beta/);
	} finally {
		restore();
	}
});

test("重复 id 在启动前被拒绝", async () => {
	const r = await invoke({
		chain: [
			{ id: "dup", agent: "echo", task: "a" },
			{ id: "dup", agent: "echo", task: "b" },
		],
	});
	assert.equal(r.isError, true);
	assert.match(r.content[0].text, /id 重复/);
});
