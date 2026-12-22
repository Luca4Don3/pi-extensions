/**
 * Agent Teams：成员表注入、parallel 后台团队启动、同级点对点通信/广播与团队视图测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const teamModule = await jiti.import(new URL("../team.ts", import.meta.url).pathname);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);
const backgroundModule = await jiti.import(new URL("../background.ts", import.meta.url).pathname);
const mailboxModule = await jiti.import(new URL("../mailbox.ts", import.meta.url).pathname);

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-teams-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
for (const name of ["scout", "reviewer", "worker"]) {
	fs.writeFileSync(
		join(agentsDir, `${name}.md`),
		`---\nname: ${name}\ndescription: team ${name}\ntools: read\n---\nYou are ${name}.\n`,
	);
}

const fakeCli = join(dir, "fake-team-cli.cjs");
fs.writeFileSync(
	fakeCli,
	`const fs=require("node:fs");
let promptText="";
const idx=process.argv.indexOf("--append-system-prompt");
if(idx>=0&&process.argv[idx+1]){try{promptText=fs.readFileSync(process.argv[idx+1],"utf8")}catch{}}
let input="";
process.stdin.on("data",d=>input+=d);
process.stdin.on("end",()=>{
	const out={type:"message_end",message:{role:"assistant",content:[{type:"text",text:"ROSTER_OK\\n"+promptText}],usage:{input:2,output:2,totalTokens:4,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:"stop",provider:"test",model:"test"}};
	setTimeout(()=>{process.stdout.write(JSON.stringify(out)+"\\n");process.exit(0);},120);
});`,
);

const prevCli = process.env.PI_SUBAGENT_CLI;
const prevJobDir = process.env.PI_SUBAGENT_JOB_DIR;
const prevMailboxId = process.env.PI_SUBAGENT_JOB_ID;
process.env.PI_SUBAGENT_CLI = fakeCli;
process.env.PI_SUBAGENT_JOB_DIR = join(dir, "jobs");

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
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-teams" },
};

after(() => {
	backgroundModule.clearBackgroundJobsForTests();
	if (prevCli === undefined) delete process.env.PI_SUBAGENT_CLI;
	else process.env.PI_SUBAGENT_CLI = prevCli;
	if (prevJobDir === undefined) delete process.env.PI_SUBAGENT_JOB_DIR;
	else process.env.PI_SUBAGENT_JOB_DIR = prevJobDir;
	if (prevMailboxId === undefined) delete process.env.PI_SUBAGENT_JOB_ID;
	else process.env.PI_SUBAGENT_JOB_ID = prevMailboxId;
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-teams"), { recursive: true, force: true });
});

test("normalizeTeamName 与 buildTeamRosterPrompt 校验名称并排除自身", () => {
	assert.deepEqual(teamModule.normalizeTeamName("alpha-1.0_dev"), { name: "alpha-1.0_dev" });
	assert.match(teamModule.normalizeTeamName("   ").error, /不能为空/);
	assert.match(teamModule.normalizeTeamName("../bad").error, /非法/);
	assert.match(teamModule.normalizeTeamName("has space").error, /非法/);

	const roster = teamModule.buildTeamRosterPrompt({
		team: "alpha",
		selfJobId: "bg-1",
		selfAgent: "scout",
		members: [
			{ id: "bg-1", agent: "scout", status: "running", task: "my own task" },
			{ id: "bg-2", agent: "reviewer", status: "running", task: "review code", live: true },
		],
	});
	assert.match(roster, /## Agent Team Roster \(alpha\)/);
	assert.match(roster, /You are member `bg-1` \(role: `scout`\)/);
	assert.match(roster, /- `bg-2` · `reviewer` \(running, live\): review code/);
	assert.doesNotMatch(roster, /- `bg-1`/);
	assert.match(roster, /to: "team"/);
});

test("resolveTeamMessageTargets 优先同团队成员并支持 team 广播", () => {
	const allJobs = [
		{ id: "bg-a1", agent: "scout", status: "running", task: "t1", team: "beta" },
		{ id: "bg-a2", agent: "reviewer", status: "running", task: "t2", team: "beta" },
		{ id: "bg-a3", agent: "worker", status: "running", task: "t3", team: "beta" },
		{ id: "bg-out", agent: "reviewer", status: "running", task: "other", team: undefined },
	];

	// 同团队优先解析 reviewer（不会因为团队外同名 reviewer 报不唯一）
	const direct = teamModule.resolveTeamMessageTargets({
		senderJobId: "bg-a1",
		target: "reviewer",
		jobs: allJobs,
	});
	assert.deepEqual(direct.targets, ["bg-a2"]);
	assert.equal(direct.isBroadcast, false);

	// 团队广播排除自己与团队外成员
	const broadcast = teamModule.resolveTeamMessageTargets({
		senderJobId: "bg-a1",
		target: "team",
		jobs: allJobs,
	});
	assert.deepEqual(broadcast.targets, ["bg-a2", "bg-a3"]);
	assert.equal(broadcast.isBroadcast, true);
	assert.equal(broadcast.team, "beta");

	// 未加入团队的任务无法广播
	const noTeam = teamModule.resolveTeamMessageTargets({
		senderJobId: "bg-out",
		target: "team",
		jobs: allJobs,
	});
	assert.match(noTeam.error, /未加入任何 team/);
});

test("parallel + background + team 批量启动团队，所有成员均获得完整 sibling roster 与团队视图", async () => {
	// 无 background 时拒绝 team；非法 team 名被拒绝
	const noBg = await subagentTool.execute(
		"id",
		{ agent: "scout", task: "hi", team: "alpha", agentScope: "project", confirmProjectAgents: true },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(noBg.isError, true);
	assert.match(noBg.content[0].text, /team 仅支持与 background:true/);

	const badName = await subagentTool.execute(
		"id",
		{
			agent: "scout",
			task: "hi",
			background: true,
			team: "bad team!",
			agentScope: "project",
			confirmProjectAgents: true,
		},
		undefined,
		undefined,
		ctx,
	);
	assert.equal(badName.isError, true);
	assert.match(badName.content[0].text, /非法/);

	const launched = await subagentTool.execute(
		"id",
		{
			tasks: [
				{ agent: "scout", task: "scan module A" },
				{ agent: "reviewer", task: "audit module B" },
			],
			background: true,
			team: "alpha",
			agentScope: "project",
			confirmProjectAgents: true,
		},
		undefined,
		undefined,
		ctx,
	);
	assert.notEqual(launched.isError, true, launched.content[0].text);
	assert.match(launched.content[0].text, /团队 alpha 已后台启动（2 成员）/);
	const jobIds = [...launched.content[0].text.matchAll(/bg-[a-z0-9]+/g)].map((m) => m[0]);
	assert.equal(jobIds.length, 2);

	// 团队视图与过滤
	const teamView = await jobsTool.execute("id", { action: "team", team: "alpha" }, undefined, undefined, ctx);
	assert.notEqual(teamView.isError, true);
	assert.match(teamView.content[0].text, /团队 alpha（2 成员/);
	assert.match(teamView.content[0].text, new RegExp(jobIds[0]));
	assert.match(teamView.content[0].text, new RegExp(jobIds[1]));

	const graph = await jobsTool.execute("id", { action: "graph", team: "alpha" }, undefined, undefined, ctx);
	const parsedGraph = JSON.parse(graph.content[0].text);
	assert.equal(parsedGraph.length, 2);
	assert.ok(parsedGraph.every((node) => node.team === "alpha"));

	// 等待两个成员完成，验证彼此都收到了对方在 roster 中的 jobId
	const r0 = await jobsTool.execute("id", { action: "wait", jobId: jobIds[0], timeoutMs: 5000 }, undefined, undefined, ctx);
	const r1 = await jobsTool.execute("id", { action: "wait", jobId: jobIds[1], timeoutMs: 5000 }, undefined, undefined, ctx);
	assert.match(r0.content[0].text, /Agent Team Roster \(alpha\)/);
	assert.match(r0.content[0].text, new RegExp(jobIds[1]));
	assert.match(r1.content[0].text, /Agent Team Roster \(alpha\)/);
	assert.match(r1.content[0].text, new RegExp(jobIds[0]));
});

test("子代理 subagent-message 点对点/广播 与父代理 subagent-jobs 按 team 广播", async () => {
	const j1 = backgroundModule.createBackgroundJob("scout", "find bugs", { cwd: dir, team: "gamma" });
	const j2 = backgroundModule.createBackgroundJob("reviewer", "check diff", { cwd: dir, team: "gamma" });
	const j3 = backgroundModule.createBackgroundJob("worker", "apply fix", { cwd: dir, team: "gamma" });
	const outside = backgroundModule.createBackgroundJob("reviewer", "unrelated", { cwd: dir });

	// 在子进程角色环境注册工具，模拟 j1 发送团队消息与广播
	process.env.PI_SUBAGENT_JOB_ID = j1.id;
	const childTools = [];
	indexModule.default({
		registerTool: (tool) => childTools.push(tool),
		getThinkingLevel: () => "medium",
		registerCommand: () => {},
		on: () => {},
		exec: async () => ({ code: 0, stdout: "", stderr: "", killed: false }),
		sendMessage: async () => {},
	});
	const childMsg = childTools.find((t) => t.name === "subagent-message");
	const childInbox = childTools.find((t) => t.name === "subagent-inbox");

	// 1) 同级按 agent 名点对点发送（存在外部同名 reviewer，应精确投递给团队内 j2）
	const p2p = await childMsg.execute("id", { to: "reviewer", text: "found edge case" }, undefined, undefined, ctx);
	assert.match(p2p.content[0].text, new RegExp(j2.id));
	assert.equal(mailboxModule.readMailboxMessages(j2.id).some((m) => m.text === "found edge case"), true);
	assert.equal(mailboxModule.readMailboxMessages(outside.id).length, 0);

	// 2) 子代理向 team 广播，送达 j2 与 j3，不含自身 j1 与外部 outside
	const bc = await childMsg.execute("id", { to: "team", text: "schema updated" }, undefined, undefined, ctx);
	assert.match(bc.content[0].text, /已向团队 gamma 广播消息/);
	assert.equal(mailboxModule.readMailboxMessages(j2.id).some((m) => m.text === "schema updated"), true);
	assert.equal(mailboxModule.readMailboxMessages(j3.id).some((m) => m.text === "schema updated"), true);
	assert.equal(mailboxModule.readMailboxMessages(outside.id).length, 0);

	// 3) j3 通过 subagent-inbox 读到来自 j1 的广播
	process.env.PI_SUBAGENT_JOB_ID = j3.id;
	const inbox = await childInbox.execute("id", {}, undefined, undefined, ctx);
	assert.match(inbox.content[0].text, /schema updated/);

	// 4) 父代理通过 subagent-jobs action:"message" + team:"gamma" 广播
	delete process.env.PI_SUBAGENT_JOB_ID;
	const parentBc = await jobsTool.execute(
		"id",
		{ action: "message", team: "gamma", text: "freeze edits" },
		undefined,
		undefined,
		ctx,
	);
	assert.match(parentBc.content[0].text, /已向团队 gamma 的 3 个运行中成员广播消息/);
	for (const member of [j1, j2, j3]) {
		assert.equal(mailboxModule.readMailboxMessages(member.id).some((m) => m.text === "freeze edits"), true);
	}
	assert.equal(mailboxModule.readMailboxMessages(outside.id).length, 0);
});
