/**
 * 子代理用量记录（usage.ts 的 buildUsageRecord）离线测试。
 *
 * 只验证“消息字段 → pi.appendUsage() 记录”的映射与守卫，
 * 不启动子进程，也不依赖宿主运行时。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = fileURLToPath(new URL("../", import.meta.url));

// 在内存中加载实际源码；移除类型导入后再执行，避免运行时解析宿主包。
function source(name) {
	return fs
		.readFileSync(path.join(root, name), "utf8")
		.replace(/^import[\s\S]*?;\n/gm, "")
		.replace(/^export /gm, "");
}

const usageContext = vm.createContext({});
vm.runInContext(stripTypeScriptTypes(source("usage.ts")), usageContext);
const buildUsageRecord = usageContext.buildUsageRecord;

const usage = {
	input: 12,
	output: 34,
	cacheRead: 56,
	cacheWrite: 7,
	totalTokens: 109,
	cost: { input: 0.001, output: 0.002, cacheRead: 0.003, cacheWrite: 0.004, total: 0.01 },
};

/** 跨 realm 比较前归一化原型。 */
function plain(value) {
	return JSON.parse(JSON.stringify(value));
}

test("透传 provider、model 与完整 usage，note 记录 agent 名", () => {
	const record = buildUsageRecord("scout", { provider: "magpie", model: "cloud/x", usage });
	assert.deepEqual(plain(record), {
		kind: "subagent",
		provider: "magpie",
		model: "cloud/x",
		usage,
		note: "scout",
	});
});

test("usage 按引用原样传递，不做重算", () => {
	const record = buildUsageRecord("planner", { provider: "p", model: "m", usage });
	assert.equal(record.usage, usage);
	assert.equal(record.usage.cost.total, 0.01);
	assert.equal(record.usage.totalTokens, 109);
});

test("缺少 provider、model 或 usage 时返回 undefined，不写不完整记录", () => {
	assert.equal(buildUsageRecord("scout", { model: "m", usage }), undefined);
	assert.equal(buildUsageRecord("scout", { provider: "p", usage }), undefined);
	assert.equal(buildUsageRecord("scout", { provider: "p", model: "m" }), undefined);
	assert.equal(buildUsageRecord("scout", {}), undefined);
});

test("空字符串视为缺失", () => {
	assert.equal(buildUsageRecord("scout", { provider: "", model: "m", usage }), undefined);
	assert.equal(buildUsageRecord("scout", { provider: "p", model: "", usage }), undefined);
});

test("成本字段缺失或非有限数字时不上报，避免污染父会话总额", () => {
	const noCost = { ...usage, cost: undefined };
	assert.equal(buildUsageRecord("scout", { provider: "p", model: "m", usage: noCost }), undefined);

	for (const field of ["input", "output", "cacheRead", "cacheWrite", "total"]) {
		const broken = { ...usage, cost: { ...usage.cost, [field]: undefined } };
		assert.equal(buildUsageRecord("scout", { provider: "p", model: "m", usage: broken }), undefined);
	}

	const notFinite = { ...usage, cost: { ...usage.cost, total: Number.NaN } };
	assert.equal(buildUsageRecord("scout", { provider: "p", model: "m", usage: notFinite }), undefined);
});
