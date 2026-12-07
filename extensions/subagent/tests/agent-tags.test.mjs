/**
 * agentTags 选择逻辑测试。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { findUniqueAgentByTags, discoverAgents } = await jiti.import(
	new URL("../agents.ts", import.meta.url).pathname,
);

const agents = [
	{ name: "scout", tags: ["recon", "read-only"] },
	{ name: "planner", tags: ["recon", "plan"] },
	{ name: "worker", tags: ["implement"] },
];

test("所有标签匹配且唯一时选中", () => {
	assert.equal(findUniqueAgentByTags(agents, ["RECON", "read-only"]).agent?.name, "scout");
	assert.equal(findUniqueAgentByTags(agents, [" implement "]).agent?.name, "worker");
});

test("多个匹配要求改用名称", () => {
	const result = findUniqueAgentByTags(agents, ["recon"]);
	assert.equal(result.agent, undefined);
	assert.match(result.error, /匹配多个/);
});

test("无匹配时列出可用标签", () => {
	const result = findUniqueAgentByTags(agents, ["nope"]);
	assert.equal(result.agent, undefined);
	assert.match(result.error, /可用标签/);
});

test("空标签拒绝", () => {
	assert.match(findUniqueAgentByTags(agents, []).error, /不能为空/);
});

test("内置角色带能力标签", () => {
	const result = discoverAgents("/tmp", "project");
	const scout = result.agents.find((agent) => agent.name === "scout" && agent.source === "builtin");
	assert.deepEqual(scout.tags, ["recon", "read-only", "explore"]);
});
