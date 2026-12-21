import assert from "node:assert/strict";
import fs from "node:fs";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

// Use a real local child process, never a model or the user's Pi credentials.
const jiti = createJiti(import.meta.url);
const tools = [];
(await jiti.import(new URL("../index.ts", import.meta.url).pathname)).default({
	registerTool: (tool) => tools.push(tool),
	getThinkingLevel: () => "medium",
	registerCommand: () => {},
});
const tool = tools[0];
fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-output-policy-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
for (const [name, limit] of [["short", 1200], ["long", 1500], ["default", undefined]]) {
	const config = limit === undefined ? "" : "maxOutputChars: " + limit + "\n";
	fs.writeFileSync(join(agentsDir, name + ".md"),
		"---\nname: " + name + "\ndescription: offline budget fixture\ntools: read\n" + config + "---\nfixture prompt\n");
}
const script = join(dir, "inspect-prompt.cjs");
fs.writeFileSync(script, [
	"const fs = require('node:fs');",
	"let input = '';",
	"process.stdin.on('data', (chunk) => { input += chunk; });",
	"process.stdin.on('end', () => {",
	"const promptPath = process.argv[process.argv.indexOf('--append-system-prompt') + 1];",
	"const prompt = fs.readFileSync(promptPath, 'utf8');",
	"const match = prompt.match(/Target: (\\d+) characters/);",
	"if (!match) throw new Error('Missing output policy budget');",
	"const budget = Number(match[1]);",
	"const task = input;",
	"const previous = task.includes('PREVIOUS:') ? JSON.parse(task.split('PREVIOUS:')[1]) : null;",
	"const text = task.includes('oversize') ? 'budget=' + budget + ':' + 'x'.repeat(budget + 100) : JSON.stringify({budget, previousBudget: previous?.budget ?? null});",
	"console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text}],usage:{input:1,output:1},stopReason:'stop'}}));",
	"});",
].join("\n"));
const previousCli = process.env.PI_SUBAGENT_CLI;
const previousTrust = process.env.PI_SUBAGENT_TRUST_PROJECT_AGENTS;
process.env.PI_SUBAGENT_CLI = script;
delete process.env.PI_SUBAGENT_TRUST_PROJECT_AGENTS;
after(() => {
	process.env.PI_SUBAGENT_CLI = previousCli ?? "";
	if (previousTrust === undefined) delete process.env.PI_SUBAGENT_TRUST_PROJECT_AGENTS;
	else process.env.PI_SUBAGENT_TRUST_PROJECT_AGENTS = previousTrust;
	// 每个用例都会 spawn 子进程，fixture 目录必须回收，否则本地反复跑测试会一直增长。
	fs.rmSync(dir, { recursive: true, force: true });
});
const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
};
const textOf = (result) => result.messages.at(-1).content.map((block) => block.text ?? "").join("");
const invoke = (params) => tool.execute("budget-test", {
	agentScope: "project", confirmProjectAgents: true, ...params,
}, undefined, undefined, ctx);

const scenarios = [
	{ name: "single honors role budget", params: { agent: "short", task: "inspect" }, budgets: [1200] },
	{ name: "single honors request over role", params: { agent: "short", task: "inspect", maxOutputChars: 2100 }, budgets: [2100] },
	{ name: "single uses runtime fallback", params: { agent: "default", task: "inspect" }, budgets: [3000] },
	{ name: "single advertises clamped lower bound", params: { agent: "short", task: "inspect", maxOutputChars: 100 }, budgets: [200] },
	{ name: "single advertises clamped upper bound", params: { agent: "short", task: "inspect", maxOutputChars: 20000 }, budgets: [12000] },
	{ name: "single advertises integer budget", params: { agent: "short", task: "inspect", maxOutputChars: 2100.9 }, budgets: [2100] },
	{ name: "parallel honors each role and fallback", params: { tasks: ["short", "long", "default"].map((agent) => ({ agent, task: "inspect" })) }, budgets: [1200, 1500, 3000] },
	{ name: "parallel honors request for every role", params: { tasks: ["short", "long"].map((agent) => ({ agent, task: "inspect" })), maxOutputChars: 2200 }, budgets: [2200, 2200] },
	{ name: "chain honors each role", params: { chain: [{ agent: "short", task: "inspect" }, { agent: "long", task: "PREVIOUS:{previous}" }] }, budgets: [1200, 1500] },
	{ name: "chain honors request for every step", params: { chain: [{ agent: "short", task: "inspect" }, { agent: "long", task: "PREVIOUS:{previous}" }], maxOutputChars: 2300 }, budgets: [2300, 2300] },
];
for (const scenario of scenarios) test(scenario.name, async () => {
	const result = await invoke(scenario.params);
	assert.notEqual(result.isError, true, JSON.stringify(result.content));
	const reports = result.details.results.map((entry) => JSON.parse(textOf(entry)));
	assert.deepEqual(reports.map((report) => report.budget), scenario.budgets);
	assert.deepEqual(result.details.results.map((entry) => entry.maxOutputChars), scenario.budgets);
	if (scenario.params.chain) assert.equal(reports[1].previousBudget, scenario.budgets[0]);
});

test("advertised budget matches actual output cap", async () => {
	const result = await invoke({ agent: "short", task: "oversize", maxOutputChars: 900 });
	assert.notEqual(result.isError, true);
	assert.match(result.content[0].text, /^budget=900:/);
	assert.ok(result.content[0].text.length <= 900);
	assert.match(result.content[0].text, /truncated/);
	assert.equal(textOf(result.details.results[0]), result.content[0].text);
});

test("schema documents role-aware fallbacks without overriding role defaults", () => {
	const { maxOutputChars, maxPreviousChars } = tool.parameters.properties;
	assert.match(maxOutputChars.description, /3000/);
	assert.match(maxPreviousChars.description, /2400/);
	assert.match(maxOutputChars.description, /agent.*config/i);
	assert.match(maxPreviousChars.description, /agent.*config/i);
	assert.equal(Object.hasOwn(maxOutputChars, "default"), false);
	assert.equal(Object.hasOwn(maxPreviousChars, "default"), false);
});
