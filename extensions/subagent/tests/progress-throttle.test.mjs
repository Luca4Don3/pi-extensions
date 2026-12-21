/**
 * 进度更新节流测试：快速输出大量消息时，更新次数应远小于消息数，
 * 且完成时强制发送最终状态。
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
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-throttle-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(join(agentsDir, "stream.md"), `---\nname: stream\ndescription: stream fixture\ntools: read\n---\nprompt\n`);

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-throttle" },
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
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-throttle"), { recursive: true, force: true });
});

test("快速输出 60 条消息时，进度更新被节流且最终状态送达", async () => {
	const restore = withScript(
		[
			"let out='';",
			"for(let i=0;i<60;i++){out+=JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'msg-'+i}],usage:{input:1},stopReason:'stop'}})+'\\n';}",
			"process.stdout.write(out);",
		].join(""),
	);
	const updates = [];
	try {
		const r = await tool.execute(
			"id",
			{ agent: "stream", task: "stream", agentScope: "project", confirmProjectAgents: true },
			undefined,
			(partial) => updates.push(partial.content?.[0]?.text ?? ""),
			ctx,
		);
		assert.notEqual(r.isError, true);
		assert.ok(updates.length > 0, "应至少发送一次进度");
		assert.ok(updates.length < 20, `更新次数应远小于消息数，实际 ${updates.length}`);
		assert.match(updates[updates.length - 1], /msg-59/, "完成时应用最终状态刷新");
	} finally {
		restore();
	}
});
