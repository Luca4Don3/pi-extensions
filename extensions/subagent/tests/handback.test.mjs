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
