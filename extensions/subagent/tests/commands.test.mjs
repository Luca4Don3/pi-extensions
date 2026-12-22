/**
 * /subagent-doctor、/subagent-audit 命令与 output-schema 边界测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { registerDoctorCommand, registerAuditCommand } = await jiti.import(
	new URL("../commands.ts", import.meta.url).pathname,
);
const { validateAgainstSchema } = await jiti.import(
	new URL("../output-schema.ts", import.meta.url).pathname,
);

test("/subagent-doctor 检查模型作用域与非法信任环境变量，/subagent-audit 兼容空参数", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-cmd-"));
	const agentsDir = path.join(dir, ".pi", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentsDir, "pinned.md"),
		"---\nname: pinned\ndescription: pinned\nmodel: other/model\nmaxTurns: 12\nworktree: true\n---\nprompt\n",
	);
	const commands = new Map();
	const pi = {
		registerCommand: (name, def) => commands.set(name, def),
		getAllTools: () => [{ name: "read" }],
	};
	registerDoctorCommand(pi);
	registerAuditCommand(pi);

	const notices = [];
	const ctx = {
		cwd: dir,
		model: { provider: "test", id: "m" },
		modelRegistry: { getAll: () => [{ provider: "test", id: "m" }, { provider: "other", id: "model" }] },
		ui: { notify: (text, level) => notices.push({ text, level }) },
	};
	const prevScope = process.env.PI_SUBAGENT_ALLOWED_MODELS;
	const prevTrust = process.env.PI_SUBAGENT_TRUST_PROJECT_AGENTS;
	process.env.PI_SUBAGENT_ALLOWED_MODELS = "test/*";
	process.env.PI_SUBAGENT_TRUST_PROJECT_AGENTS = "maybe";
	try {
		await commands.get("subagent-doctor").handler("", ctx);
		assert.equal(notices.length, 1);
		assert.match(notices[0].text, /不在 PI_SUBAGENT_ALLOWED_MODELS 允许范围内/);
		assert.match(notices[0].text, /PI_SUBAGENT_TRUST_PROJECT_AGENTS=maybe → 非法配置/);
		assert.match(notices[0].text, /maxTurns=12/);
		assert.match(notices[0].text, /worktree=true/);

		// undefined args 不崩溃
		await commands.get("subagent-audit").handler(undefined, ctx);
		assert.equal(notices.length, 2);
		assert.match(notices[1].text, /Subagent 审计/);
	} finally {
		if (prevScope === undefined) delete process.env.PI_SUBAGENT_ALLOWED_MODELS;
		else process.env.PI_SUBAGENT_ALLOWED_MODELS = prevScope;
		if (prevTrust === undefined) delete process.env.PI_SUBAGENT_TRUST_PROJECT_AGENTS;
		else process.env.PI_SUBAGENT_TRUST_PROJECT_AGENTS = prevTrust;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("output-schema enum 忽略对象键序，且拒绝非对象子 schema", () => {
	assert.deepEqual(
		validateAgainstSchema({ b: 2, a: 1 }, { enum: [{ a: 1, b: 2 }] }),
		[],
	);
	const badChild = validateAgainstSchema({ x: 1 }, { type: "object", properties: { x: "string" } });
	assert.ok(badChild.some((e) => /非法 schema/.test(e)));
	const badItems = validateAgainstSchema([1], { type: "array", items: "number" });
	assert.ok(badItems.some((e) => /非法 schema/.test(e)));
});
