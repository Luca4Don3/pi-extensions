/**
 * 工具集选择（tools: none / inherit / 列表）测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const agentsModule = await jiti.import(new URL("../agents.ts", import.meta.url).pathname);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);
const doctorModule = await jiti.import(new URL("../doctor.ts", import.meta.url).pathname);

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-tools-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
const writeAgent = (name, toolsLine) =>
	fs.writeFileSync(join(agentsDir, `${name}.md`), `---\nname: ${name}\ndescription: ${name} fixture\n${toolsLine}---\nprompt\n`);
writeAgent("none-tools", "tools: none\n");
writeAgent("inherit-tools", "tools: inherit\n");
writeAgent("read-only", "tools: read, grep\n");
writeAgent("default-tools", "");

test("frontmatter tools 三种语义", () => {
	const { agents } = agentsModule.discoverAgents(dir, "project");
	const find = (name) => agents.find((agent) => agent.name === name);
	assert.deepEqual(find("none-tools")?.tools, []);
	assert.equal(find("inherit-tools")?.tools, undefined);
	assert.equal(find("default-tools")?.tools, undefined);
	assert.deepEqual(find("read-only")?.tools, ["read", "grep"]);
});

test("doctor 区分 none / 继承 / 列表", () => {
	const report = doctorModule.formatDoctorReport({
		cwd: "/repo",
		agents: [
			{ name: "none-tools", description: "d", source: "user", filePath: "/x", systemPrompt: "", tools: [] },
			{ name: "default-tools", description: "d", source: "user", filePath: "/x", systemPrompt: "" },
			{ name: "read-only", description: "d", source: "user", filePath: "/x", systemPrompt: "", tools: ["read", "grep"] },
		],
		projectAgentsDir: null,
		maxConcurrency: { raw: undefined, effective: 4, active: 0, queued: 0 },
		depth: { current: 0, max: 2 },
		artifacts: { root: "/tmp/x", sessions: 0, files: 0, bytes: 0 },
	});
	assert.match(report, /none-tools \(user\) · tools=none/);
	assert.match(report, /default-tools \(user\) · tools=全部（继承宿主）/);
	assert.match(report, /read-only \(user\) · tools=read,grep/);
});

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
	sessionManager: { getSessionId: () => "test-session-tools" },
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
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-tools"), { recursive: true, force: true });
});
const invoke = (agent) =>
	tool.execute("id", { agent, task: "t", agentScope: "project", confirmProjectAgents: true }, undefined, undefined, ctx);
const argvScript =
	'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:JSON.stringify(process.argv)}],usage:{input:1},stopReason:"stop"}}));';

test("tools: none 传 --no-tools", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("none-tools");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.ok(argv.includes("--no-tools"));
		assert.equal(argv.includes("--tools"), false);
	} finally {
		restore();
	}
});

test("tools: inherit 不传工具参数", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("inherit-tools");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.equal(argv.includes("--tools"), false);
		assert.equal(argv.includes("--no-tools"), false);
	} finally {
		restore();
	}
});

test("普通列表传 --tools", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("read-only");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		const index = argv.indexOf("--tools");
		assert.ok(index >= 0);
		assert.equal(argv[index + 1], "read,grep");
	} finally {
		restore();
	}
});
