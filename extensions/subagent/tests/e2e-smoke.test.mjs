/**
 * Opt-in 真实模型 E2E 冒烟测试（默认跳过，不消耗 CI 费用）。
 *
 * 手动运行：
 *   PI_SUBAGENT_E2E=1 npm run test:e2e
 * 可选环境变量：
 *   PI_SUBAGENT_E2E_MODEL      指定便宜的测试模型（如 provider/model-id）
 *   PI_SUBAGENT_E2E_TIMEOUT_MS 单用例超时毫秒数（默认 60000，范围 10000~180000）
 *   PI_SUBAGENT_E2E_LIVE=0     跳过 live RPC 冒烟用例
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const DEFAULT_E2E_TIMEOUT_MS = 60_000;
const MIN_E2E_TIMEOUT_MS = 10_000;
const MAX_E2E_TIMEOUT_MS = 180_000;

export function readE2eConfig(env = process.env) {
	const enabled = env.PI_SUBAGENT_E2E === "1";
	const rawTimeout = Number(env.PI_SUBAGENT_E2E_TIMEOUT_MS);
	const timeoutMs = Number.isFinite(rawTimeout)
		? Math.max(MIN_E2E_TIMEOUT_MS, Math.min(MAX_E2E_TIMEOUT_MS, Math.floor(rawTimeout)))
		: DEFAULT_E2E_TIMEOUT_MS;
	const model = env.PI_SUBAGENT_E2E_MODEL?.trim() || undefined;
	const runLive = env.PI_SUBAGENT_E2E_LIVE !== "0";
	return { enabled, timeoutMs, model, runLive };
}

const config = readE2eConfig();

test("e2e-smoke 配置解析默认关闭，超时夹取在安全范围", () => {
	const off = readE2eConfig({});
	assert.equal(off.enabled, false);
	assert.equal(off.timeoutMs, DEFAULT_E2E_TIMEOUT_MS);
	assert.equal(off.model, undefined);
	assert.equal(off.runLive, true);

	const on = readE2eConfig({
		PI_SUBAGENT_E2E: "1",
		PI_SUBAGENT_E2E_MODEL: " openai/gpt-4o-mini ",
		PI_SUBAGENT_E2E_TIMEOUT_MS: "999999",
		PI_SUBAGENT_E2E_LIVE: "0",
	});
	assert.equal(on.enabled, true);
	assert.equal(on.model, "openai/gpt-4o-mini");
	assert.equal(on.timeoutMs, MAX_E2E_TIMEOUT_MS);
	assert.equal(on.runLive, false);

	const low = readE2eConfig({ PI_SUBAGENT_E2E: "1", PI_SUBAGENT_E2E_TIMEOUT_MS: "5" });
	assert.equal(low.timeoutMs, MIN_E2E_TIMEOUT_MS);
});

async function createRealHarness() {
	const jiti = createJiti(import.meta.url);
	const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);
	const liveModule = await jiti.import(new URL("../live-runner.ts", import.meta.url).pathname);
	const backgroundModule = await jiti.import(new URL("../background.ts", import.meta.url).pathname);

	fs.mkdirSync(resolve(".temp"), { recursive: true });
	const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-e2e-"));
	fs.writeFileSync(join(dir, "smoke.txt"), "E2E_SENTINEL_42\n", "utf8");
	const agentsDir = join(dir, ".pi", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		join(agentsDir, "e2e-scout.md"),
		[
			"---",
			"name: e2e-scout",
			"description: Minimal read-only smoke agent",
			"tools: read",
			"maxTurns: 3",
			"thinking: low",
			"extensions: none",
			"skills: none",
			"inheritContextFiles: false",
			"---",
			"Read the requested file and reply concisely with the exact sentinel string.",
		].join("\n"),
	);
	fs.writeFileSync(
		join(agentsDir, "e2e-handback.md"),
		[
			"---",
			"name: e2e-handback",
			"description: Minimal live handback smoke agent",
			"tools: read",
			"handback: true",
			"maxTurns: 3",
			"thinking: low",
			"skills: none",
			"inheritContextFiles: false",
			"---",
			"Read the requested file, then call the handback tool with status done and summary containing the exact sentinel string.",
		].join("\n"),
	);

	const prevJobDir = process.env.PI_SUBAGENT_JOB_DIR;
	const prevTrust = process.env.PI_SUBAGENT_TRUST_PROJECT_AGENTS;
	process.env.PI_SUBAGENT_JOB_DIR = join(dir, "jobs");
	process.env.PI_SUBAGENT_TRUST_PROJECT_AGENTS = "true";

	const tools = [];
	indexModule.default({
		registerTool: (tool) => tools.push(tool),
		getThinkingLevel: () => "low",
		registerCommand: () => {},
		on: () => {},
		exec: async () => ({ code: 0, stdout: "", stderr: "", killed: false }),
		sendMessage: async () => {},
	});
	const subagentTool = tools.find((tool) => tool.name === "subagent");
	const jobsTool = tools.find((tool) => tool.name === "subagent-jobs");
	const sessionId = `e2e-smoke-${Date.now()}`;
	const ctx = {
		cwd: dir,
		thinkingLevel: "low",
		hasUI: false,
		sessionManager: { getSessionId: () => sessionId },
	};

	const cleanup = async () => {
		await liveModule.stopAllLiveSessions();
		if (prevJobDir === undefined) delete process.env.PI_SUBAGENT_JOB_DIR;
		else process.env.PI_SUBAGENT_JOB_DIR = prevJobDir;
		if (prevTrust === undefined) delete process.env.PI_SUBAGENT_TRUST_PROJECT_AGENTS;
		else process.env.PI_SUBAGENT_TRUST_PROJECT_AGENTS = prevTrust;
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(join(tmpdir(), "pi-subagent-outputs", sessionId), { recursive: true, force: true });
	};

	return { subagentTool, jobsTool, backgroundModule, ctx, cleanup };
}

test(
	"真实模型 E2E 冒烟：single 模式读取文件并返回哨兵字符串",
	{ skip: !config.enabled, timeout: config.timeoutMs + 15_000 },
	async () => {
		const harness = await createRealHarness();
		try {
			const result = await harness.subagentTool.execute(
				"e2e-single",
				{
					agent: "e2e-scout",
					task: "Read smoke.txt in the current directory and reply with the exact sentinel token inside it.",
					agentScope: "project",
					confirmProjectAgents: true,
					timeoutMs: config.timeoutMs,
					...(config.model ? { model: config.model } : {}),
				},
				undefined,
				undefined,
				harness.ctx,
			);
			assert.notEqual(result.isError, true, result.content?.[0]?.text);
			assert.match(result.content[0].text, /E2E_SENTINEL_42/);
			const single = result.details?.results?.[0];
			assert.equal(single?.exitCode, 0);
			assert.ok((single?.usage?.input ?? 0) + (single?.usage?.output ?? 0) > 0, "应记录真实模型用量");
		} finally {
			await harness.cleanup();
		}
	},
);

test(
	"真实模型 E2E 冒烟：live RPC + handback 模式返回结构化结果",
	{ skip: !config.enabled || !config.runLive, timeout: config.timeoutMs + 15_000 },
	async () => {
		const harness = await createRealHarness();
		try {
			const started = await harness.subagentTool.execute(
				"e2e-live",
				{
					agent: "e2e-handback",
					task: "Read smoke.txt and submit handback with the exact sentinel string in summary.",
					agentScope: "project",
					confirmProjectAgents: true,
					background: true,
					live: true,
					timeoutMs: config.timeoutMs,
					...(config.model ? { model: config.model } : {}),
				},
				undefined,
				undefined,
				harness.ctx,
			);
			const jobId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
			assert.ok(jobId, started.content[0].text);
			const waited = await harness.jobsTool.execute(
				"e2e-wait",
				{ action: "wait", jobId, timeoutMs: config.timeoutMs },
				undefined,
				undefined,
				harness.ctx,
			);
			assert.match(waited.content[0].text, /E2E_SENTINEL_42/);
			const job = harness.backgroundModule.getBackgroundJob(jobId);
			assert.equal(job?.status, "completed");
			assert.ok(job?.result?.handback?.summary?.includes("E2E_SENTINEL_42"));
			await harness.jobsTool.execute("e2e-close", { action: "close", jobId }, undefined, undefined, harness.ctx);
		} finally {
			await harness.cleanup();
		}
	},
);
