/**
 * 技能路径解析。
 *
 * agent 的 `skills` 数组同时接受：
 * - 路径：绝对路径、含分隔符、或以 `.md` 结尾，相对 cwd 解析；
 * - 名称：在项目 `.pi/skills`、`.agents/skills` 与用户 skills 目录中查找，
 *   匹配目录名、`<name>.md` 或 SKILL.md frontmatter 里的 `name`。
 *
 * 找不到的技能返回 missing，由调用方在启动子进程前拒绝（fail closed），
 * 避免 Pi 静默警告后按“没有技能”运行。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

const SKILL_FILE = "SKILL.md";
const MAX_SCAN_DEPTH = 4;
const MAX_SCAN_ENTRIES = 2000;
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".cache", ".temp"]);

export interface SkillResolution {
	/** 解析后的绝对路径，按输入顺序去重。 */
	paths: string[];
	/** 未找到的技能名或路径，按输入顺序。 */
	missing: string[];
}

function isPathLike(value: string): boolean {
	return path.isAbsolute(value) || value.includes("/") || value.includes("\\") || /\.md$/i.test(value);
}

function readSkillName(file: string): string | undefined {
	try {
		const { frontmatter } = parseFrontmatter<Record<string, unknown>>(fs.readFileSync(file, "utf8"));
		const name = frontmatter?.name;
		return typeof name === "string" && name.trim() ? name.trim() : undefined;
	} catch {
		return undefined;
	}
}

function scanDirectory(
	dir: string,
	name: string,
	depth: number,
	budget: { entries: number },
): string | undefined {
	if (depth > MAX_SCAN_DEPTH || budget.entries >= MAX_SCAN_ENTRIES) return undefined;
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return undefined;
	}
	for (const entry of entries) {
		if (budget.entries >= MAX_SCAN_ENTRIES) return undefined;
		budget.entries++;
		if (!entry.isFile() || entry.name.toLowerCase() !== SKILL_FILE.toLowerCase()) continue;
		const file = path.join(dir, entry.name);
		if (path.basename(dir) === name || readSkillName(file) === name) return dir;
	}
	for (const entry of entries) {
		if (budget.entries >= MAX_SCAN_ENTRIES) return undefined;
		if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue;
		const found = scanDirectory(path.join(dir, entry.name), name, depth + 1, budget);
		if (found) return found;
	}
	return undefined;
}

function safeRealpath(target: string): string | undefined {
	try {
		return fs.realpathSync(target);
	} catch {
		return undefined;
	}
}

function isWithinRealRoot(realTarget: string, realRoot: string): boolean {
	const rel = path.relative(realRoot, realTarget);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isWithinAnyRealRoot(realTarget: string, allowedRealRoots: readonly string[]): boolean {
	return allowedRealRoots.some((root) => isWithinRealRoot(realTarget, root));
}

function validateSkillTarget(candidate: string, allowedRealRoots: readonly string[]): string | undefined {
	const real = safeRealpath(candidate);
	if (!real || !isWithinAnyRealRoot(real, allowedRealRoots)) return undefined;
	try {
		const stat = fs.statSync(real);
		if (stat.isFile()) {
			return /\.md$/i.test(real) ? candidate : undefined;
		}
		if (stat.isDirectory()) {
			const skillFile = path.join(candidate, SKILL_FILE);
			const realSkillFile = safeRealpath(skillFile);
			if (!realSkillFile || !isWithinAnyRealRoot(realSkillFile, allowedRealRoots)) return undefined;
			return fs.statSync(realSkillFile).isFile() ? candidate : undefined;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function findInDirectory(root: string, name: string): string | undefined {
	if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) return undefined;
	const realRoot = safeRealpath(root);
	if (!realRoot) return undefined;
	const allowed = [realRoot];
	const direct = path.join(root, name);
	if (validateSkillTarget(direct, allowed)) return direct;
	const standalone = path.join(root, `${name}.md`);
	if (validateSkillTarget(standalone, allowed)) return standalone;
	const found = scanDirectory(root, name, 0, { entries: 0 });
	return found ? validateSkillTarget(found, allowed) : undefined;
}

/**
 * 名称查找的根目录：项目优先，其次用户。
 *
 * 与 Pi 一致：`.pi/skills` 只看当前 cwd；`.agents/skills` 从 cwd 向上
 * 直到仓库根（存在 `.git`）或文件系统根。
 */
export function skillRoots(cwd: string): string[] {
	const resolvedCwd = path.resolve(cwd);
	const roots = [path.join(resolvedCwd, ".pi", "skills")];
	let dir = resolvedCwd;
	while (true) {
		roots.push(path.join(dir, ".agents", "skills"));
		if (fs.existsSync(path.join(dir, ".git"))) break;
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	roots.push(path.join(getAgentDir(), "skills"), path.join(os.homedir(), ".agents", "skills"));
	return [...new Set(roots.map((root) => path.resolve(root)))];
}

function resolvePathSkill(
	value: string,
	cwd: string,
	allowedRealRoots: readonly string[],
): string | undefined {
	const resolved = path.resolve(cwd, value);
	return validateSkillTarget(resolved, allowedRealRoots);
}

function findSkillByName(roots: readonly string[], name: string): string | undefined {
	for (const root of roots) {
		const found = findInDirectory(root, name);
		if (found) return found;
	}
	return undefined;
}

/**
 * 把 agent 的 `skills` 解析为绝对路径。
 *
 * `inherit` 与未声明都返回空解析结果：前者交给 Pi 继承宿主发现，后者由调用方
 * 传 `--no-skills`。`roots` 仅用于测试注入，默认取项目与用户 skills 目录。
 */
export function resolveAgentSkills(
	skills: "inherit" | readonly string[] | undefined,
	cwd: string,
	roots: readonly string[] = skillRoots(cwd),
): SkillResolution {
	if (skills === "inherit" || skills === undefined) return { paths: [], missing: [] };
	const allowedRealRoots = [...new Set([cwd, ...roots].map(safeRealpath).filter((p): p is string => Boolean(p)))];
	const paths: string[] = [];
	const missing: string[] = [];
	const seen = new Set<string>();
	for (const raw of skills) {
		const value = raw.trim();
		if (!value) continue;
		const resolved = isPathLike(value)
			? resolvePathSkill(value, cwd, allowedRealRoots)
			: findSkillByName(roots, value);
		if (!resolved) {
			missing.push(value);
			continue;
		}
		if (seen.has(resolved)) continue;
		seen.add(resolved);
		paths.push(resolved);
	}
	return { paths, missing };
}
