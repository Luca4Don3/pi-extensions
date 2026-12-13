/**
 * 上游 pi-subagents 共存检测测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { detectUpstreamPiSubagents } = await jiti.import(
	new URL("../upstream.ts", import.meta.url).pathname,
);

test("识别 settings packages 中的上游包", () => {
	const root = fs.mkdtempSync(join(tmpdir(), "pi-upstream-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "repo");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(join(cwd, ".pi"), { recursive: true });
	try {
		fs.writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
			packages: ["git:github.com/nicobailon/pi-subagents"],
		}));
		const found = detectUpstreamPiSubagents(agentDir, cwd);
		assert.equal(found.found, true);
		assert.match(found.source ?? "", /packages/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("识别 extension/npm 目录中的 pi-subagents", () => {
	const root = fs.mkdtempSync(join(tmpdir(), "pi-upstream-"));
	const cwd = join(root, "repo");
	try {
		fs.mkdirSync(join(root, "extensions", "subagent"), { recursive: true });
		fs.writeFileSync(join(root, "extensions", "subagent", "package.json"), JSON.stringify({ name: "pi-subagents" }));
		assert.equal(detectUpstreamPiSubagents(root, cwd).found, true);
		fs.rmSync(join(root, "extensions"), { recursive: true, force: true });
		fs.mkdirSync(join(root, "npm", "node_modules", "pi-subagents"), { recursive: true });
		fs.writeFileSync(join(root, "npm", "node_modules", "pi-subagents", "package.json"), JSON.stringify({ name: "pi-subagents" }));
		assert.equal(detectUpstreamPiSubagents(root, cwd).found, true);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("不把本插件误判为上游", () => {
	const root = fs.mkdtempSync(join(tmpdir(), "pi-upstream-"));
	try {
		fs.writeFileSync(join(root, "settings.json"), JSON.stringify({
			packages: ["git:github.com/Luca4Don3/pi-extensions"],
		}));
		assert.equal(detectUpstreamPiSubagents(root, join(root, "repo")).found, false);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
