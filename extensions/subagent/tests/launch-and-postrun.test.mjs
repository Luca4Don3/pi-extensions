/**
 * 公共启动规范（launch-spec）与公共后置收尾流水线（post-run）单元测试。
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const launchSpec = await jiti.import(new URL("../launch-spec.ts", import.meta.url).pathname);
const postRun = await jiti.import(new URL("../post-run.ts", import.meta.url).pathname);

function makeAgent(overrides = {}) {
	return {
		name: "worker",
		description: "test worker",
		systemPrompt: "You are a worker.",
		source: "user",
		filePath: "/tmp/worker.md",
		...overrides,
	};
}

function makeResult(overrides = {}) {
	return {
		agent: "worker",
		agentSource: "user",
		task: "do work",
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01, contextTokens: 30, turns: 1 },
		...overrides,
	};
}

test("validateHandbackConfig 检测 extensions: none / tools: none / disallowedTools 冲突", () => {
	assert.equal(launchSpec.validateHandbackConfig(makeAgent({ handback: false })), undefined);
	assert.equal(launchSpec.validateHandbackConfig(makeAgent({ handback: true })), undefined);
	assert.match(
		launchSpec.validateHandbackConfig(makeAgent({ handback: true, extensions: "none" })),
		/extensions: none/,
	);
	assert.match(
		launchSpec.validateHandbackConfig(makeAgent({ handback: true, tools: [] })),
		/tools: none/,
	);
	assert.match(
		launchSpec.validateHandbackConfig(makeAgent({ handback: true, disallowedTools: ["handback"] })),
		/disallowedTools/,
	);
});

test("buildToolArgs 与 buildSharedCliArgs 保持显式/继承/none 与 codemode/handback 语义一致", () => {
	const modelConfig = { model: "openai/gpt-5", thinkingLevel: "medium" };
	// 继承模式默认排除 codemode
	const inheritArgs = launchSpec.buildSharedCliArgs({
		agent: makeAgent({ disallowedTools: ["bash"] }),
		skillCwd: process.cwd(),
		modelConfig,
	});
	assert.deepEqual(inheritArgs.missingSkills, []);
	assert.ok(inheritArgs.args.includes("--no-session"));
	assert.ok(inheritArgs.args.includes("--no-skills"));
	assert.ok(inheritArgs.args.includes("--exclude-tools"));
	const excludeIdx = inheritArgs.args.indexOf("--exclude-tools");
	assert.deepEqual(inheritArgs.args[excludeIdx + 1].split(",").sort(), ["bash", "codemode"]);

	// 显式 tools + extraIncludeTools + handback + codemode
	const explicitArgs = launchSpec.buildToolArgs(
		makeAgent({ tools: ["read"], handback: true, codemode: true }),
		{ extraIncludeTools: ["contact_supervisor"] },
	);
	assert.deepEqual(explicitArgs, ["--tools", "read,codemode,contact_supervisor,handback"]);

	// tools: none 忽略 codemode 且不重复传 --exclude-tools
	const noneArgs = launchSpec.buildToolArgs(makeAgent({ tools: [], codemode: true }));
	assert.deepEqual(noneArgs, ["--no-tools"]);
});

test("writeTempPromptFile 与 cleanupTempPromptFile 创建 0600 文件并安全清理", async () => {
	const { dir, filePath } = await launchSpec.writeTempPromptFile("bad/name:1", "hello prompt", "pi-test-");
	assert.equal(fs.readFileSync(filePath, "utf-8"), "hello prompt");
	assert.equal(path.basename(filePath), "prompt-bad_name_1.md");
	launchSpec.cleanupTempPromptFile(filePath, dir);
	assert.equal(fs.existsSync(filePath), false);
	assert.equal(fs.existsSync(dir), false);
});

test("post-run: applyHandbackContract + applyEmptyOutputCheck + applyOutputSchemaContract 协作", async () => {
	const result = makeResult({
		messages: [
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "handback",
						arguments: { summary: '{"ok":true,"count":2}' },
					},
				],
			},
		],
	});
	postRun.applyHandbackContract(true, result);
	postRun.applyEmptyOutputCheck(result);
	assert.equal(result.failureKind, undefined);
	assert.equal(result.handback?.summary, '{"ok":true,"count":2}');

	await postRun.applyOutputSchemaContract(
		{
			output: "json",
			outputSchema: '{"type":"object","required":["ok","count"],"properties":{"ok":{"type":"boolean"},"count":{"type":"number"}}}',
			cwd: process.cwd(),
		},
		result,
	);
	assert.equal(result.failureKind, undefined);
	assert.deepEqual(result.structuredOutput, { ok: true, count: 2 });

	// 无文本也无 handback 判 empty
	const emptyResult = makeResult();
	postRun.applyEmptyOutputCheck(emptyResult);
	assert.equal(emptyResult.failureKind, "empty");
});

test("post-run: applyAcceptanceContract 失败时写入 acceptance 与错误详情，abort 时跳过", async () => {
	const result = makeResult({
		messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }],
	});
	await postRun.applyAcceptanceContract(
		{
			verify: "npm test",
			verifyTimeoutMs: 5000,
			cwd: process.cwd(),
			exec: async () => ({ stdout: "", stderr: "boom", code: 1, killed: false }),
		},
		result,
	);
	assert.equal(result.failureKind, "acceptance");
	assert.equal(result.acceptance?.passed, false);
	assert.match(result.errorMessage, /boom/);

	const aborted = new AbortController();
	aborted.abort();
	const skippedResult = makeResult({
		messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }],
	});
	let called = false;
	await postRun.applyAcceptanceContract(
		{
			verify: "npm test",
			verifyTimeoutMs: 5000,
			cwd: process.cwd(),
			signal: aborted.signal,
			exec: async () => {
				called = true;
				return { stdout: "", stderr: "", code: 0, killed: false };
			},
		},
		skippedResult,
	);
	assert.equal(called, false);
	assert.equal(skippedResult.acceptance, undefined);
});

test("post-run: recordRunAudit 写入审计记录且不干扰主结果", async () => {
	const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-postrun-audit-"));
	const prevDir = process.env.PI_SUBAGENT_ARTIFACT_DIR;
	process.env.PI_SUBAGENT_ARTIFACT_DIR = tmpHome;
	try {
		const result = makeResult({
			structuredOutput: { ok: true },
			worktree: { branch: "subagent/test", commit: "abc", files: 1 },
		});
		await postRun.recordRunAudit(
			{
				sessionId: "sess-postrun-1",
				agentName: "worker",
				task: "verify audit",
				durationMs: 123,
				maxTurns: 5,
			},
			result,
		);
		const auditFile = path.join(tmpHome, "sess-postrun-1", "runs.jsonl");
		const lines = fs.readFileSync(auditFile, "utf-8").trim().split("\n");
		assert.equal(lines.length, 1);
		const entry = JSON.parse(lines[0]);
		assert.equal(entry.agent, "worker");
		assert.equal(entry.tokens, 30);
		assert.equal(entry.worktreeBranch, "subagent/test");
		assert.equal(entry.structured, true);
	} finally {
		if (prevDir === undefined) delete process.env.PI_SUBAGENT_ARTIFACT_DIR;
		else process.env.PI_SUBAGENT_ARTIFACT_DIR = prevDir;
		fs.rmSync(tmpHome, { recursive: true, force: true });
	}
});
