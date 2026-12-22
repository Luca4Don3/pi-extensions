/**
 * 父会话实时状态流单元测试与伪 CLI / 伪 RPC 集成测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const liveStatus = await jiti.import(new URL("../live-status.ts", import.meta.url).pathname);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);
const liveModule = await jiti.import(new URL("../live-runner.ts", import.meta.url).pathname);

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-live-status-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(
	join(agentsDir, "watcher.md"),
	`---\nname: watcher\ndescription: status stream fixture\ntools: read\n---\nWork with progress.\n`,
);

after(async () => {
	await liveModule.stopAllLiveSessions();
	liveStatus.clearParentStatusSink();
	fs.rmSync(dir, { recursive: true, force: true });
});

test("formatParentStatusText 与 formatParentWidgetLines 正确格式化多任务并限制行数", () => {
	assert.equal(liveStatus.formatParentStatusText([]), undefined);
	assert.equal(liveStatus.formatParentWidgetLines([]), undefined);

	const now = 10_000;
	const one = [
		{
			id: "bg-1",
			agent: "scout",
			status: "running",
			live: true,
			startedAt: 8_000,
			liveProgress: { phase: "tool", currentTool: "read", turns: 2, lastText: "scanning files", updatedAt: now },
		},
	];
	const status1 = liveStatus.formatParentStatusText(one);
	assert.match(status1, /subagent: 1 running \(scout · tool:read · 2t · scanning files\)/);
	const widget1 = liveStatus.formatParentWidgetLines(one, now);
	assert.equal(widget1.length, 2);
	assert.match(widget1[0], /Subagents running \(1\):/);
	assert.match(widget1[1], /bg-1 \[scout · live\] tool:read · 2t \(2\.0s\) — scanning files/);

	const six = Array.from({ length: 6 }, (_, i) => ({
		id: `bg-${i}`,
		agent: `a${i}`,
		status: "running",
		startedAt: now - 1000,
	}));
	const status6 = liveStatus.formatParentStatusText(six);
	assert.match(status6, /subagent: 6 running \(a0, a1, a2 \+3\)/);
	const widget6 = liveStatus.formatParentWidgetLines(six, now);
	assert.equal(widget6.length, 7); // header + 5 items + "+1 more"
	assert.match(widget6[6], /\+1 more/);
});

test("extractProgressFromResult 与 extractProgressFromRpcEvent 提取工具、轮次与预览", () => {
	const fromResult = liveStatus.extractProgressFromResult(
		{
			agent: "scout",
			agentSource: "project",
			task: "t",
			exitCode: 0,
			stderr: "",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 3 },
			messages: [
				{
					role: "assistant",
					content: [
						{ type: "text", text: "checking modules" },
						{ type: "toolCall", name: "grep", arguments: {} },
					],
				},
			],
		},
		undefined,
	);
	assert.equal(fromResult.phase, "tool");
	assert.equal(fromResult.currentTool, "grep");
	assert.equal(fromResult.turns, 3);
	assert.equal(fromResult.lastText, "checking modules");

	const waiting = liveStatus.extractProgressFromResult(
		{
			agent: "scout",
			agentSource: "project",
			task: "t",
			exitCode: 0,
			stderr: "",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			messages: [],
		},
		"等待写锁：同仓库写任务串行",
	);
	assert.equal(waiting.phase, "waiting");

	const p1 = liveStatus.extractProgressFromRpcEvent({ type: "tool_execution_start", toolName: "bash" });
	assert.equal(p1.phase, "tool");
	assert.equal(p1.currentTool, "bash");
	const p2 = liveStatus.extractProgressFromRpcEvent({ type: "tool_execution_end" }, p1);
	assert.equal(p2.phase, "thinking");
	assert.equal(p2.currentTool, undefined);
	const p3 = liveStatus.extractProgressFromRpcEvent(
		{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial done" }] } },
		p2,
	);
	assert.equal(p3.turns, 1);
	assert.equal(p3.lastText, "partial done");
});

test("syncParentLiveStatus 节流高频更新并在任务全部清空时立即清除状态栏与 widget", () => {
	const statuses = [];
	const widgets = [];
	liveStatus.attachParentStatusSink({
		setStatus: (key, text) => statuses.push({ key, text }),
		setWidget: (key, lines) => widgets.push({ key, lines }),
	});
	try {
		const job = {
			id: "bg-t1",
			agent: "scout",
			status: "running",
			ownerPid: process.pid,
			startedAt: Date.now(),
			liveProgress: { phase: "starting", updatedAt: Date.now() },
		};
		liveStatus.syncParentLiveStatus([job], true, 500);
		assert.equal(statuses.length, 1);
		assert.match(statuses[0].text, /scout/);

		// 节流窗口内的连续更新不会立刻重绘
		job.liveProgress = { phase: "tool", currentTool: "read", updatedAt: Date.now() };
		liveStatus.syncParentLiveStatus([job], false, 500);
		assert.equal(statuses.length, 1);

		// 任务结束时立即清空
		job.status = "completed";
		liveStatus.syncParentLiveStatus([job], false, 500);
		assert.equal(statuses.at(-1).text, undefined);
		assert.equal(widgets.at(-1).lines, undefined);
	} finally {
		liveStatus.clearParentStatusSink();
	}
});

test("live RPC 后台运行期间实时推送 tool/文本进度到父会话 UI，结束后自动清空", async () => {
	const rpc = join(dir, "fake-rpc-stream.cjs");
	fs.writeFileSync(
		rpc,
		`const readline=require("node:readline");let messages=[];
const out=o=>process.stdout.write(JSON.stringify(o)+"\\n");
const assistant=text=>({role:"assistant",content:[{type:"text",text}],usage:{input:1,output:1,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:"stop",provider:"test",model:"test",api:"test",timestamp:Date.now()});
readline.createInterface({input:process.stdin}).on("line",line=>{
	let c;try{c=JSON.parse(line)}catch{return}
	const id=c.id;if(!id)return;
	if(c.type==="prompt"){
		out({id,type:"response",command:"prompt",success:true,data:{disposition:"started"}});
		messages.push({role:"user",content:c.message,timestamp:Date.now()});
		setTimeout(()=>{out({type:"tool_execution_start",toolName:"read"});},20);
		setTimeout(()=>{out({type:"tool_execution_end",toolName:"read"});},180);
		setTimeout(()=>{
			messages.push(assistant("STREAM_DONE"));
			out({type:"message_end",message:messages.at(-1)});
			out({type:"agent_settled",aborted:false});
		},360);
	}
	else if(c.type==="get_messages")out({id,type:"response",command:"get_messages",success:true,data:{messages}});
	else if(c.type==="abort"){out({id,type:"response",command:"abort",success:true});out({type:"agent_settled",aborted:true})}
	else out({id,type:"response",command:c.type,success:true});
});
process.on("SIGTERM",()=>process.exit(0));`,
	);

	const prevRpc = process.env.PI_SUBAGENT_RPC_CLI;
	const prevJobDir = process.env.PI_SUBAGENT_JOB_DIR;
	process.env.PI_SUBAGENT_RPC_CLI = rpc;
	process.env.PI_SUBAGENT_JOB_DIR = join(dir, "jobs-rpc");

	const statusLog = [];
	const widgetLog = [];
	const tools = [];
	indexModule.default({
		registerTool: (tool) => tools.push(tool),
		getThinkingLevel: () => "medium",
		registerCommand: () => {},
		on: () => {},
		exec: async () => ({ code: 0, stdout: "", stderr: "", killed: false }),
		sendMessage: async () => {},
	});
	const subagentTool = tools.find((tool) => tool.name === "subagent");
	const jobsTool = tools.find((tool) => tool.name === "subagent-jobs");
	const ctx = {
		cwd: dir,
		model: { provider: "test", id: "offline" },
		thinkingLevel: "medium",
		hasUI: true,
		ui: {
			confirm: async () => true,
			setStatus: (_key, text) => statusLog.push(text),
			setWidget: (_key, lines) => widgetLog.push(lines),
		},
		sessionManager: { getSessionId: () => "test-session-live-status" },
	};

	try {
		const started = await subagentTool.execute(
			"id",
			{
				agent: "watcher",
				task: "inspect repo",
				agentScope: "project",
				confirmProjectAgents: true,
				background: true,
				live: true,
			},
			undefined,
			undefined,
			ctx,
		);
		const jobId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
		assert.ok(jobId);

		// 等待 tool_execution_start 到达后查询 status
		await new Promise((r) => setTimeout(r, 90));
		const midStatus = await jobsTool.execute("id", { action: "status", jobId }, undefined, undefined, ctx);
		assert.match(midStatus.content[0].text, /tool:read/);

		const waited = await jobsTool.execute("id", { action: "wait", jobId, timeoutMs: 5000 }, undefined, undefined, ctx);
		assert.match(waited.content[0].text, /STREAM_DONE/);
		await jobsTool.execute("id", { action: "close", jobId }, undefined, undefined, ctx);

		assert.ok(statusLog.some((text) => typeof text === "string" && text.includes("watcher")));
		assert.ok(widgetLog.some((lines) => Array.isArray(lines) && lines.some((l) => l.includes(jobId))));
		assert.equal(statusLog.at(-1), undefined, "任务全部完成后应清空父会话状态栏");
		assert.equal(widgetLog.at(-1), undefined, "任务全部完成后应清空父会话 widget");
	} finally {
		liveStatus.clearParentStatusSink();
		if (prevRpc === undefined) delete process.env.PI_SUBAGENT_RPC_CLI;
		else process.env.PI_SUBAGENT_RPC_CLI = prevRpc;
		if (prevJobDir === undefined) delete process.env.PI_SUBAGENT_JOB_DIR;
		else process.env.PI_SUBAGENT_JOB_DIR = prevJobDir;
		fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-live-status"), { recursive: true, force: true });
	}
});
