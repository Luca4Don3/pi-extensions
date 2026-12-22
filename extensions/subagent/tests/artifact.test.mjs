/**
 * 结果落盘（artifact.ts）离线测试。
 *
 * 覆盖阈值判断、文件内容、截断标记与实际写入；写入系统临时目录后清理。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
	ARTIFACT_MAX_AGE_DAYS_ENV,
	ARTIFACT_THRESHOLD_BYTES,
	DEFAULT_ARTIFACT_MAX_AGE_DAYS,
	MAX_ARTIFACT_BYTES,
	AUDIT_ENV,
	appendAudit,
	artifactDirectory,
	auditEnabled,
	artifactMaxAgeMs,
	cleanupArtifacts,
	formatArtifact,
	shouldPersistOutput,
	writeArtifact,
} = await jiti.import(new URL("../artifact.ts", import.meta.url).pathname);

const usage = {
	input: 10,
	output: 20,
	cacheRead: 0,
	cacheWrite: 0,
	cost: 0.001,
	contextTokens: 30,
	turns: 1,
};

function cleanup(sessionId) {
	fs.rmSync(artifactDirectory(sessionId), { recursive: true, force: true });
}

test("按 UTF-8 字节判断是否落盘", () => {
	assert.equal(shouldPersistOutput("a".repeat(ARTIFACT_THRESHOLD_BYTES - 1)), false);
	assert.equal(shouldPersistOutput("a".repeat(ARTIFACT_THRESHOLD_BYTES)), true);
	// 中文每个字符 3 字节，12000 字超过阈值。
	assert.equal(shouldPersistOutput("中".repeat(12000)), true);
});

test("文件内容包含元数据头与完整输出", () => {
	const output = "line1\nline2";
	const { content, truncated } = formatArtifact({
		sessionId: "s",
		agent: "scout",
		task: "定位  代码",
		output,
		model: "provider/model",
		usage,
		createdAt: new Date("2026-01-01T00:00:00.000Z"),
	});
	assert.match(content, /# Subagent output/);
	assert.match(content, /- agent: scout/);
	assert.match(content, /- model: provider\/model/);
	assert.match(content, /- task: 定位 代码/);
	assert.match(content, /- generated: 2026-01-01T00:00:00.000Z/);
	assert.ok(content.endsWith(output));
	assert.equal(truncated, false);
});

test("超过硬上限时截断并标记", () => {
	const output = "x".repeat(MAX_ARTIFACT_BYTES + 1000);
	const { content, truncated } = formatArtifact({ sessionId: "s", agent: "a", task: "t", output });
	assert.equal(truncated, true);
	assert.ok(Buffer.byteLength(content, "utf8") <= MAX_ARTIFACT_BYTES);
});

test("写入会话目录，路径安全且内容可读", async () => {
	const sessionId = "test-session-artifact-001";
	try {
		const result = await writeArtifact({ sessionId, agent: "scout/../x", task: "t", output: "hello", usage });
		assert.ok(result.path.startsWith(artifactDirectory(sessionId)));
		assert.equal(path.basename(result.path).includes(".."), false);
		assert.equal(fs.readFileSync(result.path, "utf8").includes("hello"), true);
		assert.equal(result.truncated, false);
		const stat = fs.statSync(result.path);
		assert.equal(stat.mode & 0o777, 0o600);
	} finally {
		cleanup(sessionId);
	}
});

test("会话 ID 中的路径分隔符被清理", () => {
	const dir = artifactDirectory("../../etc/passwd");
	assert.equal(dir.includes(".."), false);
	assert.ok(dir.startsWith(path.join(os.tmpdir(), "pi-subagent-outputs")));
});

test("空 agent 名也不会产生非法路径", async () => {
	const sessionId = "test-session-artifact-002";
	try {
		const result = await writeArtifact({ sessionId, agent: "", task: "t", output: "x" });
		assert.ok(fs.existsSync(result.path));
	} finally {
		cleanup(sessionId);
	}
});

test("清理过期文件并删除空目录", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-cleanup-"));
	try {
		const oldDir = path.join(root, "old");
		const newDir = path.join(root, "new");
		fs.mkdirSync(oldDir);
		fs.mkdirSync(newDir);
		const oldFile = path.join(oldDir, "a.md");
		const newFile = path.join(newDir, "b.md");
		fs.writeFileSync(oldFile, "x");
		fs.writeFileSync(newFile, "y");
		const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
		fs.utimesSync(oldFile, eightDaysAgo, eightDaysAgo);

		const removed = await cleanupArtifacts({ root });
		assert.equal(removed, 1);
		assert.equal(fs.existsSync(oldFile), false);
		assert.equal(fs.existsSync(oldDir), false);
		assert.equal(fs.existsSync(newFile), true);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("清理不存在的根目录不抛错", async () => {
	const root = path.join(os.tmpdir(), "pi-subagent-cleanup-missing-" + Date.now());
	assert.equal(await cleanupArtifacts({ root }), 0);
});

test("cleanupArtifacts 使用 lstat，不跟随过期符号链接删除外部目标", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-cleanup-sym-"));
	const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-cleanup-out-"));
	try {
		const sessionDir = path.join(root, "s1");
		fs.mkdirSync(sessionDir);
		const target = path.join(outside, "old.txt");
		fs.writeFileSync(target, "keep");
		const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
		fs.utimesSync(target, oldTime, oldTime);
		fs.symlinkSync(target, path.join(sessionDir, "link.md"));

		const removed = await cleanupArtifacts({ root });
		assert.equal(removed, 0);
		assert.equal(fs.existsSync(target), true);
		assert.equal(fs.existsSync(sessionDir), true);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	}
});

test("保留天数可由环境变量覆盖，非法值回退默认", () => {
	const day = 24 * 60 * 60 * 1000;
	assert.equal(artifactMaxAgeMs({}), DEFAULT_ARTIFACT_MAX_AGE_DAYS * day);
	assert.equal(artifactMaxAgeMs({ [ARTIFACT_MAX_AGE_DAYS_ENV]: "1" }), day);
	assert.equal(artifactMaxAgeMs({ [ARTIFACT_MAX_AGE_DAYS_ENV]: "0" }), DEFAULT_ARTIFACT_MAX_AGE_DAYS * day);
	assert.equal(artifactMaxAgeMs({ [ARTIFACT_MAX_AGE_DAYS_ENV]: "abc" }), DEFAULT_ARTIFACT_MAX_AGE_DAYS * day);
});

test("审计文件超过阈值时轮转", async () => {
	const sessionId = "test-session-audit-rotate";
	const dir = artifactDirectory(sessionId);
	const record = { agent: "a", task: "t", exitCode: 0, tokens: 1, costUsd: 0, durationMs: 1 };
	try {
		await appendAudit(sessionId, record, { maxBytes: 10 });
		assert.ok(fs.existsSync(path.join(dir, "runs.jsonl")));
		assert.equal(fs.existsSync(path.join(dir, "runs.1.jsonl")), false);
		await appendAudit(sessionId, record, { maxBytes: 10 });
		assert.ok(fs.existsSync(path.join(dir, "runs.1.jsonl")));
		assert.equal(fs.readFileSync(path.join(dir, "runs.jsonl"), "utf8").trim().split("\n").length, 1);
		assert.equal(fs.readFileSync(path.join(dir, "runs.1.jsonl"), "utf8").trim().split("\n").length, 1);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("审计开关可关闭 runs.jsonl", async () => {
	const sessionId = "test-session-audit-off";
	const dir = artifactDirectory(sessionId);
	const record = { agent: "a", task: "t", exitCode: 0, tokens: 1, costUsd: 0, durationMs: 1 };
	try {
		assert.equal(auditEnabled({}), true);
		assert.equal(auditEnabled({ [AUDIT_ENV]: "off" }), false);
		process.env[AUDIT_ENV] = "off";
		await appendAudit(sessionId, record);
		assert.equal(fs.existsSync(path.join(dir, "runs.jsonl")), false);
	} finally {
		delete process.env[AUDIT_ENV];
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
