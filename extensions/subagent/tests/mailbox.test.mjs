/**
 * 文件 mailbox 上限与清理测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { appendMailboxMessage, readMailboxMessages } = await jiti.import(
	new URL("../mailbox.ts", import.meta.url).pathname,
);

test("mailbox 文件数量有上限", () => {
	const root = fs.mkdtempSync(join(tmpdir(), "pi-mailbox-"));
	const env = { PI_SUBAGENT_JOB_DIR: root };
	try {
		for (let i = 0; i < 205; i++) {
			appendMailboxMessage("bg-test", { from: "child", text: `message-${i}` }, env);
		}
		const messages = readMailboxMessages("bg-test", env);
		assert.equal(messages.length, 200);
		assert.ok(messages.some((message) => message.text === "message-204"));
		assert.ok(!messages.some((message) => message.text === "message-0"));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("mailbox 修剪时保留未回复的 supervisor 提问，countMailboxMessages 准确统计", async () => {
	const { countMailboxMessages } = await jiti.import(new URL("../mailbox.ts", import.meta.url).pathname);
	const root = fs.mkdtempSync(join(tmpdir(), "pi-mailbox-q-"));
	const env = { PI_SUBAGENT_JOB_DIR: root };
	try {
		appendMailboxMessage("bg-q", { from: "bg-q", to: "parent", text: "pending?", kind: "question", questionId: "q-keep" }, env);
		for (let i = 0; i < 205; i++) {
			appendMailboxMessage("bg-q", { from: "child", text: `msg-${i}` }, env);
		}
		const messages = readMailboxMessages("bg-q", env);
		assert.ok(messages.some((m) => m.questionId === "q-keep"), "未回复问题不应被修剪删除");
		assert.equal(countMailboxMessages("bg-q", env), messages.length);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
