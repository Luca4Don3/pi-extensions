/**
 * 结果提取与空回答判定（message-output.ts）离线测试。
 *
 * 只验证“哪些消息算可交付文本”，不启动子进程。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = fileURLToPath(new URL("../", import.meta.url));

// 在内存中加载实际源码；移除类型导入后再执行，避免运行时解析宿主包。
function source(name) {
	return fs
		.readFileSync(path.join(root, name), "utf8")
		.replace(/^import[\s\S]*?;\n/gm, "")
		.replace(/^export /gm, "");
}

const outputContext = vm.createContext({});
vm.runInContext(stripTypeScriptTypes(source("message-output.ts")), outputContext);
const { getFinalOutput, hasTextOutput } = outputContext;

const assistant = (content) => ({ role: "assistant", content });

test("空消息列表返回空文本，判定为无输出", () => {
	assert.equal(getFinalOutput([]), "");
	assert.equal(hasTextOutput([]), false);
});

test("只有思考块或工具调用不算可交付输出", () => {
	const thinking = [assistant([{ type: "thinking", thinking: "想一想" }])];
	const toolCall = [assistant([{ type: "toolCall", name: "read", arguments: {} }])];
	assert.equal(getFinalOutput(thinking), "");
	assert.equal(hasTextOutput(thinking), false);
	assert.equal(getFinalOutput(toolCall), "");
	assert.equal(hasTextOutput(toolCall), false);
});

test("纯空白文本视为无输出", () => {
	const blank = [assistant([{ type: "text", text: "  \n\t " }])];
	assert.equal(hasTextOutput(blank), false);
});

test("正常文本判定为有输出，多个文本块按顺序拼接", () => {
	const msg = [assistant([{ type: "text", text: "结论：" }, { type: "thinking", thinking: "x" }, { type: "text", text: "完成。" }])];
	assert.equal(getFinalOutput(msg), "结论：完成。");
	assert.equal(hasTextOutput(msg), true);
});

test("向前查找最后一条含文本的 assistant，跳过其后的工具调用消息", () => {
	const messages = [
		assistant([{ type: "text", text: "先前结论" }]),
		{ role: "toolResult", toolCallId: "t1", content: [] },
		assistant([{ type: "toolCall", name: "read", arguments: {} }]),
	];
	assert.equal(getFinalOutput(messages), "先前结论");
	assert.equal(hasTextOutput(messages), true);
});

test("非 assistant 消息不参与输出提取", () => {
	const messages = [
		{ role: "user", content: [{ type: "text", text: "用户输入" }] },
		{ role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "工具输出" }] },
	];
	assert.equal(getFinalOutput(messages), "");
	assert.equal(hasTextOutput(messages), false);
});

test("末尾只有空文本块 + toolCall 时不遮蔽前面有效文本", () => {
	const messages = [
		assistant([{ type: "text", text: "有效结论" }]),
		assistant([{ type: "text", text: "   " }, { type: "toolCall", name: "read", arguments: {} }]),
	];
	assert.equal(getFinalOutput(messages), "有效结论");
	assert.equal(hasTextOutput(messages), true);
});
