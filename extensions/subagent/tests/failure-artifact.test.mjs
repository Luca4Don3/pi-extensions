/**
 * 失败分类与结果落盘的集成测试。
 *
 * 用本地 fake 子进程驱动真实工具执行，不调用模型、不依赖凭据。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const tools = [];
(await jiti.import(new URL("../index.ts", import.meta.url).pathname)).default({
	registerTool: (tool) => tools.push(tool),
	getThinkingLevel: () => "medium",
	registerCommand: () => {},
});
const tool = tools[0];

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-failure-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
for (const name of ["empty", "sleeper", "model-error", "big", "chain-slow"]) {
	fs.writeFileSync(
		join(agentsDir, `${name}.md`),
		`---\nname: ${name}\ndescription: offline failure fixture\ntools: read\n---\nfixture prompt\n`,
	);
}

const SESSION_ID = "test-session-failure-artifact";
const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => SESSION_ID },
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
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", SESSION_ID), { recursive: true, force: true });
});

const invoke = (params) =>
	tool.execute("id", { agentScope: "project", confirmProjectAgents: true, ...params }, undefined, undefined, ctx);

test("正常退出但无输出：failureKind=empty", async () => {
	const restore = withScript("process.exit(0);");
	try {
		const r = await invoke({ agent: "empty", task: "empty output" });
		assert.equal(r.isError, true);
		assert.equal(r.details.results[0].stopReason, "empty");
		assert.equal(r.details.results[0].failureKind, "empty");
		assert.match(r.content[0].text, /子代理未返回任何文本输出/);
	} finally {
		restore();
	}
});

test("模型返回 error：failureKind=model", async () => {
	const restore = withScript(
		'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[],usage:{input:1},stopReason:"error",errorMessage:"模型失败"}}));',
	);
	try {
		const r = await invoke({ agent: "model-error", task: "model error" });
		assert.equal(r.isError, true);
		assert.equal(r.details.results[0].failureKind, "model");
		assert.match(r.content[0].text, /Agent model/);
		assert.match(r.content[0].text, /模型失败/);
	} finally {
		restore();
	}
});

test("超时：failureKind=timeout 且退出码为 124", async () => {
	const restore = withScript("setInterval(() => {}, 1000);");
	try {
		const r = await invoke({ agent: "sleeper", task: "sleep", timeoutMs: 1000 });
		assert.equal(r.isError, true);
		assert.equal(r.details.results[0].failureKind, "timeout");
		assert.equal(r.details.results[0].exitCode, 124);
		assert.match(r.content[0].text, /Agent timeout/);
	} finally {
		restore();
	}
});

test("链式总时限：第二步按剩余预算终止", async () => {
	const restore = withScript(
		'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"ok"}],usage:{input:1},stopReason:"stop"}})); setTimeout(() => process.exit(0), 700);',
	);
	try {
		const r = await invoke({
			chain: [
				{ agent: "chain-slow", task: "one" },
				{ agent: "chain-slow", task: "two" },
			],
			chainTimeoutMs: 1000,
		});
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /Chain stopped at step 2/);
		assert.equal(r.details.results[1].failureKind, "timeout");
	} finally {
		restore();
	}
});

test("大输出落盘并返回路径与摘要", async () => {
	const restore = withScript(
		'const text = "x".repeat(25000); console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text}],usage:{input:1,output:1},stopReason:"stop"}}));',
	);
	try {
		const r = await invoke({ agent: "big", task: "big output" });
		assert.notEqual(r.isError, true);
		const result = r.details.results[0];
		assert.ok(result.artifactPath, "应记录 artifactPath");
		assert.equal(result.artifactTruncated, false);
		assert.ok(fs.readFileSync(result.artifactPath, "utf8").includes("x".repeat(25000)));
		assert.match(r.content[0].text, /完整输出已保存/);
	} finally {
		restore();
	}
});

test("失败但有大输出时也落盘，并标记 failed 状态", async () => {
	const restore = withScript(
		'const text = "y".repeat(25000); console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text}],usage:{input:1},stopReason:"error",errorMessage:"boom"}}));',
	);
	try {
		const r = await invoke({ agent: "big", task: "big failure" });
		assert.equal(r.isError, true);
		const result = r.details.results[0];
		assert.equal(result.failureKind, "model");
		assert.ok(result.artifactPath, "失败结果也应记录 artifactPath");
		const content = fs.readFileSync(result.artifactPath, "utf8");
		assert.match(content, /- status: failed \(model\)/);
		assert.match(r.content[0].text, /完整输出已保存/);
	} finally {
		restore();
	}
});
