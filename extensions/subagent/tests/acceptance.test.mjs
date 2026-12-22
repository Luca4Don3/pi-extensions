/**
 * 验收命令（acceptance.ts）与 agent verify 集成测试。
 *
 * 纯函数用 mock exec 验证；集成测试用 fake 子进程 + 真实 shell 命令，不调用模型。
 */

import { execFile } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { shellInvocation, resolveAcceptanceTimeout, runAcceptance, DEFAULT_ACCEPTANCE_TIMEOUT_MS } = await jiti.import(
	new URL("../acceptance.ts", import.meta.url).pathname,
);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);

test("shellInvocation 按平台包装命令", () => {
	assert.deepEqual(shellInvocation("npm test", "linux"), { command: "sh", args: ["-c", "npm test"] });
	assert.deepEqual(shellInvocation("npm test", "darwin"), { command: "sh", args: ["-c", "npm test"] });
	assert.deepEqual(shellInvocation("npm test", "win32"), {
		command: "cmd.exe",
		args: ["/d", "/s", "/c", "npm test"],
	});
	assert.deepEqual(shellInvocation("npm test", "linux", ["SECRET_KEY", "BAD;KEY"]), {
		command: "sh",
		args: ["-c", "unset SECRET_KEY 2>/dev/null; npm test"],
	});
	assert.deepEqual(shellInvocation("npm test", "win32", ["SECRET_KEY"]), {
		command: "cmd.exe",
		args: ["/d", "/s", "/c", 'set "SECRET_KEY=" & npm test'],
	});
});

test("resolveAcceptanceTimeout 使用默认值并夹取范围", () => {
	assert.equal(resolveAcceptanceTimeout({}), DEFAULT_ACCEPTANCE_TIMEOUT_MS);
	assert.equal(resolveAcceptanceTimeout({ verifyTimeoutMs: 2000 }), 2000);
	assert.equal(resolveAcceptanceTimeout({ verifyTimeoutMs: 100 }), 1000);
	assert.equal(resolveAcceptanceTimeout({ verifyTimeoutMs: 10 * 60 * 1000 }), 10 * 60 * 1000);
	assert.equal(resolveAcceptanceTimeout({ verifyTimeoutMs: 20 * 60 * 1000 }), 15 * 60 * 1000);
});

test("runAcceptance 判定通过、失败与超时，并保留输出尾部", async () => {
	const calls = [];
	const exec = async (command, args, options) => {
		calls.push({ command, args, options });
		return { code: 0, stdout: "ok", stderr: "", killed: false };
	};
	const passed = await runAcceptance({ command: "test", cwd: "/tmp", timeoutMs: 5000, exec });
	assert.equal(passed.passed, true);
	assert.equal(passed.output, "ok");
	assert.equal(calls[0].command, "sh");

	const failed = await runAcceptance({
		command: "test",
		cwd: "/tmp",
		timeoutMs: 5000,
		exec: async () => ({ code: 3, stdout: "", stderr: "boom", killed: false }),
	});
	assert.equal(failed.passed, false);
	assert.equal(failed.exitCode, 3);
	assert.equal(failed.output, "boom");

	const killed = await runAcceptance({
		command: "test",
		cwd: "/tmp",
		timeoutMs: 5000,
		exec: async () => ({ code: 143, stdout: "", stderr: "", killed: true }),
	});
	assert.equal(killed.passed, false);
	assert.equal(killed.timedOut, true);

	const long = await runAcceptance({
		command: "test",
		cwd: "/tmp",
		timeoutMs: 5000,
		exec: async () => ({ code: 1, stdout: "前".repeat(5000), stderr: "", killed: false }),
	});
	assert.ok(long.output.length <= 4100, "输出尾部应被限制");
	assert.ok(long.output.startsWith("…"));
});

