/**
 * 审计聚合与格式化测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { collectAuditRecords, summarizeAudit, formatAuditSummary } = await jiti.import(
	new URL("../audit-report.ts", import.meta.url).pathname,
);

const now = Date.parse("2026-12-06T00:00:00.000Z");
const recent = new Date(now - 60_000).toISOString();
const old = new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString();

function record(overrides = {}) {
	return {
		ts: recent,
		agent: "scout",
		task: "inspect",
		exitCode: 0,
		stopReason: "stop",
		tokens: 100,
		costUsd: 0.001,
		durationMs: 1000,
		...overrides,
	};
}

test("汇总失败、成本与分类", () => {
	const summary = summarizeAudit(
		[
			record(),
			record({ agent: "worker", tokens: 200, costUsd: 0.002 }),
			record({ agent: "worker", exitCode: 1, failureKind: "timeout", stopReason: "timeout" }),
		],
		{ days: 7, sessions: 2 },
	);
	assert.equal(summary.total, 3);
	assert.equal(summary.failures, 1);
	assert.equal(summary.tokens, 400);
	assert.ok(Math.abs(summary.costUsd - 0.004) < 1e-9);
	assert.deepEqual(summary.byAgent, { scout: 1, worker: 2 });
	assert.deepEqual(summary.byKind, { timeout: 1 });
	assert.equal(summary.byDay[recent.slice(0, 10)].total, 3);
	assert.equal(summary.byDay[recent.slice(0, 10)].failures, 1);
	const text = formatAuditSummary(summary);
	assert.match(text, /最近 7 天/);
	assert.match(text, /失败 1/);
	assert.match(text, /timeout/);
	assert.match(text, /按天:/);
});

test("空审计输出明确提示", () => {
	const text = formatAuditSummary(summarizeAudit([], { days: 7 }));
	assert.match(text, /没有审计记录/);
});

test("读取多会话、包含轮转文件并过滤过期记录", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-audit-report-"));
	try {
		for (const session of ["s1", "s2"]) fs.mkdirSync(path.join(root, session));
		fs.writeFileSync(
			path.join(root, "s1", "runs.jsonl"),
			`${JSON.stringify(record())}\n${JSON.stringify(record({ ts: old, agent: "old" }))}\nnot-json\n`,
		);
		fs.writeFileSync(
			path.join(root, "s2", "runs.1.jsonl"),
			`${JSON.stringify(record({ agent: "worker", exitCode: 1, failureKind: "turns" }))}\n`,
		);
		const { records, sessions } = await collectAuditRecords(root, 7, now);
		assert.equal(sessions, 2);
		assert.equal(records.length, 2);
		assert.deepEqual(
			records.map((item) => item.agent).sort(),
			["scout", "worker"],
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
