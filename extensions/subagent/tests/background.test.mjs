/**
 * 后台 subagent 与 subagent-jobs 工具测试（离线，子进程用脚本模拟）。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);
const backgroundModule = await jiti.import(new URL("../background.ts", import.meta.url).pathname);
const mailboxModule = await jiti.import(new URL("../mailbox.ts", import.meta.url).pathname);

const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-background-"));
process.env.PI_SUBAGENT_JOB_DIR = join(dir, "jobs");
const argvFile = join(dir, "argv.json");
process.env.BG_ARGV_FILE = argvFile;
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(
	join(agentsDir, "bg.md"),
	`---\nname: bg\ndescription: background fixture\ntools: read\n---\nReturn a short result.\n`,
);

const tools = [];
const notifications = [];
const previousMailboxJobId = process.env.PI_SUBAGENT_JOB_ID;
process.env.PI_SUBAGENT_JOB_ID = "bg-test-registration";
indexModule.default({
	registerTool: (tool) => tools.push(tool),
	getThinkingLevel: () => "medium",
	registerCommand: () => {},
	on: () => {},
	exec: async () => ({ code: 0, stdout: "", stderr: "", killed: false }),
	sendMessage: async (message, options) => {
		notifications.push({ message, options });
	},
});
if (previousMailboxJobId === undefined) delete process.env.PI_SUBAGENT_JOB_ID;
else process.env.PI_SUBAGENT_JOB_ID = previousMailboxJobId;
const subagentTool = tools.find((tool) => tool.name === "subagent");
const jobsTool = tools.find((tool) => tool.name === "subagent-jobs");
const contactTool = tools.find((tool) => tool.name === "contact_supervisor");
assert.ok(subagentTool);
assert.ok(jobsTool);
assert.ok(contactTool);

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-background" },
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
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-background"), { recursive: true, force: true });
	delete process.env.BG_ARGV_FILE;
	delete process.env.PI_SUBAGENT_JOB_DIR;
});
const invoke = (args) =>
	subagentTool.execute("id", { agent: "bg", task: "t", agentScope: "project", confirmProjectAgents: true, ...args }, undefined, undefined, ctx);
const jobs = (args) => jobsTool.execute("id", args, undefined, undefined, ctx);
const delayedMessage = (text, ms) =>
	`setTimeout(()=>{console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:${JSON.stringify(text)}}],usage:{input:1},stopReason:"stop"}}));},${ms});`;

test("background 立即返回 jobId，wait 取得结果并发送通知", async () => {
	const restore = withScript(delayedMessage("BG_DONE", 250));
	try {
		const started = await invoke({ background: true });
		assert.match(started.content[0].text, /bg-[a-z0-9]+/);
		const jobId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
		assert.ok(jobId);
		const running = await jobs({ action: "status", jobId });
		assert.match(running.content[0].text, /running|completed/);
		const waited = await jobs({ action: "wait", jobId, timeoutMs: 5000 });
		assert.match(waited.content[0].text, /BG_DONE/);
		assert.match(waited.content[0].text, /completed/);
		assert.ok(notifications.length >= 1);
		assert.match(notifications[0].message.content, /BG_DONE/);
		assert.equal(notifications[0].options.triggerTurn, true);
	} finally {
		restore();
	}
});

test("background + chain 被拒绝", async () => {
	const result = await invoke({
		background: true,
		task: undefined,
		chain: [{ agent: "bg", task: "a" }],
	});
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /background 仅支持 single/);
});

test("cancel 请求会终止运行中的后台任务", async () => {
	const restore = withScript('process.on("SIGTERM",()=>process.exit(0));setInterval(()=>{},1000);');
	try {
		const started = await invoke({ background: true });
		const jobId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
		assert.ok(jobId);
		await new Promise((resolve) => setTimeout(resolve, 100));
		const cancelled = await jobs({ action: "interrupt", jobId });
		assert.match(cancelled.content[0].text, /已请求取消/);
		const waited = await jobs({ action: "wait", jobId, timeoutMs: 5000 });
		assert.match(waited.content[0].text, /cancelled/);
	} finally {
		restore();
	}
});

test("taskId 续聊复用同一个子会话", async () => {
	const argvScript = `const fs=require("node:fs");fs.writeFileSync(process.env.BG_ARGV_FILE, JSON.stringify(process.argv));${delayedMessage("RESUMED", 120)}`;
	const restore = withScript(argvScript);
	try {
		const started = await invoke({ background: true });
		const jobId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
		assert.ok(jobId);
		await jobs({ action: "wait", jobId, timeoutMs: 5000 });
		const firstArgv = JSON.parse(fs.readFileSync(argvFile, "utf8"));
		const firstSession = firstArgv[firstArgv.indexOf("--session-id") + 1];
		assert.ok(firstSession);
		const resumed = await subagentTool.execute(
			"id",
			{ taskId: jobId, task: "follow up", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			ctx,
		);
		assert.match(resumed.content[0].text, /RESUMED/);
		const secondArgv = JSON.parse(fs.readFileSync(argvFile, "utf8"));
		assert.equal(secondArgv[secondArgv.indexOf("--session-id") + 1], firstSession);
	} finally {
		restore();
	}
});

test("后台任务同样受项目 agent 确认约束", async () => {
	const before = notifications.length;
	const result = await subagentTool.execute(
		"id",
		{ agent: "bg", task: "t", agentScope: "project", confirmProjectAgents: true, background: true },
		undefined,
		undefined,
		{ ...ctx, hasUI: false },
	);
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /需要确认|没有可用 UI/);
	assert.equal(notifications.length, before);
});

test("job 元数据可从磁盘恢复并标记旧运行任务为 interrupted", async () => {
	const restore = withScript(delayedMessage("PERSISTED", 100));
	try {
		const started = await invoke({ background: true });
		const jobId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
		assert.ok(jobId);
		await jobs({ action: "wait", jobId, timeoutMs: 5000 });
		backgroundModule.reloadBackgroundJobsForTests();
		const loaded = backgroundModule.getBackgroundJob(jobId);
		assert.ok(loaded);
		assert.equal(loaded.status, "completed");
		assert.match(loaded.resultText, /PERSISTED/);
		assert.ok(loaded.sessionId);
	} finally {
		restore();
	}
});

test("加载时把旧 running 记录标记为 interrupted", () => {
	const jobDir = join(dir, "jobs");
	fs.mkdirSync(jobDir, { recursive: true });
	const id = "bg-interrupted-check";
	fs.writeFileSync(
		join(jobDir, `${id}.json`),
		JSON.stringify({
			id,
			agent: "bg",
			task: "old",
			cwd: dir,
			sessionId: "sub-old",
			sessionDir: join(jobDir, "sessions", id),
			startedAt: Date.now(),
			status: "running",
		}),
	);
	backgroundModule.reloadBackgroundJobsForTests();
	const loaded = backgroundModule.getBackgroundJob(id);
	assert.ok(loaded);
	assert.equal(loaded.status, "interrupted");
});

test("嵌套后台 job 记录 parentJobId", async () => {
	const previous = process.env.PI_SUBAGENT_JOB_ID;
	process.env.PI_SUBAGENT_JOB_ID = "bg-parent-test";
	const restore = withScript(delayedMessage("CHILD", 80));
	try {
		const started = await invoke({ background: true });
		const jobId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
		assert.ok(jobId);
		const job = backgroundModule.getBackgroundJob(jobId);
		assert.equal(job.parentJobId, "bg-parent-test");
		await jobs({ action: "wait", jobId, timeoutMs: 5000 });
	} finally {
		restore();
		if (previous === undefined) delete process.env.PI_SUBAGENT_JOB_ID;
		else process.env.PI_SUBAGENT_JOB_ID = previous;
	}
});

test("send 将任务排队，当前 job 完成后自动续聊", async () => {
	const script = `let input="";process.stdin.on("data",d=>input+=d);process.stdin.on("end",()=>{setTimeout(()=>{console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"OUT:"+input.slice(-12)}],usage:{input:1},stopReason:"stop"}}));},150);});`;
	const restore = withScript(script);
	try {
		const started = await invoke({ background: true, task: "first" });
		const firstId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
		assert.ok(firstId);
		const queued = await jobs({ action: "send", jobId: firstId, task: "follow-up" });
		assert.match(queued.content[0].text, /已排队/);
		await jobs({ action: "wait", jobId: firstId, timeoutMs: 5000 });
		let secondId;
		for (let i = 0; i < 20 && !secondId; i++) {
			const list = await jobs({ action: "list" });
			const ids = [...list.content[0].text.matchAll(/bg-[a-z0-9]+/g)].map((match) => match[0]);
			secondId = ids.find((id) => id !== firstId);
			if (!secondId) await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.ok(secondId, "应自动启动排队任务");
		const second = await jobs({ action: "wait", jobId: secondId, timeoutMs: 5000 });
		assert.match(second.content[0].text, /follow-up/);
		assert.match(second.content[0].text, /parent=/);
	} finally {
		restore();
	}
});

test("tree 展示父子层级，message 写入 mailbox", async () => {
	const parent = backgroundModule.createBackgroundJob("bg", "parent task");
	const child = backgroundModule.createBackgroundJob("bg", "child task", { parentJobId: parent.id });
	assert.equal(child.rootJobId, parent.rootJobId);
	assert.equal(child.depth, parent.depth + 1);
	assert.ok(child.path.startsWith(`${parent.path}/`));
	const graph = await jobs({ action: "graph" });
	const graphRows = JSON.parse(graph.content[0].text);
	assert.equal(graphRows.find((row) => row.id === child.id)?.parentJobId, parent.id);
	const tree = await jobs({ action: "tree" });
	assert.match(tree.content[0].text, new RegExp(parent.id));
	assert.match(tree.content[0].text, new RegExp(child.id));
	assert.match(tree.content[0].text, /parent task/);
	const message = await jobs({
		action: "message",
		jobId: parent.id,
		text: "team note",
		fromJobId: child.id,
	});
	assert.match(message.content[0].text, /mailbox/);
	const status = await jobs({ action: "status", jobId: parent.id });
	assert.match(status.content[0].text, /mailbox \(1\):/);
	assert.match(status.content[0].text, /team note/);
	await jobs({ action: "cancel", jobId: parent.id });
	await jobs({ action: "cancel", jobId: child.id });
});

test("子代理可通过 mailbox 工具回传消息，父代理可 inbox/wait_agent", async () => {
	const job = backgroundModule.createBackgroundJob("bg", "mailbox task");
	const messageTool = tools.find((tool) => tool.name === "subagent-message");
	const inboxTool = tools.find((tool) => tool.name === "subagent-inbox");
	assert.ok(messageTool && inboxTool);
	const peer = backgroundModule.createBackgroundJob("bg", "peer task");
	const previous = process.env.PI_SUBAGENT_JOB_ID;
	process.env.PI_SUBAGENT_JOB_ID = job.id;
	try {
		const sent = await messageTool.execute("id", { text: "child report" }, undefined, undefined, ctx);
		assert.match(sent.content[0].text, /消息已发送/);
		const waited = await jobs({ action: "wait_agent", jobId: job.id, fromJobId: job.id, afterTs: 0, timeoutMs: 500 });
		assert.match(waited.content[0].text, /child report/);
		const peerSent = await messageTool.execute("id", { text: "peer note", to: peer.id }, undefined, undefined, ctx);
		assert.match(peerSent.content[0].text, new RegExp(peer.id));
		const peerInbox = await jobs({ action: "inbox", jobId: peer.id });
		assert.match(peerInbox.content[0].text, /peer note/);
		const inbox = await jobs({ action: "inbox", jobId: job.id });
		assert.match(inbox.content[0].text, /child report/);
		const parentSent = await jobs({ action: "message", jobId: job.id, text: "parent note" });
		assert.match(parentSent.content[0].text, /mailbox/);
		const childInbox = await inboxTool.execute("id", {}, undefined, undefined, ctx);
		assert.match(childInbox.content[0].text, /parent note/);
	} finally {
		if (previous === undefined) delete process.env.PI_SUBAGENT_JOB_ID;
		else process.env.PI_SUBAGENT_JOB_ID = previous;
	}
});

test("contact_supervisor 写入问题并等待父代理 reply", async () => {
	const jobId = "bg-supervisor-direct";
	const previous = process.env.PI_SUBAGENT_JOB_ID;
	process.env.PI_SUBAGENT_JOB_ID = jobId;
	try {
		setTimeout(() => {
			mailboxModule.appendMailboxMessage(jobId, {
				from: "parent",
				to: jobId,
				text: "批准",
				kind: "reply",
				replyTo: "call-direct",
			});
		}, 50);
		const result = await contactTool.execute(
			"call-direct",
			{ question: "可以继续吗？" },
			undefined,
			undefined,
			ctx,
		);
		assert.match(result.content[0].text, /批准/);
		assert.equal(result.details.questionId, "call-direct");
	} finally {
		if (previous === undefined) delete process.env.PI_SUBAGENT_JOB_ID;
		else process.env.PI_SUBAGENT_JOB_ID = previous;
	}
});

test("后台子代理提问会通知父代理，reply 后任务继续", async () => {
	const restore = withScript(`
		console.log(JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "call-notify", name: "contact_supervisor", arguments: { question: "请批准" } }],
				usage: { input: 1 },
				stopReason: "toolUse",
			},
		}));
		setTimeout(() => {
			console.log(JSON.stringify({
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text: "继续完成" }], usage: { input: 1 }, stopReason: "stop" },
			}));
		}, 300);
	`);
	try {
		const before = notifications.length;
		const started = await invoke({ background: true });
		const jobId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
		assert.ok(jobId);
		let question;
		for (let i = 0; i < 40 && !question; i++) {
			await new Promise((resolve) => setTimeout(resolve, 50));
			question = notifications.slice(before).find((item) => item.message?.customType === "subagent-question");
		}
		assert.ok(question, "没有收到 supervisor 提问通知");
		assert.equal(question.message.details.jobId, jobId);
		assert.equal(question.message.details.questionId, "call-notify");
		mailboxModule.appendMailboxMessage(jobId, {
			from: jobId,
			to: "parent",
			text: "请批准",
			kind: "question",
			questionId: "call-notify",
		});
		const waiting = await jobs({ action: "status", jobId });
		assert.match(waiting.content[0].text, /待回复问题/);
		const replied = await jobs({ action: "reply", jobId, replyTo: "call-notify", text: "批准" });
		assert.equal(replied.isError, false);
		const done = await jobs({ action: "wait", jobId, timeoutMs: 3000 });
		assert.match(done.content[0].text, /继续完成/);
	} finally {
		restore();
	}
});

test("owner 仍存活时不把跨进程读取的 running job 标为 interrupted", () => {
	const jobDir = join(dir, "jobs");
	fs.mkdirSync(jobDir, { recursive: true });
	const id = "bg-owner-alive";
	fs.writeFileSync(
		join(jobDir, `${id}.json`),
		JSON.stringify({
			id,
			agent: "bg",
			task: "live owner",
			cwd: dir,
			sessionId: "sub-owner",
			sessionDir: join(jobDir, "sessions", id),
			startedAt: Date.now(),
			status: "running",
			ownerPid: process.pid,
		}),
	);
	backgroundModule.reloadBackgroundJobsForTests();
	const loaded = backgroundModule.getBackgroundJob(id);
	assert.ok(loaded);
	assert.equal(loaded.status, "running");
});

test("owner 已退出时仍标记 interrupted", () => {
	const jobDir = join(dir, "jobs");
	fs.mkdirSync(jobDir, { recursive: true });
	const id = "bg-owner-dead";
	fs.writeFileSync(
		join(jobDir, `${id}.json`),
		JSON.stringify({
			id,
			agent: "bg",
			task: "dead owner",
			cwd: dir,
			sessionId: "sub-dead",
			sessionDir: join(jobDir, "sessions", id),
			startedAt: Date.now(),
			status: "running",
			ownerPid: 99999999,
		}),
	);
	backgroundModule.reloadBackgroundJobsForTests();
	const loaded = backgroundModule.getBackgroundJob(id);
	assert.ok(loaded);
	assert.equal(loaded.status, "interrupted");
});

test("普通后台任务回传 worktree 分支与失败 errorMessage", () => {
	const job = backgroundModule.createBackgroundJob("bg", "wt task");
	backgroundModule.completeBackgroundJob(job, {
		agent: "bg",
		agentSource: "project",
		task: "wt task",
		exitCode: 1,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		failureKind: "acceptance",
		stopReason: "acceptance",
		errorMessage: "验收命令失败",
		worktree: { path: "/tmp/wt", repo: dir, branch: "pi-agent-abc", mergeCommand: "git merge pi-agent-abc" },
	});
	assert.equal(job.status, "failed");
	assert.equal(job.error, "验收命令失败");
	assert.equal(job.worktreeBranch, "pi-agent-abc");
	assert.equal(job.worktreeMergeCommand, "git merge pi-agent-abc");
});

test("已结束任务拒绝 reply 且 wait_agent 立即返回", async () => {
	const job = backgroundModule.createBackgroundJob("bg", "done job");
	backgroundModule.completeBackgroundJob(job, {
		agent: "bg",
		agentSource: "project",
		task: "done job",
		exitCode: 0,
		messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 },
	});
	const rep = await jobs({ action: "reply", jobId: job.id, replyTo: "q1", text: "hi" });
	assert.equal(rep.isError, true);
	assert.match(rep.content[0].text, /不在运行中/);

	const started = Date.now();
	const waited = await jobs({ action: "wait_agent", jobId: job.id, timeoutMs: 5000 });
	assert.equal(waited.isError, true);
	assert.match(waited.content[0].text, /已结束/);
	assert.ok(Date.now() - started < 1000);
});

test("subagent-message 按 agent 名称寻址优先匹配唯一运行中的任务", async () => {
	const old1 = backgroundModule.createBackgroundJob("unique-worker", "old1");
	backgroundModule.completeBackgroundJob(old1, {
		agent: "unique-worker",
		agentSource: "project",
		task: "old1",
		exitCode: 0,
		messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 },
	});
	const active = backgroundModule.createBackgroundJob("unique-worker", "active");
	const sender = backgroundModule.createBackgroundJob("sender-agent", "send");
	const messageTool = tools.find((t) => t.name === "subagent-message");
	const previous = process.env.PI_SUBAGENT_JOB_ID;
	process.env.PI_SUBAGENT_JOB_ID = sender.id;
	try {
		const res = await messageTool.execute("id", { text: "hello active", to: "unique-worker" }, undefined, undefined, ctx);
		assert.match(res.content[0].text, new RegExp(active.id));
	} finally {
		if (previous === undefined) delete process.env.PI_SUBAGENT_JOB_ID;
		else process.env.PI_SUBAGENT_JOB_ID = previous;
		await jobs({ action: "cancel", jobId: active.id });
		await jobs({ action: "cancel", jobId: sender.id });
	}
});
