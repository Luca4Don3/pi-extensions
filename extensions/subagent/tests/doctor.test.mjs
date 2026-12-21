/**
 * 诊断命令（doctor.ts）离线测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { formatDoctorReport, collectArtifactStats, collectWorktreeStats } = await jiti.import(
	new URL("../doctor.ts", import.meta.url).pathname,
);

const agents = [
	{ name: "scout", description: "scan", source: "user", filePath: "/x", systemPrompt: "" },
	{
		name: "worker",
		description: "work",
		source: "project",
		filePath: "/y",
		systemPrompt: "",
		tools: ["read", "bash"],
		verify: "npm test",
		verifyTimeoutMs: 120000,
		allowedSubagents: ["scout"],
	},
];

test("报告包含并发、嵌套、落盘与 agent 配置", () => {
	const report = formatDoctorReport({
		cwd: "/repo",
		agents,
		projectAgentsDir: "/repo/.pi/agents",
		maxConcurrency: { raw: "8", effective: 8, active: 1, queued: 2 },
		depth: { current: 1, max: 2 },
		artifacts: { root: "/tmp/pi-subagent-outputs", sessions: 2, files: 5, bytes: 2048 },
	});
	assert.match(report, /工作目录: \/repo/);
	assert.match(report, /项目 agent 目录: \/repo\/\.pi\/agents/);
	assert.match(report, /并发: 8（env=8），运行 1，排队 2/);
	assert.match(report, /嵌套: 当前 1，最大 2/);
	assert.match(report, /结果落盘: \/tmp\/pi-subagent-outputs（2 个会话，5 个文件，2\.0 KiB）/);
	assert.match(report, /scout \(user\)/);
	assert.match(report, /worker \(project\)/);
	assert.match(report, /verify="npm test"/);
	assert.match(report, /verifyTimeoutMs=120000/);
	assert.match(report, /allowed=scout/);
});

test("报告展示子代理与 live 入口来源", () => {
	const report = formatDoctorReport({
		cwd: "/repo",
		agents: [],
		projectAgentsDir: null,
		maxConcurrency: { raw: undefined, effective: 4, active: 0, queued: 0 },
		depth: { current: 0, max: 2 },
		artifacts: { root: "/tmp/x", sessions: 0, files: 0, bytes: 0 },
		cli: {
			subagent: "/usr/local/bin/node /pkg/dist/bundle/cli.js（宿主安装目录的 CLI bundle）",
			live: "/pkg/dist/bundle/cli.js",
		},
	});
	assert.match(report, /子代理入口: \/usr\/local\/bin\/node .*cli\.js/);
	assert.match(report, /live 入口: \/pkg\/dist\/bundle\/cli\.js/);
});

test("未设置并发环境变量时显示默认说明", () => {
	const report = formatDoctorReport({
		cwd: "/repo",
		agents: [],
		projectAgentsDir: null,
		maxConcurrency: { raw: undefined, effective: 4, active: 0, queued: 0 },
		depth: { current: 0, max: 0 },
		artifacts: { root: "/tmp/x", sessions: 0, files: 0, bytes: 0 },
	});
	assert.match(report, /并发: 4（env 未设置）/);
	assert.match(report, /最大 不限（0）/);
	assert.match(report, /没有发现 agent 定义/);
});

test("collectArtifactStats 统计会话、文件与字节", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-doctor-"));
	try {
		fs.mkdirSync(path.join(root, "s1"));
		fs.writeFileSync(path.join(root, "s1", "a.md"), "12345");
		fs.mkdirSync(path.join(root, "s2"));
		fs.writeFileSync(path.join(root, "s2", "b.md"), "123");
		const stats = await collectArtifactStats(root);
		assert.deepEqual(stats, { root, sessions: 2, files: 2, bytes: 8 });
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("collectArtifactStats 对不存在的目录返回零值", async () => {
	const root = path.join(os.tmpdir(), `pi-subagent-doctor-missing-${Date.now()}`);
	assert.deepEqual(await collectArtifactStats(root), { root, sessions: 0, files: 0, bytes: 0 });
});

test("环境诊断显示原始值与生效值", () => {
	const report = formatDoctorReport({
		cwd: "/repo",
		agents: [],
		projectAgentsDir: null,
		maxConcurrency: { raw: "abc", effective: 4, active: 0, queued: 0 },
		depth: { current: 0, max: 2 },
		artifacts: { root: "/tmp/x", sessions: 0, files: 0, bytes: 0 },
		environment: [
			{ key: "PI_SUBAGENT_MAX_CONCURRENCY", raw: "abc", effective: "4" },
			{ key: "PI_SUBAGENT_MAX_COST_USD", effective: "未限制" },
		],
	});
	assert.match(report, /环境:/);
	assert.match(report, /PI_SUBAGENT_MAX_CONCURRENCY=abc → 4/);
	assert.match(report, /PI_SUBAGENT_MAX_COST_USD=\(未设置\) → 未限制/);
});

test("doctor 标注覆盖 builtin 并显示 worktree 残留", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-worktree-"));
	try {
		fs.mkdirSync(path.join(root, "a"));
		fs.mkdirSync(path.join(root, "b"));
		const stats = await collectWorktreeStats(root);
		assert.equal(stats.count, 2);
		assert.ok(stats.oldestAgeMs !== undefined);
		const report = formatDoctorReport({
			cwd: "/repo",
			agents: [
				{ name: "scout", description: "d", source: "user", filePath: "/x", systemPrompt: "" },
			],
			projectAgentsDir: null,
			maxConcurrency: { raw: undefined, effective: 4, active: 0, queued: 0 },
			depth: { current: 0, max: 2 },
			artifacts: { root: "/tmp/x", sessions: 0, files: 0, bytes: 0 },
			builtinNames: ["scout"],
			worktrees: stats,
		});
		assert.match(report, /scout \(user\).*覆盖 builtin/);
		assert.match(report, /worktree 残留: 2 个/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("doctor 显示标签汇总与无标签 agent", () => {
	const report = formatDoctorReport({
		cwd: "/repo",
		agents: [
			{ name: "scout", description: "d", source: "user", filePath: "/x", systemPrompt: "", tags: ["recon", "read-only"] },
			{ name: "reviewer", description: "d", source: "user", filePath: "/y", systemPrompt: "", tags: ["read-only"] },
			{ name: "coder", description: "d", source: "user", filePath: "/z", systemPrompt: "" },
		],
		projectAgentsDir: null,
		maxConcurrency: { raw: undefined, effective: 4, active: 0, queued: 0 },
		depth: { current: 0, max: 2 },
		artifacts: { root: "/tmp/x", sessions: 0, files: 0, bytes: 0 },
		tagSummary: [
			{ tag: "read-only", agents: ["reviewer", "scout"] },
			{ tag: "recon", agents: ["scout"] },
		],
		untaggedAgents: ["coder"],
	});
	assert.match(report, /标签:/);
	assert.match(report, /read-only: 2（reviewer, scout）.*agentTags 会歧义/);
	assert.match(report, /recon: 1（scout）/);
	assert.match(report, /无标签: coder/);
});

test("doctor 显示 codemode 状态", () => {
	const report = formatDoctorReport({
		cwd: "/repo",
		agents: [
			{ name: "scout", description: "d", source: "builtin", filePath: "/x", systemPrompt: "", codemode: true },
			{ name: "planner", description: "d", source: "builtin", filePath: "/y", systemPrompt: "" },
			{ name: "legacy", description: "d", source: "user", filePath: "/z", systemPrompt: "", codemode: false },
		],
		projectAgentsDir: null,
		maxConcurrency: { raw: undefined, effective: 4, active: 0, queued: 0 },
		depth: { current: 0, max: 2 },
		artifacts: { root: "/tmp/x", sessions: 0, files: 0, bytes: 0 },
	});
	assert.match(report, /scout \(builtin\).*codemode=on/);
	assert.match(report, /legacy \(user\).*codemode=off/);
	assert.doesNotMatch(report, /planner \(builtin\).*codemode=/);
});

test("Magpie provider 覆盖与上游共存出现在报告里", () => {
	const report = formatDoctorReport({
		cwd: "/repo",
		agents: [],
		projectAgentsDir: null,
		maxConcurrency: { raw: undefined, effective: 4, active: 0, queued: 0 },
		depth: { current: 0, max: 2 },
		artifacts: { root: "/tmp/x", sessions: 0, files: 0, bytes: 0 },
		magpie: {
			defaultModel: "group/fast",
			defaultProvider: "magpie",
			defaultThinking: "low",
			agentOverrides: 2,
			providerOverrides: 3,
		},
		upstream: { source: "/home/u/.pi/agent/settings.json: packages (npm:pi-subagents)" },
	});
	assert.match(report, /provider=magpie/);
	assert.match(report, /providerOverrides=3/);
	assert.match(report, /上游 pi-subagents 同时安装/);
});
