/**
 * 真实 pi 子进程冒烟测试（默认跳过）。
 *
 * 运行方式：
 *   PI_SUBAGENT_REAL_SMOKE=1 npm test
 *
 * 需要当前环境已配置 PI_PROVIDER / PI_MODEL；会产生一次很小的模型调用。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);

const enabled = process.env.PI_SUBAGENT_REAL_SMOKE === "1";
const provider = process.env.PI_PROVIDER;
const modelId = process.env.PI_MODEL;
const skip = !enabled
	? "设置 PI_SUBAGENT_REAL_SMOKE=1 后运行"
	: !provider || !modelId
		? "缺少 PI_PROVIDER / PI_MODEL"
		: false;

if (enabled && !skip) {
	const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-real-smoke-"));
	const agentsDir = join(dir, ".pi", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		join(agentsDir, "smoke.md"),
		`---\nname: smoke\ndescription: real smoke fixture\ntools: read\nmaxTurns: 5\n---\nReply with exactly OK.\n`,
	);
	const tools = [];
	indexModule.default({
		registerTool: (tool) => tools.push(tool),
		getThinkingLevel: () => "low",
		registerCommand: () => {},
		exec: async () => ({ code: 0, stdout: "", stderr: "", killed: false }),
	});
	const tool = tools[0];
	const ctx = {
		cwd: dir,
		model: { provider, id: modelId },
		thinkingLevel: "low",
		hasUI: true,
		ui: { confirm: async () => true },
		sessionManager: { getSessionId: () => "test-session-real-smoke" },
	};

	after(() => {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-real-smoke"), { recursive: true, force: true });
	});

	test("真实 pi 子进程返回结果并写入审计", { skip, timeout: 120000 }, async () => {
		const previousArgv1 = process.argv[1];
		process.argv[1] = "";
		try {
			const r = await tool.execute(
				"id",
				{ agent: "smoke", task: "Reply with exactly OK.", agentScope: "project", confirmProjectAgents: true },
				undefined,
				undefined,
				ctx,
			);
			assert.notEqual(r.isError, true, JSON.stringify(r.content));
			assert.match(r.content[0].text, /OK/);
			const audit = join(tmpdir(), "pi-subagent-outputs", "test-session-real-smoke", "runs.jsonl");
			assert.ok(fs.existsSync(audit), "应写入审计");
			const line = JSON.parse(fs.readFileSync(audit, "utf8").trim().split("\n").at(-1));
			assert.equal(line.agent, "smoke");
			assert.equal(line.exitCode, 0);
		} finally {
			process.argv[1] = previousArgv1;
		}
	});
}
