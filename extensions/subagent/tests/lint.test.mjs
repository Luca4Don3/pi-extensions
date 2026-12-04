/**
 * agent 定义静态检查（lint.ts）测试。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { lintAgents } = await jiti.import(new URL("../lint.ts", import.meta.url).pathname);

const base = { description: "d", source: "user", filePath: "/x", systemPrompt: "" };

test("正常定义没有告警", () => {
	const agents = [
		{ ...base, name: "scout", tools: ["read", "grep"] },
		{ ...base, name: "worker", tools: ["read", "subagent"], allowedSubagents: ["scout"] },
	];
	assert.deepEqual(lintAgents(agents, new Set(["read", "grep", "subagent"])), []);
});

test("未知工具与未知白名单会被报告", () => {
	const agents = [
		{ ...base, name: "scout", tools: ["read", "nope"] },
		{ ...base, name: "worker", tools: ["read", "subagent"], allowedSubagents: ["scout", "ghost"] },
	];
	const issues = lintAgents(agents, new Set(["read", "grep", "subagent"]));
	assert.ok(issues.some((issue) => issue.agent === "scout" && /未知工具：nope/.test(issue.message)));
	assert.ok(issues.some((issue) => issue.agent === "worker" && /ghost/.test(issue.message)));
});

test("声明白名单但 tools 不含 subagent 时提示", () => {
	const agents = [{ ...base, name: "worker", tools: ["read"], allowedSubagents: ["scout"] }];
	const issues = lintAgents(agents, new Set(["read", "subagent"]));
	assert.ok(issues.some((issue) => /白名单不会生效/.test(issue.message)));
});

test("缺少工具列表时跳过工具名检查", () => {
	const agents = [{ ...base, name: "scout", tools: ["anything"] }];
	assert.deepEqual(lintAgents(agents), []);
});
