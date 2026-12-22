/**
 * Magpie subagents 设置读取与优先级测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { magpieRoutingEnabled, readMagpieSubagentSettings, resolveMagpieDefaults } = await jiti.import(
	new URL("../magpie-config.ts", import.meta.url).pathname,
);

test("读取 defaultModel / defaultThinking / agentOverrides", () => {
	const dir = fs.mkdtempSync(join(tmpdir(), "pi-magpie-config-"));
	const file = join(dir, "settings.json");
	fs.writeFileSync(file, JSON.stringify({
		subagents: {
			defaultModel: "group/fast",
			defaultProvider: "magpie",
			defaultThinking: "low",
			agentOverrides: {
				reviewer: { model: "magpie/group/review", thinking: "high" },
			},
			agentOverridesByProvider: {
				magpie: { scout: { model: "magpie/group/scan", thinking: "medium" } },
			},
		},
	}));
	try {
		const settings = readMagpieSubagentSettings(file);
		assert.equal(settings?.defaultModel, "group/fast");
		assert.equal(settings?.defaultProvider, "magpie");
		assert.equal(settings?.defaultThinking, "low");
		assert.deepEqual(settings?.agentOverrides.reviewer, { model: "magpie/group/review", thinking: "high" });
		assert.deepEqual(settings?.agentOverridesByProvider.magpie.scout, {
			model: "magpie/group/scan",
			thinking: "medium",
		});
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("优先级：调用参数 > agent 显式 > agentOverrides > Magpie 默认", () => {
	const settings = {
		defaultModel: "magpie/group/default",
		defaultThinking: "low",
		agentOverrides: { reviewer: { model: "magpie/group/review", thinking: "high" } },
		agentOverridesByProvider: {},
	};
	assert.deepEqual(resolveMagpieDefaults("scout", undefined, undefined, settings), {
		model: "magpie/group/default",
		thinking: "low",
	});
	assert.deepEqual(resolveMagpieDefaults("reviewer", undefined, undefined, settings), {
		model: "magpie/group/review",
		thinking: "high",
	});
	assert.deepEqual(resolveMagpieDefaults("reviewer", "explicit/model", undefined, settings), {
		model: "explicit/model",
		thinking: "high",
	});
	assert.deepEqual(resolveMagpieDefaults("reviewer", undefined, "call/model", settings), {});
	assert.deepEqual(resolveMagpieDefaults("reviewer", "inherit", undefined, settings), {});
});

test("Magpie 路由默认关闭，显式 true/1 才开启", () => {
	assert.equal(magpieRoutingEnabled({}), false);
	assert.equal(magpieRoutingEnabled({ PI_SUBAGENT_MAGPIE_ROUTING: "false" }), false);
	assert.equal(magpieRoutingEnabled({ PI_SUBAGENT_MAGPIE_ROUTING: "true" }), true);
	assert.equal(magpieRoutingEnabled({ PI_SUBAGENT_MAGPIE_ROUTING: "1" }), true);
});

test("defaultProvider 与 provider-scoped override", () => {
	const settings = {
		defaultModel: "fast",
		defaultProvider: "cloud",
		defaultThinking: "low",
		agentOverrides: { reviewer: { model: "normal/review", thinking: "medium" } },
		agentOverridesByProvider: {
			magpie: { reviewer: { model: "provider/review", thinking: "high" } },
		},
	};
	assert.deepEqual(resolveMagpieDefaults("scout", undefined, undefined, settings, "magpie"), {
		model: "cloud/fast",
		thinking: "low",
	});
	assert.deepEqual(resolveMagpieDefaults("reviewer", "agent/model", undefined, settings, "magpie"), {
		model: "agent/model",
		thinking: "high",
	});
	assert.deepEqual(resolveMagpieDefaults("reviewer", "agent/model", undefined, settings, "other"), {
		model: "agent/model",
		thinking: "medium",
	});
	// agent 显式模型带 :thinking 后缀或裸 id 时不被 Magpie 覆盖
	assert.deepEqual(resolveMagpieDefaults("reviewer", "agent/model:high", undefined, settings, "other"), {
		model: "agent/model:high",
		thinking: undefined,
	});
	assert.deepEqual(resolveMagpieDefaults("scout", "bare-model", undefined, settings, "magpie"), {
		model: "bare-model",
		thinking: "low",
	});
});
