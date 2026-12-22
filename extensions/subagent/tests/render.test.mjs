/**
 * TUI 渲染与格式化（render.ts / format.ts）回归测试。
 */

import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { compactResultForDetails, compactText, formatToolCall, getDisplayItems } = await jiti.import(
	new URL("../format.ts", import.meta.url).pathname,
);
const { renderCall, renderResult } = await jiti.import(
	new URL("../render.ts", import.meta.url).pathname,
);

const theme = {
	fg: (_color, text) => String(text),
	bold: (text) => String(text),
};

function renderText(widget) {
	return widget.render(200).map((line) => line.trimEnd()).join("\n");
}

test("compactText 在 201~240 边界下仍不超过 maxChars，且不截断代理对", () => {
	for (const maxChars of [200, 205, 220, 240, 300, 500]) {
		const out = compactText("你好世界😀".repeat(120), maxChars, "subagent output");
		assert.ok(out.length <= maxChars, `maxChars=${maxChars} 实际 ${out.length}`);
	}
});

test("formatToolCall 正确处理同前缀目录与多行 bash 命令", () => {
	const home = os.homedir();
	const sibling = `${home}2${path.sep}file.ts`;
	const formattedSibling = formatToolCall("read", { path: sibling }, (_c, t) => t);
	assert.ok(formattedSibling.includes(sibling), "同前缀非主目录路径不应被替换成 ~2");

	const inside = path.join(home, "work", "a.ts");
	const formattedInside = formatToolCall("read", { path: inside }, (_c, t) => t);
	assert.match(formattedInside, /~[/\\]work[/\\]a\.ts/);

	const bashOut = formatToolCall("bash", { command: "echo a\necho b" }, (_c, t) => t);
	assert.equal(bashOut.includes("\n"), false);
});

test("compactResultForDetails 保留工具调用摘要，展开视图不再永远显示 (none)", () => {
	const raw = {
		agent: "scout",
		agentSource: "builtin",
		task: "inspect repo",
		exitCode: 0,
		messages: [
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/index.ts" } },
					{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "git status" } },
					{ type: "text", text: "summary done" },
				],
			},
		],
		stderr: "",
		usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.001, contextTokens: 30, turns: 1 },
		model: "test/m",
	};
	const compacted = compactResultForDetails(raw, 1000);
	const items = getDisplayItems(compacted.messages);
	assert.equal(items.filter((i) => i.type === "toolCall").length, 2);

	const expanded = renderText(
		renderResult(
			{ content: [{ type: "text", text: "summary done" }], details: { mode: "single", agentScope: "user", projectAgentsDir: null, results: [compacted] } },
			{ expanded: true },
			theme,
		),
	);
	assert.match(expanded, /read src\/index\.ts/);
	assert.match(expanded, /\$ git status/);
	assert.doesNotMatch(expanded, /\(none\)/);
});

test("renderCall 展示 taskId/模式徽标且折叠多行任务，并清洗 ANSI 控制序列", () => {
	const call = renderText(
		renderCall(
			{ taskId: "bg-123", task: "line1\n\x1b[31mline2\x1b[0m", background: true, live: true, worktree: true },
			theme,
		),
	);
	assert.match(call, /resume:bg-123/);
	assert.match(call, /live/);
	assert.match(call, /worktree/);
	assert.equal(call.includes("\x1b["), false);
	assert.match(call, /line1 line2/);
});

test("renderResult 防御残缺 details，且在 chain/parallel 视图展示 failureKind/errorMessage/worktree", () => {
	const malformed = renderText(renderResult({ content: [], details: { mode: "single", results: null } }, {}, theme));
	assert.equal(malformed, "(无输出)");

	const chainOut = renderText(
		renderResult(
			{
				content: [{ type: "text", text: "err" }],
				details: {
					mode: "chain",
					agentScope: "user",
					projectAgentsDir: null,
					results: [
						{
							agent: "worker",
							agentSource: "builtin",
							step: 1,
							task: "fix",
							exitCode: 1,
							messages: [],
							stderr: "",
							failureKind: "acceptance",
							stopReason: "acceptance",
							errorMessage: "\x1b[31mverify failed\x1b[0m",
							worktree: { path: "/tmp/w", repo: "/r", branch: "pi-agent-1" },
						},
					],
				},
			},
			{ expanded: false },
			theme,
		),
	);
	assert.match(chainOut, /\[acceptance\]/);
	assert.match(chainOut, /verify failed/);
	assert.match(chainOut, /branch: pi-agent-1/);
	assert.equal(chainOut.includes("\x1b["), false);
});
