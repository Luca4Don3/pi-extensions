/**
 * opt-in worktree 测试：改动提交到新分支、主工作区不变、无改动清理。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);

function git(cwd, args) {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeRepo() {
	const repo = fs.mkdtempSync(join(resolve(".temp"), "subagent-worktree-repo-"));
	git(repo, ["init"]);
	git(repo, ["config", "user.email", "test@local"]);
	git(repo, ["config", "user.name", "test"]);
	fs.writeFileSync(join(repo, "a.txt"), "init");
	git(repo, ["add", "."]);
	git(repo, ["commit", "-m", "init"]);
	return repo;
}

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-worktree-"));
const agentsDir = join(dir, ".pi", "agents");
fs.mkdirSync(agentsDir, { recursive: true });
fs.writeFileSync(join(agentsDir, "wt-writer.md"), `---\nname: wt-writer\ndescription: worktree writer\ntools: write\nwrites: true\n---\nprompt\n`);
fs.writeFileSync(join(agentsDir, "wt-reader.md"), `---\nname: wt-reader\ndescription: worktree reader\ntools: read\n---\nprompt\n`);

const tools = [];
indexModule.default({
	registerTool: (tool) => tools.push(tool),
	getThinkingLevel: () => "medium",
	registerCommand: () => {},
	exec: async () => ({ code: 0, stdout: "", stderr: "", killed: false }),
});
const tool = tools[0];

const ctx = {
	cwd: dir,
	model: { provider: "test", id: "offline" },
	thinkingLevel: "medium",
	hasUI: true,
	ui: { confirm: async () => true },
	sessionManager: { getSessionId: () => "test-session-worktree" },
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
	fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-worktree"), { recursive: true, force: true });
});
const invoke = (agent, cwd, worktree = true) =>
	tool.execute(
		"id",
		{ agent, task: "t", cwd, worktree, agentScope: "project", confirmProjectAgents: true },
		undefined,
		undefined,
		ctx,
	);
const message =
	'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"ok"}],usage:{input:1},stopReason:"stop"}}));';
const writeScript = `require("node:fs").writeFileSync("out.txt","from-agent");${message}`;

test("worktree 写任务提交到新分支且主工作区不变", async () => {
	const repo = makeRepo();
	const restore = withScript(writeScript);
	try {
		const r = await invoke("wt-writer", repo);
		assert.notEqual(r.isError, true);
		const result = r.details.results[0];
		assert.ok(result.worktree?.branch, "应返回分支名");
		assert.match(result.worktree.mergeCommand, /git merge pi-agent-/);
		assert.equal(fs.existsSync(join(repo, "out.txt")), false, "主工作区不应出现改动");
		assert.equal(git(repo, ["show", `${result.worktree.branch}:out.txt`]), "from-agent");
		assert.equal(fs.existsSync(result.worktree.path), false, "worktree 应被清理");
		assert.match(r.content[0].text, /改动已提交到分支/);
	} finally {
		restore();
		fs.rmSync(repo, { recursive: true, force: true });
	}
});

test("无改动的 worktree 不创建分支", async () => {
	const repo = makeRepo();
	const restore = withScript(message);
	try {
		const r = await invoke("wt-reader", repo);
		assert.notEqual(r.isError, true);
		const result = r.details.results[0];
		assert.equal(result.worktree?.branch, undefined);
		assert.equal(fs.existsSync(result.worktree?.path ?? ""), false);
	} finally {
		restore();
		fs.rmSync(repo, { recursive: true, force: true });
	}
});

test("非 git 目录返回明确失败", async () => {
	const plain = fs.mkdtempSync(join(tmpdir(), "pi-subagent-worktree-plain-"));
	const restore = withScript(message);
	try {
		const r = await invoke("wt-reader", plain);
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /worktree/);
		assert.match(r.content[0].text, /不是 git 仓库/);
	} finally {
		restore();
		fs.rmSync(plain, { recursive: true, force: true });
	}
});

test("chain 模式拒绝 worktree", async () => {
	const repo = makeRepo();
	try {
		const r = await tool.execute(
			"id",
			{
				chain: [{ agent: "wt-reader", task: "a" }],
				worktree: true,
				agentScope: "project",
				confirmProjectAgents: true,
			},
			undefined,
			undefined,
			ctx,
		);
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /worktree 模式不支持 chain/);
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
	}
});

test("parallel worktree 在摘要中返回分支", async () => {
	const repo = makeRepo();
	const restore = withScript(writeScript);
	try {
		const r = await tool.execute(
			"id",
			{
				tasks: [
					{ agent: "wt-writer", task: "a" },
					{ agent: "wt-writer", task: "b" },
				],
				worktree: true,
				agentScope: "project",
				confirmProjectAgents: true,
			},
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual(r.isError, true);
		const branches = r.details.results.map((item) => item.worktree?.branch).filter(Boolean);
		assert.equal(branches.length, 2);
		for (const branch of branches) assert.match(r.content[0].text, new RegExp(branch));
	} finally {
		restore();
		fs.rmSync(repo, { recursive: true, force: true });
	}
});

test("worktree 保留 monorepo 子目录前缀且跳过 pre-commit 钩子与 GPG 签名", async () => {
	const repo = makeRepo();
	const sub = join(repo, "packages", "web");
	fs.mkdirSync(sub, { recursive: true });
	fs.writeFileSync(join(sub, "index.ts"), "export const x = 1;\n");
	git(repo, ["add", "."]);
	git(repo, ["commit", "-m", "add sub"]);
	// 故意启用会失败的 pre-commit 钩子与 gpgsign，验证 finalizeWorktree 不会被阻断。
	git(repo, ["config", "commit.gpgsign", "true"]);
	const hookPath = join(repo, ".git", "hooks", "pre-commit");
	fs.writeFileSync(hookPath, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

	const restore = withScript(
		`require("node:fs").writeFileSync("sub-out.txt","from-sub");${message}`,
	);
	try {
		const r = await invoke("wt-writer", sub);
		assert.notEqual(r.isError, true, JSON.stringify(r.content));
		const branch = r.details.results[0].worktree?.branch;
		assert.ok(branch);
		assert.equal(git(repo, ["show", `${branch}:packages/web/sub-out.txt`]), "from-sub");
	} finally {
		restore();
		fs.rmSync(repo, { recursive: true, force: true });
	}
});
