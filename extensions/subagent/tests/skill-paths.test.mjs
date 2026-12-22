/**
 * 技能路径解析：名称、frontmatter name、路径与 fail-closed 行为。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { resolveAgentSkills, skillRoots } = await jiti.import(
	new URL("../skill-paths.ts", import.meta.url).pathname,
);

fs.mkdirSync(resolve(".temp"), { recursive: true });
const root = fs.mkdtempSync(join(resolve(".temp"), "subagent-skills-"));
const cwd = join(root, "project");
const projectSkills = join(cwd, ".pi", "skills");
const userSkills = join(root, "user-skills");

function writeSkill(dir, name, frontmatterName = name) {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(join(dir, "SKILL.md"), `---\nname: ${frontmatterName}\ndescription: fixture\n---\n`);
}

writeSkill(join(projectSkills, "pdf-tools"), "pdf-tools");
writeSkill(join(projectSkills, "nested", "deep"), "deep", "deep-skill");
writeSkill(join(userSkills, "team-skill"), "team-skill");
fs.writeFileSync(join(userSkills, "quick.md"), "---\nname: quick\ndescription: quick fixture\n---\n");
writeSkill(join(cwd, "skills", "custom"), "custom");
fs.mkdirSync(join(cwd, "skills", "not-a-skill"), { recursive: true });
fs.writeFileSync(join(cwd, "skills", "standalone.md"), "---\nname: standalone\ndescription: standalone fixture\n---\n");
const repo = join(root, "repo");
fs.mkdirSync(join(repo, ".git"), { recursive: true });
writeSkill(join(repo, ".agents", "skills", "ancestor"), "ancestor");
writeSkill(join(repo, ".pi", "skills", "proj"), "proj");
fs.mkdirSync(join(repo, "sub"), { recursive: true });

const roots = [projectSkills, userSkills];

after(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

test("按名称解析项目技能目录", () => {
	assert.deepEqual(resolveAgentSkills(["pdf-tools"], cwd, roots).paths, [join(projectSkills, "pdf-tools")]);
});

test("递归扫描并匹配 SKILL.md frontmatter 的 name", () => {
	const result = resolveAgentSkills(["deep-skill"], cwd, roots);
	assert.deepEqual(result.paths, [join(projectSkills, "nested", "deep")]);
	assert.deepEqual(result.missing, []);
});

test("用户技能根与独立 markdown 技能", () => {
	assert.deepEqual(resolveAgentSkills(["team-skill"], cwd, roots).paths, [join(userSkills, "team-skill")]);
	assert.deepEqual(resolveAgentSkills(["quick"], cwd, roots).paths, [join(userSkills, "quick.md")]);
});

test("路径形式相对 cwd 或绝对路径", () => {
	assert.deepEqual(resolveAgentSkills(["skills/custom"], cwd, roots).paths, [join(cwd, "skills", "custom")]);
	assert.deepEqual(resolveAgentSkills([join(cwd, "skills", "custom")], cwd, roots).paths, [
		join(cwd, "skills", "custom"),
	]);
	assert.deepEqual(resolveAgentSkills(["skills/standalone.md"], cwd, roots).paths, [
		join(cwd, "skills", "standalone.md"),
	]);
});

test("空数组不加载技能", () => {
	assert.deepEqual(resolveAgentSkills([], cwd, roots), { paths: [], missing: [] });
});

test("从子目录向上查找 .agents/skills，停在仓库根", () => {
	const sub = join(repo, "sub");
	assert.deepEqual(resolveAgentSkills(["ancestor"], sub).paths, [join(repo, ".agents", "skills", "ancestor")]);
});

test(".pi/skills 只查当前 cwd，不向祖先查找", () => {
	const sub = join(repo, "sub");
	assert.deepEqual(resolveAgentSkills(["proj"], sub).missing, ["proj"]);
});

test("找不到的技能与缺少 SKILL.md 的目录进入 missing", () => {
	const result = resolveAgentSkills(["missing", "skills/not-a-skill"], cwd, roots);
	assert.deepEqual(result.paths, []);
	assert.deepEqual(result.missing, ["missing", "skills/not-a-skill"]);
});

test("重复的技能路径去重", () => {
	const result = resolveAgentSkills(["pdf-tools", "pdf-tools", "skills/custom"], cwd, roots);
	assert.deepEqual(result.paths, [join(projectSkills, "pdf-tools"), join(cwd, "skills", "custom")]);
});

test("inherit 与未声明都不做解析", () => {
	assert.deepEqual(resolveAgentSkills("inherit", cwd, roots), { paths: [], missing: [] });
	assert.deepEqual(resolveAgentSkills(undefined, cwd, roots), { paths: [], missing: [] });
});

test("skillRoots 默认包含项目技能目录", () => {
	const defaults = skillRoots(cwd);
	assert.ok(defaults.includes(resolve(cwd, ".pi", "skills")));
	assert.ok(defaults.includes(resolve(cwd, ".agents", "skills")));
});

test("拒绝越界路径、目录穿越名称与指向允许根目录外的符号链接", () => {
	const outsideDir = join(root, "outside");
	fs.mkdirSync(outsideDir, { recursive: true });
	const outsideMd = join(outsideDir, "secret.md");
	const outsideJson = join(outsideDir, "auth.json");
	fs.writeFileSync(outsideMd, "secret");
	fs.writeFileSync(outsideJson, '{"token":"secret"}');

	const symlinkEscape = join(cwd, "skills", "leak-outside.md");
	const symlinkNonMd = join(cwd, "skills", "leak-json.md");
	const inCwdJson = join(cwd, "skills", "local.json");
	fs.writeFileSync(inCwdJson, '{"a":1}');
	fs.symlinkSync(outsideMd, symlinkEscape);
	fs.symlinkSync(inCwdJson, symlinkNonMd);

	const escapeSkillDir = join(projectSkills, "escape-dir");
	fs.mkdirSync(escapeSkillDir, { recursive: true });
	fs.symlinkSync(outsideMd, join(escapeSkillDir, "SKILL.md"));

	const result = resolveAgentSkills(
		[
			"../outside/secret.md",
			outsideMd,
			"skills/leak-outside.md",
			"skills/leak-json.md",
			"..",
			".",
			"escape-dir",
		],
		cwd,
		roots,
	);
	assert.deepEqual(result.paths, []);
	assert.deepEqual(result.missing, [
		"../outside/secret.md",
		outsideMd,
		"skills/leak-outside.md",
		"skills/leak-json.md",
		"..",
		".",
		"escape-dir",
	]);
});
