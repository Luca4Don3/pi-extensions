/**
 * 成本/用量预算（budget.ts）与链式预算集成测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
	MAX_COST_ENV,
	MAX_TOKENS_ENV,
	resolveBudget,
	usageTokens,
	addUsage,
	budgetExceeded,
} = await jiti.import(new URL("../budget.ts", import.meta.url).pathname);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);

test("未设置或非法值时无预算", () => {
	assert.equal(resolveBudget({}), undefined);
	assert.equal(resolveBudget({ [MAX_COST_ENV]: "0" }), undefined);
	assert.equal(resolveBudget({ [MAX_COST_ENV]: "abc" }), undefined);
	assert.equal(resolveBudget({ [MAX_TOKENS_ENV]: "1.5" }), undefined);
	assert.equal(resolveBudget({ [MAX_TOKENS_ENV]: "-3" }), undefined);
});

test("解析成本与 token 上限", () => {
	assert.deepEqual(resolveBudget({ [MAX_COST_ENV]: "0.5" }), { maxCostUsd: 0.5 });
	assert.deepEqual(resolveBudget({ [MAX_TOKENS_ENV]: "1000" }), { maxTokens: 1000 });
	assert.deepEqual(resolveBudget({ [MAX_COST_ENV]: "0.5", [MAX_TOKENS_ENV]: "1000" }), {
		maxCostUsd: 0.5,
		maxTokens: 1000,
	});
});

test("累加 token 与成本", () => {
	const usage = { input: 10, output: 20, cacheRead: 5, cacheWrite: 1, cost: 0.01 };
	assert.equal(usageTokens(usage), 36);
	const spent = { costUsd: 0, tokens: 0 };
	addUsage(spent, usage);
	addUsage(spent, usage);
	assert.equal(spent.tokens, 72);
	assert.ok(Math.abs(spent.costUsd - 0.02) < 1e-9);
	// NaN 不得污染预算计数器
	addUsage(spent, { input: Number.NaN, output: 0, cacheRead: 0, cacheWrite: 0, cost: Number.NaN });
	assert.equal(spent.tokens, 72);
	assert.ok(Number.isFinite(spent.costUsd));
});

test("达到上限即拒绝，未达到不拒绝", () => {
	assert.equal(budgetExceeded(undefined, { costUsd: 999, tokens: 999 }), undefined);
	assert.equal(budgetExceeded({ maxCostUsd: 1 }, { costUsd: 0.5, tokens: 0 }), undefined);
	assert.match(budgetExceeded({ maxCostUsd: 1 }, { costUsd: 1, tokens: 0 }), /达到上限/);
	assert.equal(budgetExceeded({ maxTokens: 100 }, { costUsd: 0, tokens: 99 }), undefined);
	assert.match(budgetExceeded({ maxTokens: 100 }, { costUsd: 0, tokens: 100 }), /token 100 达到上限/);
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
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-budget-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(join(agentsDir, "cost.md"), `---\nname: cost\ndescription: cost fixture\ntools: read\n---\nprompt\n`);

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-budget" },
};
const previousCli = process.env.PI_SUBAGENT_CLI;
const previousCost = process.env[MAX_COST_ENV];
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
	if (previousCost === undefined) delete process.env[MAX_COST_ENV];
	else process.env[MAX_COST_ENV] = previousCost;
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-budget"), { recursive: true, force: true });
});
const invoke = (params) =>
	tool.execute("id", { agentScope: "project", confirmProjectAgents: true, ...params }, undefined, undefined, ctx);

test("链式执行超过成本预算后不再启动下一步", async () => {
	process.env[MAX_COST_ENV] = "0.005";
	const restore = withScript(
		'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"ok"}],usage:{input:1,output:1,cacheRead:0,cacheWrite:0,cost:{total:0.01}},stopReason:"stop"}}));',
	);
	try {
		const r = await invoke({
			chain: [
				{ agent: "cost", task: "one" },
				{ agent: "cost", task: "two" },
			],
		});
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /Chain stopped before step 2/);
		assert.match(r.content[0].text, /达到上限/);
		assert.equal(r.details.results.length, 1);
	} finally {
		restore();
		delete process.env[MAX_COST_ENV];
	}
});
