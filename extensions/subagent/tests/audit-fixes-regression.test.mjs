/**
 * 代码审核修复项回归测试：覆盖锁、worktree、mailbox、chain、模型策略、配置解析、
 * schema、渲染、artifact、parent-context 与 live/background 状态流转。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const worktreeModule = await jiti.import(new URL("../worktree.ts", import.meta.url).pathname);
const mailboxModule = await jiti.import(new URL("../mailbox.ts", import.meta.url).pathname);
const chainModule = await jiti.import(new URL("../chain.ts", import.meta.url).pathname);
const modelConfigModule = await jiti.import(new URL("../model-config.ts", import.meta.url).pathname);
const modelScopeModule = await jiti.import(new URL("../model-scope.ts", import.meta.url).pathname);
const modelCheckModule = await jiti.import(new URL("../model-check.ts", import.meta.url).pathname);
const magpieRemoteModule = await jiti.import(new URL("../magpie-remote.ts", import.meta.url).pathname);
const agentsModule = await jiti.import(new URL("../agents.ts", import.meta.url).pathname);
const lintModule = await jiti.import(new URL("../lint.ts", import.meta.url).pathname);
const outputSchemaModule = await jiti.import(new URL("../output-schema.ts", import.meta.url).pathname);
const defaultReadsModule = await jiti.import(new URL("../default-reads.ts", import.meta.url).pathname);
const auditReportModule = await jiti.import(new URL("../audit-report.ts", import.meta.url).pathname);
const renderModule = await jiti.import(new URL("../render.ts", import.meta.url).pathname);
const formatModule = await jiti.import(new URL("../format.ts", import.meta.url).pathname);
const artifactModule = await jiti.import(new URL("../artifact.ts", import.meta.url).pathname);
const parentContextModule = await jiti.import(new URL("../parent-context.ts", import.meta.url).pathname);
const acceptanceModule = await jiti.import(new URL("../acceptance.ts", import.meta.url).pathname);
const backgroundModule = await jiti.import(new URL("../background.ts", import.meta.url).pathname);

fs.mkdirSync(path.resolve(".temp"), { recursive: true });
const tmpRoot = fs.mkdtempSync(path.join(path.resolve(".temp"), "subagent-audit-reg-"));

after(() => {
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test("worktree: 子代理自行 git commit 的改动在 finalizeWorktree 时保留到新分支", async () => {
	const repo = path.join(tmpRoot, "git-repo");
	fs.mkdirSync(repo, { recursive: true });
	execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "test"], { cwd: repo, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@local"], { cwd: repo, stdio: "ignore" });
	fs.writeFileSync(path.join(repo, "a.txt"), "init\n");
	execFileSync("git", ["add", "-A"], { cwd: repo, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

	const wtRoot = path.join(tmpRoot, "wt-root");
	const info = await worktreeModule.createWorktree(repo, "self-commit", wtRoot);
	fs.writeFileSync(path.join(info.path, "committed.txt"), "by subagent\n");
	execFileSync("git", ["add", "-A"], { cwd: info.path, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "subagent commit"], { cwd: info.path, stdio: "ignore" });

	const finalized = await worktreeModule.finalizeWorktree(info, "self-commit");
	assert.ok(finalized.branch, "应为自行提交的改动创建分支");
	const content = execFileSync("git", ["show", `${finalized.branch}:committed.txt`], {
		cwd: repo,
		encoding: "utf8",
	});
	assert.equal(content, "by subagent\n");
});

test("mailbox: safeId 阻止 ../. 路径穿越，waitForMailboxMessage 响应 AbortSignal", async () => {
	const env = { PI_SUBAGENT_JOB_DIR: path.join(tmpRoot, "mb-jobs") };
	const root = mailboxModule.mailboxRoot(env);
	for (const evil of ["..", ".", "../escape", "a/../b"]) {
		const dir = mailboxModule.mailboxDirectory(evil, env);
		const rel = path.relative(root, dir);
		assert.ok(rel && !rel.startsWith("..") && !path.isAbsolute(rel), `路径逃逸: ${evil} -> ${dir}`);
	}

	const controller = new AbortController();
	const started = Date.now();
	setTimeout(() => controller.abort(), 30);
	const msg = await mailboxModule.waitForMailboxMessage("bg-abort-test", {
		timeoutMs: 5_000,
		pollMs: 1_000,
		signal: controller.signal,
	});
	assert.equal(msg, undefined);
	assert.ok(Date.now() - started < 500, "abort 后应立即退出等待");
});

test("chain: 不破坏 $ 替换模式、不二次展开 {steps.id}、拒绝前向/自引用", () => {
	const rendered = chainModule.renderChainTask(
		"prev={previous}; plan={steps.plan}",
		"price $$100 $& {steps.plan}",
		new Map([["plan", "PLAN_VALUE"]]),
	);
	assert.equal(rendered, "prev=price $$100 $& {steps.plan}; plan=PLAN_VALUE");

	assert.match(
		chainModule.validateChainSteps([
			{ id: "a", task: "use {steps.b}" },
			{ id: "b", task: "work" },
		]) ?? "",
		/自身或后续步骤/,
	);
	assert.match(
		chainModule.validateChainSteps([{ id: "a", task: "use {steps.a}" }]) ?? "",
		/自身或后续步骤/,
	);
});

test("model-config: 大小写不敏感拦截 :MAX 并剥离返回 model 的 :thinking 后缀", () => {
	const parent = { model: { provider: "p", id: "m" }, thinkingLevel: "low" };
	assert.throws(() => modelConfigModule.resolveModelConfig(parent, { model: "p/m:MAX" }), /超过主代理上限/);
	const resolved = modelConfigModule.resolveModelConfig(parent, { model: "p/m:max", thinking: "low" });
	assert.equal(resolved.model, "p/m");
	assert.equal(resolved.thinkingLevel, "low");
});

test("model-scope & model-check & magpie-remote: 转义 ?、尾斜线候选、空 MAGPIE_BASE_URL 回退", () => {
	assert.equal(modelScopeModule.matchesModelPattern("?foo", "?foo"), true);
	assert.equal(modelScopeModule.matchesModelPattern("p/m?v=1", "p/m?v=1"), true);
	assert.equal(modelScopeModule.matchesModelPattern("p/v=1", "p/m?v=1"), false);

	const checked = modelCheckModule.checkModel("anthropic/", [
		{ provider: "openai", id: "gpt-4o" },
		{ provider: "anthropic", id: "claude-sonnet" },
	]);
	assert.equal(checked.ok, false);
	assert.deepEqual(checked.suggestions, ["anthropic/claude-sonnet"]);

	const remote = magpieRemoteModule.readMagpieRemoteConfig(
		{ MAGPIE_BASE_URL: "", MAGPIE_GW_URL: "https://gw.example.com" },
		path.join(tmpRoot, "empty-agent-dir"),
	);
	assert.equal(remote?.baseUrl, "https://gw.example.com");
});

test("agents & lint: tools: [] / [none]、threshold: null、坏 YAML 容错与 lint 无误报", () => {
	const proj = path.join(tmpRoot, "agent-proj");
	const dir = path.join(proj, ".pi", "agents");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "empty-tools.md"),
		"---\nname: empty-tools\ndescription: zero tools\ntools: []\ninputClassifier:\n  model: p/m\n  question: bad?\n  threshold:\n---\nhi\n",
	);
	fs.writeFileSync(
		path.join(dir, "none-list.md"),
		"---\nname: none-list\ndescription: none list\ntools: [none]\n---\nhi\n",
	);
	fs.writeFileSync(path.join(dir, "broken.md"), "---\nname: \"unclosed\n---\nbroken\n");

	const discovered = agentsModule.discoverAgents(proj, "project");
	const emptyTools = discovered.agents.find((a) => a.name === "empty-tools");
	const noneList = discovered.agents.find((a) => a.name === "none-list");
	assert.deepEqual(emptyTools?.tools, []);
	assert.equal(emptyTools?.inputClassifier?.threshold, 0.5);
	assert.deepEqual(noneList?.tools, []);

	const issues = lintModule.lintAgents(
		[
			{
				name: "orch",
				description: "orch",
				tools: undefined,
				allowedSubagents: ["worker"],
				systemPrompt: "",
				source: "user",
				filePath: "",
			},
			{
				name: "worker",
				description: "worker",
				tools: ["read"],
				systemPrompt: "",
				source: "user",
				filePath: "",
			},
		],
		new Set(),
	);
	assert.deepEqual(issues, []);
});

test("output-schema: 原型链隔离、union type 与畸形 schema 容错", () => {
	assert.equal(
		outputSchemaModule.validateAgainstSchema({}, { type: "object", required: ["constructor"] }).length,
		1,
	);
	assert.equal(
		outputSchemaModule.validateAgainstSchema({}, { type: "object", properties: { toString: { type: "string" } } }).length,
		0,
	);
	assert.equal(outputSchemaModule.validateAgainstSchema(null, { type: ["string", "null"] }).length, 0);
	assert.equal(outputSchemaModule.validateAgainstSchema(123, { type: ["string", "null"] }).length, 1);
	assert.equal(outputSchemaModule.validateAgainstSchema("x", { type: "bogus" }).length, 1);
});

test("default-reads: 最后一个文件刚好耗尽预算时不误标 truncated", async () => {
	const dir = path.join(tmpRoot, "reads-exact");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "a.txt"), "1234567890");
	const res = await defaultReadsModule.readDefaultReads(dir, ["a.txt"], { maxTotalBytes: 10 });
	assert.equal(res.truncated, false);
	assert.deepEqual(res.loaded, ["a.txt"]);
});

test("audit-report: 缺失字段与非数值字段不抛异常", () => {
	const summary = auditReportModule.summarizeAudit([
		{ ts: "2026-12-15T00:00:00Z", agent: "worker", exitCode: 1, costUsd: "bad", tokens: null },
	]);
	const formatted = auditReportModule.formatAuditSummary(summary);
	assert.match(formatted, /\$0\.0000/);
});

test("render & format: agentTags / undefined 参数不崩溃，chain/parallel 识别 isFailedResult", () => {
	const theme = { fg: (_c, s) => String(s), bold: (s) => String(s) };
	assert.doesNotThrow(() =>
		renderModule.renderCall({ chain: [{ agentTags: ["fast"], task: "step 1" }] }, theme),
	);
	assert.doesNotThrow(() =>
		renderModule.renderCall({ tasks: [{ agentTags: ["code"] }] }, theme),
	);
	assert.doesNotThrow(() => renderModule.renderCall(undefined, theme));
	assert.doesNotThrow(() => formatModule.formatToolCall("custom_tool", undefined, theme.fg));

	const failedAcceptance = {
		agent: "worker",
		agentSource: "user",
		task: "t",
		exitCode: 0,
		stopReason: "acceptance",
		failureKind: "acceptance",
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 },
	};
	const chainText = renderModule.renderResult(
		{ content: [], details: { mode: "chain", agentScope: "user", projectAgentsDir: null, results: [failedAcceptance] } },
		{ expanded: false },
		theme,
	);
	assert.match(chainText.text, /✗/);
	const parallelText = renderModule.renderResult(
		{ content: [], details: { mode: "parallel", agentScope: "user", projectAgentsDir: null, results: [failedAcceptance] } },
		{ expanded: false },
		theme,
	);
	assert.match(parallelText.text, /✗/);
});

test("artifact & parent-context & acceptance: UTF-8 安全截断、NaN 防护与 abort 不误判超时", async () => {
	const hugeCjk = "汉".repeat(500_000);
	const formatted = artifactModule.formatArtifact({
		sessionId: "s",
		agent: "a",
		task: "t",
		output: hugeCjk,
	});
	assert.equal(formatted.truncated, true);
	assert.equal(formatted.content.includes("\uFFFD"), false);
	assert.ok(Buffer.byteLength(formatted.content, "utf8") <= artifactModule.MAX_ARTIFACT_BYTES);

	const entries = [{ type: "message", message: { role: "user", content: "A".repeat(400) } }];
	assert.equal(parentContextModule.buildParentContext(entries, Number.NaN), undefined);
	assert.equal(parentContextModule.buildParentContext(entries, -1), undefined);
	const ctx = parentContextModule.buildParentContext(entries, 1, 256);
	assert.ok(ctx?.includes("### user\n"), "截断后应保留角色标题");

	const controller = new AbortController();
	controller.abort();
	const acc = await acceptanceModule.runAcceptance({
		command: "true",
		cwd: tmpRoot,
		timeoutMs: 1000,
		signal: controller.signal,
		exec: async () => ({ code: 1, stdout: "", stderr: "", killed: true }),
	});
	assert.equal(acc.timedOut, false);
	assert.equal(acc.passed, false);
});

test("background: 跨进程新写入磁盘的 job 能被实时发现", () => {
	const prevDir = process.env.PI_SUBAGENT_JOB_DIR;
	const jobDir = path.join(tmpRoot, "cross-proc-jobs");
	process.env.PI_SUBAGENT_JOB_DIR = jobDir;
	backgroundModule.reloadBackgroundJobsForTests();
	try {
		// 先触发一次 ensureLoaded()，把 loaded 置为 true
		assert.deepEqual(backgroundModule.listBackgroundJobs(), []);
		fs.mkdirSync(jobDir, { recursive: true });
		const foreignId = "bg-foreign1";
		fs.writeFileSync(
			path.join(jobDir, `${foreignId}.json`),
			JSON.stringify({
				id: foreignId,
				agent: "scout",
				task: "grandchild",
				cwd: tmpRoot,
				sessionId: "s-foreign",
				sessionDir: path.join(jobDir, "sessions", foreignId),
				startedAt: Date.now(),
				status: "completed",
				ownerPid: 999999,
			}),
		);
		assert.equal(backgroundModule.getBackgroundJob(foreignId)?.task, "grandchild");
		assert.ok(backgroundModule.listBackgroundJobs().some((j) => j.id === foreignId));
	} finally {
		backgroundModule.clearBackgroundJobsForTests();
		if (prevDir === undefined) delete process.env.PI_SUBAGENT_JOB_DIR;
		else process.env.PI_SUBAGENT_JOB_DIR = prevDir;
	}
});
