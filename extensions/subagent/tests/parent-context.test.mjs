/**
 * forkTurns 父会话上下文提取测试。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { buildParentContext } = await jiti.import(new URL("../parent-context.ts", import.meta.url).pathname);

const entries = [
	{ type: "message", message: { role: "system", content: "SYSTEM" } },
	{ type: "message", message: { role: "user", content: "old user" } },
	{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "old reply" }] } },
	{ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "TOOL_SECRET" }] } },
	{ type: "message", message: { role: "user", content: "new user" } },
	{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "new reply" }] } },
];

test("last N 只包含最近 N 个用户消息及其后续内容", () => {
	const text = buildParentContext(entries, 1);
	assert.ok(text);
	assert.match(text, /new user/);
	assert.match(text, /new reply/);
	assert.doesNotMatch(text, /old user|old reply|TOOL_SECRET|SYSTEM/);
});

test("all 包含所有 user/assistant 文本，但仍排除工具结果和系统提示", () => {
	const text = buildParentContext(entries, "all");
	assert.ok(text);
	assert.match(text, /old user|old reply/);
	assert.match(text, /new user|new reply/);
	assert.doesNotMatch(text, /TOOL_SECRET|SYSTEM/);
});

test("0 不注入，缺少用户消息时不注入", () => {
	assert.equal(buildParentContext(entries, 0), undefined);
	assert.equal(buildParentContext([], 1), undefined);
	assert.equal(buildParentContext([entries[0], entries[2]], 1), undefined);
});

test("压缩摘要可以进入上下文", () => {
	const text = buildParentContext(
		[
			{ type: "compaction", summary: "COMPACTION_SUMMARY" },
			{ type: "message", message: { role: "user", content: "after compact" } },
		],
		"all",
	);
	assert.ok(text);
	assert.match(text, /COMPACTION_SUMMARY/);
	assert.match(text, /after compact/);
});

test("超出预算时保留最新内容", () => {
	const text = buildParentContext(
		[
			{ type: "message", message: { role: "user", content: "OLD_PADDING".repeat(100) } },
			{ type: "message", message: { role: "user", content: "LATEST" } },
		],
		"all",
		256,
	);
	assert.ok(text);
	assert.match(text, /LATEST/);
	assert.match(text, /truncated for budget/);
});
