/**
 * 资源继承（上下文文件 / 技能 / 扩展）测试。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const agentsModule = await jiti.import(new URL("../agents.ts", import.meta.url).pathname);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);
const lintModule = await jiti.import(new URL("../lint.ts", import.meta.url).pathname);
const doctorModule = await jiti.import(new URL("../doctor.ts", import.meta.url).pathname);

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-resources-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
const skillsDir = join(dir, "skills");
for (const skillName of ["foo", "bar"]) {
	fs.mkdirSync(join(skillsDir, skillName), { recursive: true });
	fs.writeFileSync(join(skillsDir, skillName, "SKILL.md"), `---\nname: ${skillName}\ndescription: ${skillName} fixture\n---\n`);
}
const projectSkills = join(dir, ".pi", "skills");
fs.mkdirSync(join(projectSkills, "pdf-tools"), { recursive: true });
fs.writeFileSync(join(projectSkills, "pdf-tools", "SKILL.md"), "---\nname: pdf-tools\ndescription: pdf fixture\n---\n");
const writeAgent = (name, extra) =>
	fs.writeFileSync(join(agentsDir, `${name}.md`), `---\nname: ${name}\ndescription: ${name} fixture\n${extra}---\nprompt\n`);
writeAgent("minimal", "tools: read\ninheritContextFiles: false\nskills: inherit\nextensions: none\n");
writeAgent("default-res", "tools: read\n");
writeAgent("nested", "tools: read, subagent\nextensions: none\n");
writeAgent("fork-context", "tools: read\nforkTurns: 1\n");
writeAgent("git-status", "tools: read\ngitStatus: true\n");
writeAgent("named-skills", "tools: read\nskills: [skills/foo, skills/bar]\n");
writeAgent("named-skill-by-name", "tools: read\nskills: [pdf-tools]\n");
writeAgent("missing-skill", "tools: read\nskills: [no-such-skill]\n");
writeAgent("no-skills", "tools: read\nskills: none\n");
writeAgent("empty-skills", "tools: read\nskills: []\n");
writeAgent("comma-skills", "tools: read\nskills: skills/foo, skills/bar\n");
writeAgent("handback", "tools: read\nhandback: true\n");

test("frontmatter 解析三种资源开关", () => {
	const { agents } = agentsModule.discoverAgents(dir, "project");
	const find = (name) => agents.find((agent) => agent.name === name);
	assert.equal(find("minimal")?.inheritContextFiles, false);
	assert.equal(find("minimal")?.skills, "inherit");
	assert.equal(find("minimal")?.extensions, "none");
	assert.equal(find("default-res")?.inheritContextFiles, undefined);
	assert.equal(find("default-res")?.skills, undefined);
	assert.equal(find("default-res")?.extensions, undefined);
	assert.deepEqual(find("no-skills")?.skills, []);
	assert.deepEqual(find("empty-skills")?.skills, []);
	assert.deepEqual(find("comma-skills")?.skills, ["skills/foo", "skills/bar"]);
	assert.equal(find("handback")?.handback, true);
});

test("extensions: none + subagent 工具产生 lint 警告", () => {
	const agents = [
		{ name: "nested", description: "d", source: "user", filePath: "/x", systemPrompt: "", tools: ["read", "subagent"], extensions: "none" },
	];
	const issues = lintModule.lintAgents(agents, new Set(["read", "subagent"]));
	assert.ok(issues.some((issue) => /extensions: none 与 tools 含 subagent 冲突/.test(issue.message)));
});

test("lint 报告找不到的技能", () => {
	const issues = lintModule.lintAgents(
		[
			{
				name: "missing-skill",
				description: "d",
				source: "user",
				filePath: "/x",
				systemPrompt: "",
				skills: ["no-such-skill"],
			},
		],
		undefined,
		dir,
	);
	assert.ok(issues.some((issue) => issue.message.includes("找不到技能：no-such-skill")));
});

test("lint 报告 handback 与扩展/工具冲突", () => {
	const issues = lintModule.lintAgents([
		{ name: "hb-noext", description: "d", source: "user", filePath: "/x", systemPrompt: "", handback: true, extensions: "none" },
		{ name: "hb-notools", description: "d", source: "user", filePath: "/x", systemPrompt: "", handback: true, tools: [] },
		{ name: "hb-disallowed", description: "d", source: "user", filePath: "/x", systemPrompt: "", handback: true, disallowedTools: ["handback"] },
	]);
	assert.ok(issues.some((issue) => /handback 需要加载扩展/.test(issue.message)));
	assert.ok(issues.some((issue) => /handback 需要工具/.test(issue.message)));
	assert.ok(issues.some((issue) => /handback 被 disallowedTools 禁用/.test(issue.message)));
});

test("doctor 显示资源开关", () => {
	const report = doctorModule.formatDoctorReport({
		cwd: "/repo",
		agents: [
			{
				name: "minimal",
				description: "d",
				source: "user",
				filePath: "/x",
				systemPrompt: "",
				inheritContextFiles: false,
				skills: "inherit",
				extensions: "none",
			},
			{
				name: "no-skill",
				description: "d",
				source: "user",
				filePath: "/y",
				systemPrompt: "",
				skills: [],
			},
			{
				name: "handback-agent",
				description: "d",
				source: "user",
				filePath: "/z",
				systemPrompt: "",
				handback: true,
			},
		],
		projectAgentsDir: null,
		maxConcurrency: { raw: undefined, effective: 4, active: 0, queued: 0 },
		depth: { current: 0, max: 2 },
		artifacts: { root: "/tmp/x", sessions: 0, files: 0, bytes: 0 },
	});
	assert.match(report, /context=none/);
	assert.match(report, /skills=inherit/);
	assert.match(report, /skills=none/);
	assert.match(report, /handback=on/);
	assert.match(report, /extensions=none/);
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
	sessionManager: {
		getSessionId: () => "test-session-resources",
		buildContextEntries: () => [
			{ type: "message", message: { role: "user", content: "PARENT_CONTEXT_MARKER" } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "ack" }] } },
		],
	},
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
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-resources"), { recursive: true, force: true });
});
const invoke = (agent, extra = {}) =>
	tool.execute(
		"id",
		{ agent, task: "t", agentScope: "project", confirmProjectAgents: true, ...extra },
		undefined,
		undefined,
		ctx,
	);
const promptScript =
	'const fs=require("fs");const i=process.argv.indexOf("--append-system-prompt");const p=fs.readFileSync(process.argv[i+1],"utf8");const text=p.includes("PARENT_CONTEXT_MARKER")?"fork-ok":"fork-missing";console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text}],usage:{input:1},stopReason:"stop"}}));';
const argvScript =
	'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:JSON.stringify(process.argv)}],usage:{input:1},stopReason:"stop"}}));';

test("minimal：关闭上下文与扩展，继承技能", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("minimal");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.ok(argv.includes("--no-context-files"));
		assert.equal(argv.includes("--no-skills"), false);
		assert.ok(argv.includes("--no-extensions"));
	} finally {
		restore();
	}
});

test("默认：不加载技能，继承上下文与扩展", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("default-res");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.ok(argv.includes("--no-skills"));
		assert.equal(argv.includes("--no-context-files"), false);
		assert.equal(argv.includes("--no-extensions"), false);
	} finally {
		restore();
	}
});

test("嵌套角色：忽略 extensions: none 以保留 subagent 扩展", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("nested");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.equal(argv.includes("--no-extensions"), false);
		assert.ok(argv.includes("--no-skills"));
	} finally {
		restore();
	}
});

test("forkTurns 将父会话上下文注入系统提示", async () => {
	const restore = withScript(promptScript);
	try {
		const r = await invoke("fork-context");
		assert.match(r.content[0].text, /fork-ok/);
	} finally {
		restore();
	}
});

test("调用参数 forkTurns: 0 覆盖 agent 默认值", async () => {
	const restore = withScript(promptScript);
	try {
		const r = await invoke("fork-context", { forkTurns: 0 });
		assert.match(r.content[0].text, /fork-missing/);
	} finally {
		restore();
	}
});

test("gitStatus 将当前仓库快照注入系统提示", async () => {
	execFileSync("git", ["init", "-q"], { cwd: dir });
	const restore = withScript(
		'const fs=require("fs");const i=process.argv.indexOf("--append-system-prompt");const p=fs.readFileSync(process.argv[i+1],"utf8");const text=p.includes("## Git status")?"git-ok":"git-missing";console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text}],usage:{input:1},stopReason:"stop"}}));',
	);
	try {
		const r = await invoke("git-status");
		assert.match(r.content[0].text, /git-ok/);
	} finally {
		restore();
	}
});

test("skills 数组预加载指定技能路径", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("named-skills");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		assert.ok(argv.includes("--no-skills"));
		const skillIndexes = argv.map((arg, index) => (arg === "--skill" ? index : -1)).filter((index) => index >= 0);
		assert.equal(skillIndexes.length, 2);
		assert.equal(argv[skillIndexes[0] + 1], join(dir, "skills/foo"));
		assert.equal(argv[skillIndexes[1] + 1], join(dir, "skills/bar"));
	} finally {
		restore();
	}
});

test("skills 数组按名称解析项目技能目录", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("named-skill-by-name");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		const index = argv.indexOf("--skill");
		assert.ok(index >= 0);
		assert.equal(argv[index + 1], join(dir, ".pi", "skills", "pdf-tools"));
	} finally {
		restore();
	}
});

test("skills: none 与空数组显式不加载", async () => {
	const restore = withScript(argvScript);
	try {
		for (const name of ["no-skills", "empty-skills"]) {
			const r = await invoke(name);
			const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
			assert.ok(argv.includes("--no-skills"));
			assert.equal(argv.includes("--skill"), false);
		}
	} finally {
		restore();
	}
});

test("skills 字符串按逗号拆分", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("comma-skills");
		const argv = JSON.parse(r.details.results[0].messages[0].content[0].text);
		const skills = argv.filter((arg, index) => argv[index - 1] === "--skill");
		assert.deepEqual(skills, [join(dir, "skills/foo"), join(dir, "skills/bar")]);
	} finally {
		restore();
	}
});

const handbackScript =
	'const fs=require("fs");fs.writeFileSync(process.env.TEST_CLI_INFO,JSON.stringify({argv:process.argv,env:process.env.PI_SUBAGENT_HANDBACK}));console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"toolCall",name:"handback",arguments:{summary:"handback done",status:"done"}},{type:"text",text:"fallback text"}],usage:{input:1},stopReason:"stop"}}));';

test("handback: true 注入工具、传递环境标记并优先使用 summary", async () => {
	const infoPath = join(dir, "handback-info.json");
	const previousInfo = process.env.TEST_CLI_INFO;
	process.env.TEST_CLI_INFO = infoPath;
	const restore = withScript(handbackScript);
	try {
		const r = await invoke("handback");
		assert.notEqual(r.isError, true);
		assert.match(r.content[0].text, /handback done/);
		assert.equal(r.details.results[0].handback?.status, "done");
		const info = JSON.parse(fs.readFileSync(infoPath, "utf8"));
		assert.equal(info.env, "1");
		assert.ok(info.argv.includes("--tools"));
		assert.ok(info.argv.some((arg) => arg.split(",").includes("handback")));
	} finally {
		restore();
		if (previousInfo === undefined) delete process.env.TEST_CLI_INFO;
		else process.env.TEST_CLI_INFO = previousInfo;
	}
});

test("handback: true 未调用 handback 时判失败", async () => {
	const restore = withScript(argvScript);
	try {
		const r = await invoke("handback");
		assert.equal(r.isError, true);
		assert.equal(r.details.results[0].failureKind, "handback");
		assert.match(r.content[0].text, /handback/);
	} finally {
		restore();
	}
});

test("找不到技能时启动前拒绝并给出原因", async () => {
	const r = await invoke("missing-skill");
	assert.equal(r.isError, true);
	const result = r.details.results[0];
	assert.equal(result.failureKind, "runtime");
	assert.match(result.errorMessage, /找不到技能：no-such-skill/);
});
