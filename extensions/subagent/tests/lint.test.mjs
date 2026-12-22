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

test("codemode 与 tools: none / extensions: none 冲突", () => {
	const agents = [
		{ ...base, name: "none-mode", tools: [], codemode: true },
		{ ...base, name: "no-ext", tools: ["read"], codemode: true, extensions: "none" },
		{ ...base, name: "explicit-no-ext", tools: ["read", "codemode"], extensions: "none" },
		{ ...base, name: "deny-codemode", tools: ["read"], codemode: true, disallowedTools: ["codemode"] },
	];
	const issues = lintAgents(agents, new Set(["read", "codemode"]));
	assert.ok(issues.some((issue) => /tools: none/.test(issue.message)));
	assert.ok(issues.some((issue) => issue.agent === "no-ext" && /extensions: none/.test(issue.message)));
	assert.ok(issues.some((issue) => issue.agent === "explicit-no-ext" && /extensions: none/.test(issue.message)));
	assert.ok(issues.some((issue) => issue.agent === "deny-codemode" && /disallowedTools/.test(issue.message)));
});

test("codemode: false 与显式 tools 冲突时提示", () => {
	const agents = [{ ...base, name: "off-mode", tools: ["read", "codemode"], codemode: false }];
	const issues = lintAgents(agents, new Set(["read", "codemode"]));
	assert.ok(issues.some((issue) => /codemode: false/.test(issue.message)));
});

test("后台子进程专用工具不会被误报为未知工具", () => {
	const agents = [
		{
			...base,
			name: "worker",
			tools: ["read", "subagent", "subagent-message", "subagent-inbox", "contact_supervisor"],
		},
	];
	assert.deepEqual(lintAgents(agents, new Set(["read", "subagent"])), []);
});

test("handback: true 且显式列出 handback 工具不误报未知工具，同时检查 outputSchema/extensions 冲突", () => {
	const ok = lintAgents(
		[{ ...base, name: "hb", tools: ["read", "handback"], handback: true }],
		new Set(["read"]),
	);
	assert.deepEqual(ok, []);

	const issues = lintAgents(
		[
			{ ...base, name: "bad-ext", allowedSubagents: ["hb"], extensions: "none" },
			{ ...base, name: "bad-schema", outputSchema: "{not-json" },
			{ ...base, name: "overlap", tools: ["read", "bash"], disallowedTools: ["bash"] },
		],
		new Set(["read", "bash"]),
	);
	assert.ok(issues.some((i) => i.agent === "bad-ext" && /extensions: none/.test(i.message)));
	assert.ok(issues.some((i) => i.agent === "bad-schema" && /合法 JSON/.test(i.message)));
	assert.ok(issues.some((i) => i.agent === "overlap" && /disallowedTools/.test(i.message)));
});
