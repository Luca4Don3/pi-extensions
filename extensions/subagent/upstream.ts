/**
 * 检测上游 pi-subagents 是否与我们的扩展同时安装。
 *
 * 两者都注册 `subagent` 工具，同时启用时结果取决于加载顺序；
 * 这里只做明确告警，不擅自禁用任何一方。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const UPSTREAM_RE = /(^|[:/\\])pi-subagents(?:@[^/\\]*)?(?:\.git)?(?:#.*)?$/i;

function readJson(file: string): Record<string, unknown> | undefined {
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function packageEntries(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.map((entry) => {
			if (typeof entry === "string") return entry;
			if (entry && typeof entry === "object") {
				const source = (entry as Record<string, unknown>).source;
				return typeof source === "string" ? source : undefined;
			}
			return undefined;
		})
		.filter((entry): entry is string => Boolean(entry));
}

function packageName(file: string): string | undefined {
	const parsed = readJson(file);
	return typeof parsed?.name === "string" ? parsed.name : undefined;
}

export interface UpstreamDetection {
	found: boolean;
	source?: string;
}

export function detectUpstreamPiSubagents(
	agentDir = getAgentDir(),
	cwd = process.cwd(),
): UpstreamDetection {
	const settingsFiles = [
		path.join(agentDir, "settings.json"),
		path.join(cwd, ".pi", "settings.json"),
	];
	for (const file of settingsFiles) {
		const settings = readJson(file);
		const packages = packageEntries(settings?.packages);
		const match = packages.find((entry) => UPSTREAM_RE.test(entry));
		if (match) return { found: true, source: `${file}: packages (${match})` };
	}

	for (const extensionManifest of [
		path.join(agentDir, "extensions", "subagent", "package.json"),
		path.join(agentDir, "extensions", "pi-subagents", "package.json"),
	]) {
		if (packageName(extensionManifest) === "pi-subagents") {
			return { found: true, source: extensionManifest };
		}
	}
	const npmManifest = path.join(agentDir, "npm", "node_modules", "pi-subagents", "package.json");
	if (packageName(npmManifest) === "pi-subagents") {
		return { found: true, source: npmManifest };
	}
	return { found: false };
}
