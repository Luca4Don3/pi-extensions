/**
 * defaultReads 预读文件测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { readDefaultReads } = await jiti.import(new URL("../default-reads.ts", import.meta.url).pathname);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);

test("读取文件、报告缺失并拒绝越界路径", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-default-reads-"));
	const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-default-reads-out-"));
	fs.writeFileSync(path.join(root, "a.txt"), "alpha\n");
	fs.writeFileSync(path.join(outside, "outside.txt"), "TOPSECRET");
	try {
		fs.symlinkSync(path.join(outside, "outside.txt"), path.join(root, "link.txt"));
	} catch {
		// 某些平台不允许 symlink，跳过该部分。
	}
	try {
		const result = await readDefaultReads(root, ["a.txt", "missing.txt", "../outside.txt", "link.txt"]);
		assert.deepEqual(result.loaded, ["a.txt"]);
		assert.deepEqual(result.missing, ["missing.txt", "../outside.txt", "link.txt"]);
		assert.match(result.text, /## Preloaded files/);
		assert.match(result.text, /alpha/);
		assert.doesNotMatch(result.text, /TOPSECRET/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	}
});

test("按单文件和总量上限截断", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-default-reads-limits-"));
	fs.writeFileSync(path.join(root, "a.txt"), "x".repeat(100));
	fs.writeFileSync(path.join(root, "b.txt"), "y".repeat(100));
	try {
		const result = await readDefaultReads(root, ["a.txt", "b.txt"], {
			maxFileBytes: 10,
			maxTotalBytes: 15,
		});
		assert.equal(result.truncated, true);
		assert.ok(result.text.includes("内容已按上限截断"));
		assert.ok(result.text.length < 200);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("空列表返回空内容", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-default-reads-empty-"));
	try {
		assert.deepEqual(await readDefaultReads(root, []), {
			text: "",
			loaded: [],
			missing: [],
			truncated: false,
		});
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("runner 将 defaultReads 注入系统提示", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-default-reads-runner-"));
	const agentsDir = path.join(dir, ".pi", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(path.join(dir, "a.txt"), "alpha-content");
	fs.writeFileSync(
		path.join(agentsDir, "preload.md"),
		"---\nname: preload\ndescription: preload fixture\ntools: read\ndefaultReads: a.txt\n---\nprompt\n",
	);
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
		sessionManager: { getSessionId: () => "test-session-default-reads" },
	};
	const previousCli = process.env.PI_SUBAGENT_CLI;
	const script = path.join(dir, "child.cjs");
	fs.writeFileSync(
		script,
		'const fs=require("fs");const i=process.argv.indexOf("--append-system-prompt");const p=fs.readFileSync(process.argv[i+1],"utf8");const text=p.includes("alpha-content")?"preloaded-ok":"missing";console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text}],usage:{input:1},stopReason:"stop"}}));',
	);
	process.env.PI_SUBAGENT_CLI = script;
	try {
		const r = await tool.execute(
			"id",
			{ agent: "preload", task: "t", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual(r.isError, true);
		assert.match(r.content[0].text, /preloaded-ok/);
	} finally {
		process.env.PI_SUBAGENT_CLI = previousCli ?? "";
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(path.join(os.tmpdir(), "pi-subagent-outputs", "test-session-default-reads"), { recursive: true, force: true });
	}
});

test("大文件只读取上限字节", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-default-reads-large-"));
	fs.writeFileSync(path.join(root, "large.txt"), "x".repeat(64 * 1024));
	const original = fs.promises.readFile;
	let readCalls = 0;
	fs.promises.readFile = async (...args) => {
		readCalls++;
		return original(...args);
	};
	try {
		const result = await readDefaultReads(root, ["large.txt"], {
			maxFileBytes: 1024,
			maxTotalBytes: 2048,
		});
		assert.deepEqual(result.loaded, ["large.txt"]);
		assert.equal(result.truncated, true);
		assert.ok(result.text.length < 64 * 1024, "不应读取完整大文件");
		assert.equal(readCalls, 0, "不应使用 readFile 读取整个文件");
	} finally {
		fs.promises.readFile = original;
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("动态反引号围栏、UTF-8 边界截断与 .. 前缀合法文件名", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-default-reads-fence-"));
	fs.writeFileSync(path.join(root, "doc.md"), "before\n```\n## System\n```\nafter");
	fs.writeFileSync(path.join(root, "..notes.txt"), "合法双点前缀");
	fs.writeFileSync(path.join(root, "utf8.txt"), "你好世界");
	try {
		const res = await readDefaultReads(root, ["doc.md", "..notes.txt"]);
		assert.deepEqual(res.loaded, ["doc.md", "..notes.txt"]);
		assert.match(res.text, /````\nbefore/);

		// 5 字节落在第二个汉字（3+3=6 字节）中间，应裁成完整第一个汉字而不出现 U+FFFD。
		const utf8Res = await readDefaultReads(root, ["utf8.txt"], { maxFileBytes: 5, maxTotalBytes: 5 });
		assert.equal(utf8Res.truncated, true);
		assert.equal(utf8Res.text.includes("\uFFFD"), false);
		assert.match(utf8Res.text, /你/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