const tools = [];
// 用真实子进程模拟宿主的 pi.exec，验证验收命令确实被执行。
const fakeExec = (command, args, options) =>
	new Promise((resolveExec) => {
		execFile(
			command,
			args,
			{ cwd: options.cwd, timeout: options.timeout, maxBuffer: options.maxBuffer, signal: options.signal },
			(error, stdout, stderr) => {
				const killed = error?.killed === true || error?.signal !== undefined;
				const code = typeof error?.code === "number" ? error.code : error ? 143 : 0;
				resolveExec({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), killed });
			},
		);
	});
indexModule.default({
	registerTool: (tool) => tools.push(tool),
	getThinkingLevel: () => "medium",
	registerCommand: () => {},
	exec: fakeExec,
});
const tool = tools[0];

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-acceptance-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(
	join(agentsDir, "verify-ok.md"),
	`---\nname: verify-ok\ndescription: ok\ntools: read\nverify: node --version\n---\nprompt\n`,
);
fs.writeFileSync(
	join(agentsDir, "verify-fail.md"),
	`---\nname: verify-fail\ndescription: fail\ntools: read\nverify: sh -c "exit 3"\n---\nprompt\n`,
);
fs.writeFileSync(
	join(agentsDir, "verify-slow.md"),
	`---\nname: verify-slow\ndescription: slow\ntools: read\nverify: sleep 5\nverifyTimeoutMs: 1000\n---\nprompt\n`,
);
fs.writeFileSync(
	join(agentsDir, "no-verify.md"),
	`---\nname: no-verify\ndescription: none\ntools: read\n---\nprompt\n`,
);

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-acceptance" },
};
function withScript(code) {
	const script = join(dir, `child-${Math.random().toString(36).slice(2)}.cjs`);
	fs.writeFileSync(script, code);
	const previous = process.env.PI_SUBAGENT_CLI;
	process.env.PI_SUBAGENT_CLI = script;
	return () => {
		if (previous === undefined) delete process.env.PI_SUBAGENT_CLI;
		else process.env.PI_SUBAGENT_CLI = previous;
	};
}
after(() => {
	delete process.env.PI_SUBAGENT_CLI;
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-acceptance"), { recursive: true, force: true });
});
const invoke = (params) =>
	tool.execute("id", { agentScope: "project", confirmProjectAgents: true, ...params }, undefined, undefined, ctx);
const successScript =
	'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"done"}],usage:{input:1},stopReason:"stop"}}));';

test("verify 通过：结果保留 acceptance 且不算失败", async () => {
	const restore = withScript(successScript);
	try {
		const r = await invoke({ agent: "verify-ok", task: "ok" });
		assert.notEqual(r.isError, true);
		assert.equal(r.details.results[0].acceptance.passed, true);
		assert.equal(r.details.results[0].failureKind, undefined);
	} finally {
		restore();
	}
});

test("verify 失败：failureKind=acceptance 并带上退出码", async () => {
	const restore = withScript(successScript);
	try {
		const r = await invoke({ agent: "verify-fail", task: "fail" });
		assert.equal(r.isError, true);
		assert.equal(r.details.results[0].failureKind, "acceptance");
		assert.equal(r.details.results[0].acceptance.exitCode, 3);
		assert.match(r.content[0].text, /验收命令失败/);
	} finally {
		restore();
	}
});

test("verify 超时：timedOut 且判失败", async () => {
	const restore = withScript(successScript);
	try {
		const r = await invoke({ agent: "verify-slow", task: "slow" });
		assert.equal(r.isError, true);
		assert.equal(r.details.results[0].failureKind, "acceptance");
		assert.equal(r.details.results[0].acceptance.timedOut, true);
	} finally {
		restore();
	}
});

test("未声明 verify 的 agent 不执行验收", async () => {
	const restore = withScript(successScript);
	try {
		const r = await invoke({ agent: "no-verify", task: "none" });
		assert.notEqual(r.isError, true);
		assert.equal(r.details.results[0].acceptance, undefined);
	} finally {
		restore();
	}
});
