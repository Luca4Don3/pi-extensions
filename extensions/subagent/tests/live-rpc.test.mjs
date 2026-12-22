/**
 * live RPC 后台测试：用 fake RPC CLI 模拟长连接子进程。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);
const liveModule = await jiti.import(new URL("../live-runner.ts", import.meta.url).pathname);
const backgroundModule = await jiti.import(new URL("../background.ts", import.meta.url).pathname);

const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-live-"));
process.env.PI_SUBAGENT_JOB_DIR = join(dir, "jobs");
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(
	join(agentsDir, "live.md"),
	`---\nname: live\ndescription: live fixture\ntools: read\n---\nReply with the task.\n`,
);
fs.writeFileSync(
	join(agentsDir, "live-write.md"),
	`---\nname: live-write\ndescription: live write fixture\ntools: write\n---\nWrite safely.\n`,
);
fs.writeFileSync(
	join(agentsDir, "live-worktree.md"),
	`---\nname: live-worktree\ndescription: live worktree fixture\ntools: write\nworktree: true\n---\nWrite safely.\n`,
);
fs.writeFileSync(
	join(agentsDir, "live-verify.md"),
	`---\nname: live-verify\ndescription: live verify fixture\ntools: read\nverify: "true"\n---\nVerify.\n`,
);
fs.writeFileSync(
	join(agentsDir, "live-handback.md"),
	`---\nname: live-handback\ndescription: live handback fixture\ntools: read\nhandback: true\noutput: json\nverify: "true"\n---\nSubmit structured handback.\n`,
);

const rpc = join(dir, "fake-rpc.cjs");
fs.writeFileSync(
	rpc,
	`const readline=require("node:readline");
let messages=[], busy=false;
const out=o=>process.stdout.write(JSON.stringify(o)+"\\n");
const assistant=text=>({role:"assistant",content:[{type:"text",text}],usage:{input:1,output:1,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:"stop",provider:"test",model:"test",api:"test",timestamp:Date.now()});
function settle(text){messages.push(assistant(text));out({type:"message_end",message:messages.at(-1)});out({type:"agent_settled",aborted:false});}
function run(text){busy=true;messages.push({role:"user",content:text,timestamp:Date.now()});setTimeout(()=>{busy=false;settle("ECHO:"+text.slice(-16));},150);}
readline.createInterface({input:process.stdin}).on("line",line=>{let c;try{c=JSON.parse(line)}catch{return}const id=c.id;if(!id)return;
if(c.type==="prompt"){out({id,type:"response",command:"prompt",success:true,data:{disposition:"started"}});run(c.message)}
else if(c.type==="steer"){messages.push({role:"user",content:c.message,timestamp:Date.now()});out({id,type:"response",command:"steer",success:true,data:{disposition:"queued"}});setTimeout(()=>{busy=false;settle("STEER:"+c.message.slice(-16));},250)}
else if(c.type==="get_messages"){out({id,type:"response",command:"get_messages",success:true,data:{messages}})}
else if(c.type==="abort"){out({id,type:"response",command:"abort",success:true});out({type:"agent_settled",aborted:true})}
else out({id,type:"response",command:c.type,success:false,error:"unsupported"});
});
process.on("SIGTERM",()=>process.exit(0));`,
);
process.env.PI_SUBAGENT_RPC_CLI = rpc;

const tools = [];
const notifications = [];
indexModule.default({
	registerTool: (tool) => tools.push(tool),
	getThinkingLevel: () => "medium",
	registerCommand: () => {},
	on: () => {},
	exec: async () => ({ code: 0, stdout: "", stderr: "", killed: false }),
	sendMessage: async (message, options) => notifications.push({ message, options }),
});
const subagentTool = tools.find((tool) => tool.name === "subagent");
const jobsTool = tools.find((tool) => tool.name === "subagent-jobs");
const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-live" },
};
const invoke = (args) =>
	subagentTool.execute("id", { agent: "live", task: "first", agentScope: "project", confirmProjectAgents: true, ...args }, undefined, undefined, ctx);
const jobs = (args) => jobsTool.execute("id", args, undefined, undefined, ctx);
after(async () => {
	await liveModule.stopAllLiveSessions();
	delete process.env.PI_SUBAGENT_RPC_CLI;
	delete process.env.PI_SUBAGENT_JOB_DIR;
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-live"), { recursive: true, force: true });
});

test("live 启动后 wait 得到结果，send 复用同一 RPC session", async () => {
	const started = await invoke({ background: true, live: true });
	assert.match(started.content[0].text, /live 后台已启动/);
	const jobId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
	assert.ok(jobId);
	const first = await jobs({ action: "wait", jobId, timeoutMs: 5000 });
	assert.match(first.content[0].text, /ECHO:/);
	const sent = await jobs({ action: "send", jobId, task: "second" });
	assert.match(sent.content[0].text, /下一轮|steer/);
	const second = await jobs({ action: "wait", jobId, timeoutMs: 5000 });
	assert.match(second.content[0].text, /ECHO:|STEER:/);
	assert.ok(notifications.length >= 2);
});

test("live 支持 steer 运行中的任务", async () => {
	const started = await invoke({ background: true, live: true, task: "long" });
	const jobId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
	assert.ok(jobId);
	await new Promise((resolve) => setTimeout(resolve, 30));
	const sent = await jobs({ action: "send", jobId, task: "change" });
	assert.match(sent.content[0].text, /steer|下一轮/);
	const waited = await jobs({ action: "wait", jobId, timeoutMs: 5000 });
	assert.match(waited.content[0].text, /long|change|STEER/);
});

test("live 支持写任务与 verify", async () => {
	const started = await invoke({ agent: "live-write", background: true, live: true, task: "write" });
	assert.match(started.content[0].text, /live 后台已启动/);
	const writeId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
	assert.ok(writeId);
	const written = await jobs({ action: "wait", jobId: writeId, timeoutMs: 5000 });
	assert.match(written.content[0].text, /ECHO:/);

	const verified = await invoke({ agent: "live-verify", background: true, live: true, task: "verify" });
	const verifyId = /bg-[a-z0-9]+/.exec(verified.content[0].text)?.[0];
	assert.ok(verifyId);
	await jobs({ action: "wait", jobId: verifyId, timeoutMs: 5000 });
	const job = backgroundModule.getBackgroundJob(verifyId);
	assert.equal(job.result?.acceptance?.passed, true);
});

test("live worktree 在 close 时提交并返回分支", async () => {
	execFileSync("git", ["init", "-q"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "test"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
	fs.writeFileSync(join(dir, "base.txt"), "base");
	execFileSync("git", ["add", "-A"], { cwd: dir });
	execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });
	const worktreeRpc = join(dir, "fake-rpc-worktree.cjs");
	fs.writeFileSync(
		worktreeRpc,
		`const fs=require("node:fs");const readline=require("node:readline");let messages=[];
const out=o=>process.stdout.write(JSON.stringify(o)+"\\n");
const assistant=text=>({role:"assistant",content:[{type:"text",text}],usage:{input:1,output:1,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:"stop",provider:"test",model:"test",api:"test",timestamp:Date.now()});
readline.createInterface({input:process.stdin}).on("line",line=>{const c=JSON.parse(line);const id=c.id;if(!id)return;
if(c.type==="prompt"){fs.writeFileSync("live-out.txt","from-live");out({id,type:"response",command:"prompt",success:true,data:{disposition:"started"}});messages.push({role:"user",content:c.message,timestamp:Date.now()});messages.push(assistant("DONE"));out({type:"message_end",message:messages.at(-1)});out({type:"agent_settled",aborted:false})}
else if(c.type==="get_messages")out({id,type:"response",command:"get_messages",success:true,data:{messages}});
else if(c.type==="abort"){out({id,type:"response",command:"abort",success:true});out({type:"agent_settled",aborted:true})}
else out({id,type:"response",command:c.type,success:false,error:"unsupported"})});
process.on("SIGTERM",()=>process.exit(0));`,
	);
	const previousRpc = process.env.PI_SUBAGENT_RPC_CLI;
	process.env.PI_SUBAGENT_RPC_CLI = worktreeRpc;
	try {
		const started = await invoke({ agent: "live-worktree", background: true, live: true, task: "write" });
		const jobId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
		assert.ok(jobId);
		await jobs({ action: "wait", jobId, timeoutMs: 5000 });
		const closed = await jobs({ action: "close", jobId });
		assert.match(closed.content[0].text, /worktree branch: pi-agent-/);
	} finally {
		if (previousRpc === undefined) delete process.env.PI_SUBAGENT_RPC_CLI;
		else process.env.PI_SUBAGENT_RPC_CLI = previousRpc;
	}
});

test("close 会取消 pending 的 idle 等待，不留下长定时器", async () => {
	const hangRpc = join(dir, "fake-rpc-hang.cjs");
	fs.writeFileSync(
		hangRpc,
		`const readline=require("node:readline");
const out=o=>process.stdout.write(JSON.stringify(o)+"\\n");
readline.createInterface({input:process.stdin}).on("line",line=>{const c=JSON.parse(line);const id=c.id;if(!id)return;
if(c.type==="prompt"){out({id,type:"response",command:"prompt",success:true,data:{disposition:"started"}})}
else if(c.type==="get_messages"){out({id,type:"response",command:"get_messages",success:true,data:{messages:[]}})}
else if(c.type==="abort"){out({id,type:"response",command:"abort",success:true})}
else {out({id,type:"response",command:c.type,success:true})}});
process.on("SIGTERM",()=>process.exit(0));`,
	);
	const previousRpc = process.env.PI_SUBAGENT_RPC_CLI;
	process.env.PI_SUBAGENT_RPC_CLI = hangRpc;
	try {
		const started = await invoke({ background: true, live: true, task: "hang" });
		const jobId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
		assert.ok(jobId);
		await new Promise((resolve) => setTimeout(resolve, 80));
		const began = Date.now();
		const closed = await jobs({ action: "close", jobId });
		assert.match(closed.content[0].text, /bg-/);
		assert.ok(Date.now() - began < 10_000, "close 不应等待完整 idle 超时");
	} finally {
		if (previousRpc === undefined) delete process.env.PI_SUBAGENT_RPC_CLI;
		else process.env.PI_SUBAGENT_RPC_CLI = previousRpc;
	}
});

test("cancel 后 stopAllLiveSessions 真正等待在途 stop 与 worktree 收尾完成", async () => {
	const writeRpc = join(dir, "fake-rpc-shutdown-wt.cjs");
	fs.writeFileSync(
		writeRpc,
		`const fs=require("node:fs");const readline=require("node:readline");let messages=[];
const out=o=>process.stdout.write(JSON.stringify(o)+"\\n");
const assistant=text=>({role:"assistant",content:[{type:"text",text}],usage:{input:1,output:1,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:"stop",provider:"test",model:"test",api:"test",timestamp:Date.now()});
readline.createInterface({input:process.stdin}).on("line",line=>{const c=JSON.parse(line);const id=c.id;if(!id)return;
if(c.type==="prompt"){fs.writeFileSync("shutdown-wt.txt","written");out({id,type:"response",command:"prompt",success:true,data:{disposition:"started"}});messages.push({role:"user",content:c.message,timestamp:Date.now()});messages.push(assistant("OK"));out({type:"message_end",message:messages.at(-1)});out({type:"agent_settled",aborted:false})}
else if(c.type==="get_messages")out({id,type:"response",command:"get_messages",success:true,data:{messages}});
else if(c.type==="abort"){out({id,type:"response",command:"abort",success:true});out({type:"agent_settled",aborted:true})}
else out({id,type:"response",command:c.type,success:true})});
process.on("SIGTERM",()=>process.exit(0));`,
	);
	const previousRpc = process.env.PI_SUBAGENT_RPC_CLI;
	process.env.PI_SUBAGENT_RPC_CLI = writeRpc;
	try {
		const started = await invoke({ agent: "live-worktree", background: true, live: true, task: "shutdown-wait" });
		const jobId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
		assert.ok(jobId);
		await jobs({ action: "wait", jobId, timeoutMs: 5000 });
		// 模拟 session_shutdown：触发外部 abort（同步启动 stopLiveSession）后立即 await stopAllLiveSessions。
		const jobBefore = backgroundModule.getBackgroundJob(jobId);
		jobBefore.controller.abort();
		await liveModule.stopAllLiveSessions();
		const jobAfter = backgroundModule.getBackgroundJob(jobId);
		assert.equal(liveModule.isLiveSession(jobId), false);
		assert.match(jobAfter?.worktreeBranch ?? "", /^pi-agent-/);
	} finally {
		if (previousRpc === undefined) delete process.env.PI_SUBAGENT_RPC_CLI;
		else process.env.PI_SUBAGENT_RPC_CLI = previousRpc;
	}
});

test("live 会话触发 compaction 缩短消息列表时不误判为空输出", async () => {
	const compactRpc = join(dir, "fake-rpc-compact.cjs");
	fs.writeFileSync(
		compactRpc,
		`const readline=require("node:readline");let turn=0;let messages=[];
const out=o=>process.stdout.write(JSON.stringify(o)+"\\n");
const assistant=text=>({role:"assistant",content:[{type:"text",text}],usage:{input:1,output:1,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:"stop",provider:"test",model:"test",api:"test",timestamp:Date.now()});
readline.createInterface({input:process.stdin}).on("line",line=>{const c=JSON.parse(line);const id=c.id;if(!id)return;
if(c.type==="prompt"){turn++;out({id,type:"response",command:"prompt",success:true,data:{disposition:"started"}});
if(turn===1){messages=[{role:"user",content:c.message},{role:"assistant",content:[{type:"text",text:"a"}]},{role:"user",content:"extra"},assistant("TURN1")];}
else{messages=[{role:"user",content:c.message},assistant("AFTER_COMPACT")];}
out({type:"message_end",message:messages.at(-1)});out({type:"agent_settled",aborted:false})}
else if(c.type==="get_messages")out({id,type:"response",command:"get_messages",success:true,data:{messages}});
else if(c.type==="abort"){out({id,type:"response",command:"abort",success:true});out({type:"agent_settled",aborted:true})}
else out({id,type:"response",command:c.type,success:true})});
process.on("SIGTERM",()=>process.exit(0));`,
	);
	const previousRpc = process.env.PI_SUBAGENT_RPC_CLI;
	process.env.PI_SUBAGENT_RPC_CLI = compactRpc;
	try {
		const started = await invoke({ background: true, live: true, task: "t1" });
		const jobId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
		assert.ok(jobId);
		await jobs({ action: "wait", jobId, timeoutMs: 5000 });
		await jobs({ action: "send", jobId, task: "t2" });
		const second = await jobs({ action: "wait", jobId, timeoutMs: 5000 });
		assert.match(second.content[0].text, /AFTER_COMPACT/);
		await jobs({ action: "close", jobId });
	} finally {
		if (previousRpc === undefined) delete process.env.PI_SUBAGENT_RPC_CLI;
		else process.env.PI_SUBAGENT_RPC_CLI = previousRpc;
	}
});

test("live RPC 纯 handback 走通 verify、JSON 契约、环境变量注入与多轮续聊", async () => {
	const handbackRpc = join(dir, "fake-rpc-handback.cjs");
	fs.writeFileSync(
		handbackRpc,
		`const readline=require("node:readline");let turn=0;let messages=[];
const out=o=>process.stdout.write(JSON.stringify(o)+"\\n");
const envFlag=process.env.PI_SUBAGENT_HANDBACK||"";
const hasHandbackTool=process.argv.join(" ").includes("handback");
const handbackMsg=(args)=>({
	role:"assistant",
	content:[{type:"toolCall",id:"hb-"+turn,name:"handback",arguments:args}],
	usage:{input:2,output:3,totalTokens:5,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
	stopReason:"stop",provider:"test",model:"test",api:"test",timestamp:Date.now()
});
readline.createInterface({input:process.stdin}).on("line",line=>{
	let c;try{c=JSON.parse(line)}catch{return}
	const id=c.id;if(!id)return;
	if(c.type==="prompt"){
		turn++;
		out({id,type:"response",command:"prompt",success:true,data:{disposition:"started"}});
		messages.push({role:"user",content:c.message,timestamp:Date.now()});
		if(turn===1){
			messages.push(handbackMsg({
				summary:JSON.stringify({turn:1,envFlag,hasHandbackTool}),
				status:"partial",
				artifacts:["src/live.ts"],
				next:"continue turn 2"
			}));
		}else{
			messages.push(handbackMsg({
				summary:JSON.stringify({turn:2,done:true}),
				status:"done",
				artifacts:["src/live.ts","tests/live.test.mjs"]
			}));
		}
		out({type:"message_end",message:messages.at(-1)});
		out({type:"agent_settled",aborted:false});
	}
	else if(c.type==="get_messages")out({id,type:"response",command:"get_messages",success:true,data:{messages}});
	else if(c.type==="abort"){out({id,type:"response",command:"abort",success:true});out({type:"agent_settled",aborted:true})}
	else out({id,type:"response",command:c.type,success:true});
});
process.on("SIGTERM",()=>process.exit(0));`,
	);
	const previousRpc = process.env.PI_SUBAGENT_RPC_CLI;
	process.env.PI_SUBAGENT_RPC_CLI = handbackRpc;
	try {
		const started = await invoke({ agent: "live-handback", background: true, live: true, task: "round 1" });
		const jobId = /bg-[a-z0-9]+/.exec(started.content[0].text)?.[0];
		assert.ok(jobId);
		const first = await jobs({ action: "wait", jobId, timeoutMs: 5000 });
		assert.match(first.content[0].text, /"turn":1/);
		assert.match(first.content[0].text, /partial/);
		assert.match(first.content[0].text, /src\/live\.ts/);
		assert.match(first.content[0].text, /continue turn 2/);
		const jobAfterTurn1 = backgroundModule.getBackgroundJob(jobId);
		assert.equal(jobAfterTurn1.status, "completed");
		assert.equal(jobAfterTurn1.failureKind, undefined);
		assert.deepEqual(jobAfterTurn1.result?.structuredOutput, {
			turn: 1,
			envFlag: "1",
			hasHandbackTool: true,
		});
		assert.equal(jobAfterTurn1.result?.acceptance?.passed, true);
		assert.equal(jobAfterTurn1.result?.handback?.status, "partial");

		// 同一 live RPC 会话第二轮续聊再次提交 handback
		await jobs({ action: "send", jobId, task: "round 2" });
		const second = await jobs({ action: "wait", jobId, timeoutMs: 5000 });
		assert.match(second.content[0].text, /"turn":2/);
		const jobAfterTurn2 = backgroundModule.getBackgroundJob(jobId);
		assert.equal(jobAfterTurn2.status, "completed");
		assert.deepEqual(jobAfterTurn2.result?.structuredOutput, { turn: 2, done: true });
		assert.equal(jobAfterTurn2.result?.handback?.status, "done");
		assert.equal(jobAfterTurn2.result?.acceptance?.passed, true);
		await jobs({ action: "close", jobId });
	} finally {
		if (previousRpc === undefined) delete process.env.PI_SUBAGENT_RPC_CLI;
		else process.env.PI_SUBAGENT_RPC_CLI = previousRpc;
	}
});

test("live RPC 未调用 handback 或参数非法时按 handback 契约 fail closed", async () => {
	const badHandbackRpc = join(dir, "fake-rpc-bad-handback.cjs");
	fs.writeFileSync(
		badHandbackRpc,
		`const readline=require("node:readline");let messages=[];
const out=o=>process.stdout.write(JSON.stringify(o)+"\\n");
const baseUsage={input:1,output:1,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
readline.createInterface({input:process.stdin}).on("line",line=>{
	let c;try{c=JSON.parse(line)}catch{return}
	const id=c.id;if(!id)return;
	if(c.type==="prompt"){
		out({id,type:"response",command:"prompt",success:true,data:{disposition:"started"}});
		messages.push({role:"user",content:c.message,timestamp:Date.now()});
		if(String(c.message).includes("invalid-args")){
			messages.push({
				role:"assistant",
				content:[{type:"toolCall",id:"bad-1",name:"handback",arguments:{summary:"",status:"bogus"}}],
				usage:baseUsage,stopReason:"stop",provider:"test",model:"test",api:"test",timestamp:Date.now()
			});
		}else{
			messages.push({
				role:"assistant",
				content:[{type:"text",text:"plain text without handback"}],
				usage:baseUsage,stopReason:"stop",provider:"test",model:"test",api:"test",timestamp:Date.now()
			});
		}
		out({type:"message_end",message:messages.at(-1)});
		out({type:"agent_settled",aborted:false});
	}
	else if(c.type==="get_messages")out({id,type:"response",command:"get_messages",success:true,data:{messages}});
	else if(c.type==="abort"){out({id,type:"response",command:"abort",success:true});out({type:"agent_settled",aborted:true})}
	else out({id,type:"response",command:c.type,success:true});
});
process.on("SIGTERM",()=>process.exit(0));`,
	);
	const previousRpc = process.env.PI_SUBAGENT_RPC_CLI;
	process.env.PI_SUBAGENT_RPC_CLI = badHandbackRpc;
	try {
		// 1) 未调用 handback
		const s1 = await invoke({ agent: "live-handback", background: true, live: true, task: "missing" });
		const id1 = /bg-[a-z0-9]+/.exec(s1.content[0].text)?.[0];
		assert.ok(id1);
		const r1 = await jobs({ action: "wait", jobId: id1, timeoutMs: 5000 });
		assert.match(r1.content[0].text, /未调用 handback/);
		const j1 = backgroundModule.getBackgroundJob(id1);
		assert.equal(j1.status, "failed");
		assert.equal(j1.failureKind, "handback");
		await jobs({ action: "close", jobId: id1 });

		// 2) 非法 handback 参数
		const s2 = await invoke({ agent: "live-handback", background: true, live: true, task: "invalid-args" });
		const id2 = /bg-[a-z0-9]+/.exec(s2.content[0].text)?.[0];
		assert.ok(id2);
		const r2 = await jobs({ action: "wait", jobId: id2, timeoutMs: 5000 });
		assert.match(r2.content[0].text, /handback 参数非法/);
		const j2 = backgroundModule.getBackgroundJob(id2);
		assert.equal(j2.status, "failed");
		assert.equal(j2.failureKind, "handback");
		await jobs({ action: "close", jobId: id2 });
	} finally {
		if (previousRpc === undefined) delete process.env.PI_SUBAGENT_RPC_CLI;
		else process.env.PI_SUBAGENT_RPC_CLI = previousRpc;
	}
});
