/**
 * 写互斥测试：写任务同仓库串行，只读任务并行。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os, { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);
const writeLock = await jiti.import(new URL("../write-lock.ts", import.meta.url).pathname);
const { getWriteLock, lockFilePath } = writeLock;
const writeLockPath = new URL("../write-lock.ts", import.meta.url).pathname;

test("inferWrites 规则", () => {
	assert.equal(writeLock.inferWrites({ writes: true, tools: ["read"] }), true);
	assert.equal(writeLock.inferWrites({ writes: false, tools: ["read", "edit"] }), false);
	assert.equal(writeLock.inferWrites({ tools: ["read", "edit"] }), true);
	assert.equal(writeLock.inferWrites({ tools: ["read", "write"] }), true);
	assert.equal(writeLock.inferWrites({ tools: ["read", "grep"] }), false);
	assert.equal(writeLock.inferWrites({}), true);
});

test("repoKey 对同一仓库子目录返回相同键", () => {
	const root = fs.mkdtempSync(join(resolve(".temp"), "subagent-repo-"));
	try {
		fs.mkdirSync(join(root, ".git"));
		fs.mkdirSync(join(root, "a", "b"), { recursive: true });
		assert.equal(writeLock.repoKey(join(root, "a")), writeLock.repoKey(join(root, "a", "b")));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

const tools = [];
indexModule.default({
	registerTool: (tool) => tools.push(tool),
	getThinkingLevel: () => "medium",
	registerCommand: () => {},
	exec: async () => ({ code: 0, stdout: "", stderr: "", killed: false }),
});
const tool = tools[0];

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-write-lock-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(join(agentsDir, "writer.md"), `---\nname: writer\ndescription: writer\ntools: read, edit\n---\nprompt\n`);
fs.writeFileSync(join(agentsDir, "reader.md"), `---\nname: reader\ndescription: reader\ntools: read\n---\nprompt\n`);
fs.writeFileSync(
	join(agentsDir, "forced-reader.md"),
	`---\nname: forced-reader\ndescription: forced reader\ntools: read, edit\nwrites: false\n---\nprompt\n`,
);

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-write-lock" },
};
const previousCli = process.env.PI_SUBAGENT_CLI;
function withScript(code) {
	const script = join(dir, `child-${Math.random().toString(36).slice(2)}.cjs`);
	fs.writeFileSync(script, code);
	process.env.PI_SUBAGENT_CLI = script;
	return () => {
		process.env.PI_SUBAGENT_CLI = previousCli ?? "";
	};
}
after(() => {
	process.env.PI_SUBAGENT_CLI = previousCli ?? "";
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-write-lock"), { recursive: true, force: true });
});
const invoke = (agent, cwd) =>
	tool.execute(
		"id",
		{ agent, task: "t", ...(cwd ? { cwd } : {}), agentScope: "project", confirmProjectAgents: true },
		undefined,
		undefined,
		ctx,
	);
const sleepScript =
	'setTimeout(()=>{console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"ok"}],usage:{input:1},stopReason:"stop"}}));process.exit(0);},300);';

test("同仓库写任务串行", async () => {
	const restore = withScript(sleepScript);
	try {
		const started = Date.now();
		await Promise.all([invoke("writer"), invoke("writer")]);
		const elapsed = Date.now() - started;
		assert.ok(elapsed >= 550, `写任务应串行，实际 ${elapsed}ms`);
	} finally {
		restore();
	}
});

test("只读任务并行", async () => {
	const restore = withScript(sleepScript);
	try {
		const started = Date.now();
		await Promise.all([invoke("reader"), invoke("reader")]);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 550, `只读任务应并行，实际 ${elapsed}ms`);
	} finally {
		restore();
	}
});

test("writes:false 可强制只读并行", async () => {
	const restore = withScript(sleepScript);
	try {
		const started = Date.now();
		await Promise.all([invoke("forced-reader"), invoke("forced-reader")]);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 550, `强制只读应并行，实际 ${elapsed}ms`);
	} finally {
		restore();
	}
});

test("不同仓库的写任务并行", async () => {
	const a = fs.mkdtempSync(join(resolve(".temp"), "subagent-repo-a-"));
	const b = fs.mkdtempSync(join(resolve(".temp"), "subagent-repo-b-"));
	fs.mkdirSync(join(a, ".git"));
	fs.mkdirSync(join(b, ".git"));
	const restore = withScript(sleepScript);
	try {
		const started = Date.now();
		await Promise.all([invoke("writer", a), invoke("writer", b)]);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 550, `不同仓库应并行，实际 ${elapsed}ms`);
	} finally {
		restore();
		fs.rmSync(a, { recursive: true, force: true });
		fs.rmSync(b, { recursive: true, force: true });
	}
});

test("同一仓库不同子目录仍串行", async () => {
	const root = fs.mkdtempSync(join(resolve(".temp"), "subagent-repo-sub-"));
	fs.mkdirSync(join(root, ".git"));
	const one = join(root, "one");
	const two = join(root, "two");
	fs.mkdirSync(one);
	fs.mkdirSync(two);
	const restore = withScript(sleepScript);
	try {
		const started = Date.now();
		await Promise.all([invoke("writer", one), invoke("writer", two)]);
		const elapsed = Date.now() - started;
		assert.ok(elapsed >= 550, `同仓库子目录应串行，实际 ${elapsed}ms`);
	} finally {
		restore();
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("跨进程写锁串行", async () => {
	const repo = fs.mkdtempSync(join(resolve(".temp"), "subagent-xproc-repo-"));
	const out = fs.mkdtempSync(join(resolve(".temp"), "subagent-xproc-out-"));
	fs.mkdirSync(join(repo, ".git"));
	const worker = join(repo, "lock-worker.mjs");
	fs.writeFileSync(
		worker,
		[
			'import { createJiti } from "jiti";',
			'import fs from "node:fs";',
			'import { join } from "node:path";',
			'const jiti = createJiti(import.meta.url);',
			'const { getWriteLock } = await jiti.import(process.argv[2]);',
			'const [repo, out, id] = process.argv.slice(3);',
			'const lock = getWriteLock(repo);',
			'await lock.run(async () => {',
			'  fs.writeFileSync(join(out, `start-${id}`), String(Date.now()));',
			'  await new Promise((r) => setTimeout(r, 250));',
			'  fs.writeFileSync(join(out, `end-${id}`), String(Date.now()));',
			'});',
		].join("\n"),
	);
	const run = (id) =>
		new Promise((resolveChild, rejectChild) => {
			const child = spawn(process.execPath, [worker, writeLockPath, repo, out, id], {
				cwd: dir,
				stdio: ["ignore", "ignore", "pipe"],
			});
			let stderr = "";
			child.stderr.on("data", (data) => (stderr += data));
			child.on("close", (code) => (code === 0 ? resolveChild() : rejectChild(new Error(stderr || `exit ${code}`))));
		});
	try {
		await Promise.all([run("1"), run("2")]);
		const events = ["1", "2"]
			.map((id) => ({
				id,
				start: Number(fs.readFileSync(join(out, `start-${id}`), "utf8")),
				end: Number(fs.readFileSync(join(out, `end-${id}`), "utf8")),
			}))
			.sort((a, b) => a.start - b.start);
		assert.ok(
			events[1].start >= events[0].end - 100,
			`跨进程写锁未串行：${JSON.stringify(events)}`,
		);
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
		fs.rmSync(out, { recursive: true, force: true });
		try {
			fs.unlinkSync(lockFilePath(repo));
		} catch {
			// 已释放。
		}
	}
});

test("stale 锁按 PID 清理", async () => {
	const repo = fs.mkdtempSync(join(resolve(".temp"), "subagent-stale-repo-"));
	const file = lockFilePath(repo);
	fs.mkdirSync(dirname(file), { recursive: true });
	fs.writeFileSync(
		file,
		JSON.stringify({ pid: 999999, host: os.hostname(), token: "stale", createdAt: Date.now() }),
	);
	try {
		const started = Date.now();
		const result = await getWriteLock(repo).run(async () => "ok");
		assert.equal(result, "ok");
		assert.ok(Date.now() - started < 2000, "stale 锁应尽快清理");
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
		try {
			fs.unlinkSync(file);
		} catch {
			// 已释放。
		}
	}
});

test("写任务排队时发送等待提示", async () => {
	const updates = [];
	const run = (onUpdate) =>
		tool.execute(
			"id",
			{ agent: "writer", task: "t", agentScope: "project", confirmProjectAgents: true },
			undefined,
			onUpdate,
			ctx,
		);
	const restore = withScript(sleepScript);
	try {
		const first = run(undefined);
		await new Promise((r) => setTimeout(r, 60));
		const second = run((partial) => updates.push(partial.content?.[0]?.text ?? ""));
		await Promise.all([first, second]);
		assert.ok(
			updates.some((text) => text.includes("等待写锁")),
			`应发送等待提示，实际：${JSON.stringify(updates)}`,
		);
	} finally {
		restore();
	}
});

test("本机存活进程的旧锁不会被清理", async () => {
	const repo = fs.mkdtempSync(join(resolve(".temp"), "subagent-live-lock-"));
	const file = lockFilePath(repo);
	fs.mkdirSync(dirname(file), { recursive: true });
	fs.writeFileSync(
		file,
		JSON.stringify({
			pid: process.pid,
			host: os.hostname(),
			token: "live",
			createdAt: Date.now() - 2 * 60 * 60 * 1000,
		}),
	);
	const controller = new AbortController();
	try {
		const started = Date.now();
		const pending = getWriteLock(repo).run(async () => "acquired", controller.signal);
		setTimeout(() => controller.abort(), 150);
		await assert.rejects(pending, /aborted/);
		assert.ok(Date.now() - started < 1000);
		assert.equal(fs.existsSync(file), true, "存活进程的锁不应被删除");
	} finally {
		try {
			fs.unlinkSync(file);
		} catch {
			// 已清理。
		}
		fs.rmSync(repo, { recursive: true, force: true });
	}
});

test("嵌套同仓库写任务立即失败并提示使用 worktree，避免死锁", async () => {
	const key = writeLock.repoKey(dir);
	const prev = process.env[writeLock.HELD_WRITE_LOCKS_ENV];
	process.env[writeLock.HELD_WRITE_LOCKS_ENV] = JSON.stringify([key]);
	try {
		const started = Date.now();
		const r = await invoke("writer");
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /死锁/);
		assert.match(r.content[0].text, /worktree/);
		assert.ok(Date.now() - started < 1000);
	} finally {
		if (prev === undefined) delete process.env[writeLock.HELD_WRITE_LOCKS_ENV];
		else process.env[writeLock.HELD_WRITE_LOCKS_ENV] = prev;
	}
});

test("损坏/空锁文件按短超时清理且校验 createdAt/host 字段", async () => {
	const repo = fs.mkdtempSync(join(resolve(".temp"), "subagent-corrupt-lock-"));
	const file = lockFilePath(repo);
	fs.mkdirSync(dirname(file), { recursive: true });
	fs.writeFileSync(file, "");
	const past = new Date(Date.now() - 10_000);
	fs.utimesSync(file, past, past);
	try {
		const result = await getWriteLock(repo).run(async () => "recovered");
		assert.equal(result, "recovered");
	} finally {
		try {
			fs.unlinkSync(file);
		} catch {
			// 已清理。
		}
		fs.rmSync(repo, { recursive: true, force: true });
	}
});
