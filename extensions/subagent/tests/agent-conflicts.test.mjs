/**
 * 同名 agent 冲突记录与 doctor 展示测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const agentsModule = await jiti.import(new URL("../agents.ts", import.meta.url).pathname);
const doctorModule = await jiti.import(new URL("../doctor.ts", import.meta.url).pathname);

fs.mkdirSync(resolve(".temp"), { recursive: true });
const root = fs.mkdtempSync(join(resolve(".temp"), "subagent-conflicts-"));
const userDir = join(root, "user");
const projectDir = join(root, "project");
fs.mkdirSync(join(userDir, "agents"), { recursive: true });
fs.mkdirSync(join(projectDir, ".pi", "agents"), { recursive: true });
fs.writeFileSync(join(userDir, "agents", "worker.md"), `---\nname: worker\ndescription: user worker\n---\nprompt\n`);
fs.writeFileSync(join(userDir, "agents", "scout.md"), `---\nname: scout\ndescription: user scout\n---\nprompt\n`);
fs.writeFileSync(join(projectDir, ".pi", "agents", "worker.md"), `---\nname: worker\ndescription: project worker\n---\nprompt\n`);

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = userDir;
after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	fs.rmSync(root, { recursive: true, force: true });
});

test("agentScope both 时记录 project 覆盖 user", () => {
	const result = agentsModule.discoverAgents(projectDir, "both");
	assert.equal(result.agents.find((agent) => agent.name === "worker")?.description, "project worker");
	assert.deepEqual(result.conflicts, [
		{ name: "worker", overriddenSource: "user", winnerSource: "project" },
	]);
});

test("单独 scope 不产生冲突", () => {
	assert.deepEqual(agentsModule.discoverAgents(projectDir, "user").conflicts, []);
	assert.deepEqual(agentsModule.discoverAgents(projectDir, "project").conflicts, []);
});

test("doctor 显示同名覆盖与 agent timeout", () => {
	const report = doctorModule.formatDoctorReport({
		cwd: projectDir,
		agents: [
			{
				name: "worker",
				description: "project worker",
				source: "project",
				filePath: join(projectDir, ".pi", "agents", "worker.md"),
				systemPrompt: "",
				timeoutMs: 5000,
			},
		],
		projectAgentsDir: join(projectDir, ".pi", "agents"),
		maxConcurrency: { raw: undefined, effective: 4, active: 0, queued: 0 },
		depth: { current: 0, max: 2 },
		artifacts: { root: "/tmp/x", sessions: 0, files: 0, bytes: 0 },
		conflicts: [{ name: "worker", overriddenSource: "user", winnerSource: "project" }],
	});
	assert.match(report, /同名覆盖:/);
	assert.match(report, /worker: project 覆盖 user/);
	assert.match(report, /timeoutMs=5000/);
});
