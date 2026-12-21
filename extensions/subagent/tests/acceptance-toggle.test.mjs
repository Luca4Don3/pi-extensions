/**
 * acceptance 调用级开关测试：默认不可关闭，只有宿主授权后 acceptance:false 才生效。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);
const { SKIP_ACCEPTANCE_ENV } = indexModule;

const tools = [];
indexModule.default({
	registerTool: (tool) => tools.push(tool),
	getThinkingLevel: () => "medium",
	registerCommand: () => {},
	exec: async () => ({ code: 3, stdout: "", stderr: "verify failed", killed: false }),
});
const tool = tools[0];

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-acceptance-toggle-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(
	join(agentsDir, "verify-fail.md"),
	`---\nname: verify-fail\ndescription: toggle fixture\ntools: read\nverify: sh -c "exit 3"\n---\nprompt\n`,
);

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-acceptance-toggle" },
};
const previousCli = process.env.PI_SUBAGENT_CLI;
const previousEnv = process.env[SKIP_ACCEPTANCE_ENV];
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
	if (previousEnv === undefined) delete process.env[SKIP_ACCEPTANCE_ENV];
	else process.env[SKIP_ACCEPTANCE_ENV] = previousEnv;
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-acceptance-toggle"), { recursive: true, force: true });
});
const invoke = (acceptance) =>
	tool.execute(
		"id",
		{ agent: "verify-fail", task: "t", agentScope: "project", confirmProjectAgents: true, ...(acceptance === undefined ? {} : { acceptance }) },
		undefined,
		undefined,
		ctx,
	);
const successScript =
	'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"ok"}],usage:{input:1},stopReason:"stop"}}));';

test("默认无法关闭验收", async () => {
	delete process.env[SKIP_ACCEPTANCE_ENV];
	const restore = withScript(successScript);
	try {
		const r = await invoke(false);
		assert.equal(r.isError, true);
		assert.equal(r.details.results[0].failureKind, "acceptance");
	} finally {
		restore();
	}
});

test("宿主授权后 acceptance:false 可跳过", async () => {
	process.env[SKIP_ACCEPTANCE_ENV] = "true";
	const restore = withScript(successScript);
	try {
		const r = await invoke(false);
		assert.notEqual(r.isError, true);
		assert.equal(r.details.results[0].acceptance, undefined);
	} finally {
		restore();
		delete process.env[SKIP_ACCEPTANCE_ENV];
	}
});

test("授权后未显式传 false 仍执行验收", async () => {
	process.env[SKIP_ACCEPTANCE_ENV] = "true";
	const restore = withScript(successScript);
	try {
		const r = await invoke(undefined);
		assert.equal(r.isError, true);
		assert.equal(r.details.results[0].failureKind, "acceptance");
	} finally {
		restore();
		delete process.env[SKIP_ACCEPTANCE_ENV];
	}
});
