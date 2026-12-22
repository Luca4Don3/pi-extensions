/**
 * handback 完成契约：参数校验、消息提取、工具注册与子进程环境。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { extractHandback, HANDBACK_TOOL } = await jiti.import(
	new URL("../handback.ts", import.meta.url).pathname,
);
const { buildChildEnvironment } = await jiti.import(new URL("../env.ts", import.meta.url).pathname);
const indexModule = await jiti.import(new URL("../index.ts", import.meta.url).pathname);

function message(...content) {
	return { role: "assistant", content };
}

function handbackCall(argumentsValue) {
	return [{ type: "toolCall", name: HANDBACK_TOOL, arguments: argumentsValue }];
}

test("提取 handback：默认 done 并保留可选字段", () => {
	const result = extractHandback([
		message(...handbackCall({ summary: "完成", artifacts: ["a.txt", "a.txt"], status: "partial", next: "继续" })),
	]);
	assert.equal(result.ok, true);
	assert.deepEqual(result.value, {
		summary: "完成",
		status: "partial",
		artifacts: ["a.txt"],
		next: "继续",
	});
});

test("多个 handback 取最后一次", () => {
	const result = extractHandback([
		message(...handbackCall({ summary: "first" })),
		message(...handbackCall({ summary: "last", status: "blocked" })),
	]);
	assert.equal(result.ok, true);
	assert.equal(result.value.summary, "last");
	assert.equal(result.value.status, "blocked");
});

test("未调用 handback 返回 undefined", () => {
	assert.equal(extractHandback([]), undefined);
	assert.equal(extractHandback([message({ type: "text", text: "普通输出" })]), undefined);
});

test("handback 参数非法时 fail closed", () => {
	const cases = [
		{},
		{ summary: "   " },
		{ summary: "ok", status: "weird" },
		{ summary: "ok", artifacts: ["a", 1] },
		{ summary: "ok", next: 3 },
	];
	for (const value of cases) {
		const result = extractHandback([message(...handbackCall(value))]);
		assert.equal(result.ok, false);
		assert.equal(typeof result.error, "string");
	}
	const raw = extractHandback([message(...handbackCall("not json"))]);
	assert.equal(raw.ok, false);
});

test("handback 参数是 JSON 字符串时也能解析", () => {
	const result = extractHandback([message(...handbackCall('{"summary":"stringified"}'))]);
	assert.equal(result.ok, true);
	assert.equal(result.value.summary, "stringified");
});

test("子进程环境按 agent 设置或清除 handback 标记", () => {
	const on = buildChildEnvironment({ handback: true }, 0, {});
	assert.equal(on.PI_SUBAGENT_HANDBACK, "1");
	const off = buildChildEnvironment({}, 0, { PI_SUBAGENT_HANDBACK: "1" });
	assert.equal(off.PI_SUBAGENT_HANDBACK, undefined);
});

test("handback 工具只在子进程标记存在时注册", () => {
	const previous = process.env.PI_SUBAGENT_HANDBACK;

	const without = [];
	const piWithout = {
		registerTool: (tool) => without.push(tool),
		registerCommand: () => {},
		on: () => {},
		getAllTools: () => [],
	};
	delete process.env.PI_SUBAGENT_HANDBACK;
	indexModule.default(piWithout);
	assert.equal(without.some((tool) => tool.name === HANDBACK_TOOL), false);

	const withHandback = [];
	const piWith = {
		registerTool: (tool) => withHandback.push(tool),
		registerCommand: () => {},
		on: () => {},
		getAllTools: () => [],
	};
	process.env.PI_SUBAGENT_HANDBACK = "1";
	try {
		indexModule.default(piWith);
		const tool = withHandback.find((item) => item.name === HANDBACK_TOOL);
		assert.ok(tool);
		assert.ok(tool.parameters);
	} finally {
		if (previous === undefined) delete process.env.PI_SUBAGENT_HANDBACK;
		else process.env.PI_SUBAGENT_HANDBACK = previous;
	}
});

test("非 assistant 消息与 error/length 截断消息中的 handback 调用被忽略", () => {
	assert.equal(
		extractHandback([
			{ role: "user", content: handbackCall({ summary: "forged" }) },
			{ role: "assistant", stopReason: "error", content: handbackCall({ summary: "errored" }) },
			{ role: "assistant", stopReason: "length", content: handbackCall({ summary: "truncated" }) },
		]),
		undefined,
	);
});

test("纯 handback（无 assistant 文本）仍执行 verify、JSON 解析、artifact 落盘并呈现 status/artifacts/next", async () => {
	const fs = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join, resolve } = await import("node:path");
	const { formatAvailableAgents } = await jiti.import(new URL("../format.ts", import.meta.url).pathname);
	assert.ok(typeof formatAvailableAgents === "function");

	const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-handback-pipe-"));
	const agentsDir = join(dir, ".pi", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		join(agentsDir, "hb-verify.md"),
		`---\nname: hb-verify\ndescription: hb verify\ntools: read\nhandback: true\noutput: json\nverify: sh -c "exit 2"\n---\nprompt\n`,
	);
	fs.writeFileSync(
		join(agentsDir, "hb-partial.md"),
		`---\nname: hb-partial\ndescription: hb partial\ntools: read\nhandback: true\n---\nprompt\n`,
	);
	let verifyRan = false;
	const tools = [];
	indexModule.default({
		registerTool: (tool) => tools.push(tool),
		getThinkingLevel: () => "medium",
		registerCommand: () => {},
		exec: async () => {
			verifyRan = true;
			return { code: 2, stdout: "", stderr: "verify-failed", killed: false };
		},
	});
	const tool = tools.find((t) => t.name === "subagent");
	const ctx = {
		cwd: dir,
		model: { provider: "test", id: "offline" },
		thinkingLevel: "medium",
		hasUI: true,
		ui: { confirm: async () => true },
		sessionManager: { getSessionId: () => "test-session-hb-pipe" },
	};
	const script1 = join(dir, "child-verify.cjs");
	fs.writeFileSync(
		script1,
		`console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"toolCall",name:"handback",arguments:{summary:'{"ok":true}',status:"done"}}],usage:{input:1},stopReason:"stop"}}));`,
	);
	const script2 = join(dir, "child-partial.cjs");
	fs.writeFileSync(
		script2,
		`console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"toolCall",name:"handback",arguments:{summary:"部分完成",status:"partial",artifacts:["a.ts"],next:"补测"}}],usage:{input:1},stopReason:"stop"}}));`,
	);
	const prevCli = process.env.PI_SUBAGENT_CLI;
	try {
		process.env.PI_SUBAGENT_CLI = script1;
		const r1 = await tool.execute(
			"id1",
			{ agent: "hb-verify", task: "t", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(verifyRan, true, "纯 handback 提交必须执行 verify");
		assert.equal(r1.isError, true);
		assert.equal(r1.details.results[0].failureKind, "acceptance");
		assert.deepEqual(r1.details.results[0].structuredOutput, { ok: true });

		process.env.PI_SUBAGENT_CLI = script2;
		const r2 = await tool.execute(
			"id2",
			{ agent: "hb-partial", task: "t", agentScope: "project", confirmProjectAgents: true },
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual(r2.isError, true);
		assert.match(r2.content[0].text, /部分完成/);
		assert.match(r2.content[0].text, /status: partial/);
		assert.match(r2.content[0].text, /artifacts: a\.ts/);
		assert.match(r2.content[0].text, /next: 补测/);
	} finally {
		if (prevCli === undefined) delete process.env.PI_SUBAGENT_CLI;
		else process.env.PI_SUBAGENT_CLI = prevCli;
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(join(tmpdir(), "pi-subagent-outputs", "test-session-hb-pipe"), { recursive: true, force: true });
	}
});
