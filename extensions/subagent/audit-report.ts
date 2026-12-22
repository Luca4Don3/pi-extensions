import * as fs from "node:fs";
import * as path from "node:path";
import { artifactRoot, type AuditRecord } from "./artifact.js";

export interface AuditSummary {
	days: number;
	total: number;
	failures: number;
	costUsd: number;
	tokens: number;
	sessions: number;
	byAgent: Record<string, number>;
	byKind: Record<string, number>;
	byDay: Record<string, { total: number; failures: number; costUsd: number; tokens: number }>;
	recentFailures: AuditRecord[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

function isAuditFile(name: string): boolean {
	return /^runs(\.\d+)?\.jsonl$/.test(name);
}

const FAILED_STOP_REASONS = new Set([
	"error",
	"aborted",
	"timeout",
	"empty",
	"acceptance",
	"budget",
	"schema",
	"turns",
	"handback",
]);

/** 读取 artifact 根下所有会话的审计记录，按时间窗口过滤。 */
export async function collectAuditRecords(
	root = artifactRoot(),
	days = 7,
	now = Date.now(),
): Promise<{ records: AuditRecord[]; sessions: number }> {
	const cutoff = now - days * DAY_MS;
	const dated: Array<{ record: AuditRecord; ts: number }> = [];
	let sessions = 0;
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(root, { withFileTypes: true });
	} catch {
		return { records: [], sessions };
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		sessions++;
		const dir = path.join(root, entry.name);
		let files: string[];
		try {
			files = await fs.promises.readdir(dir);
		} catch {
			continue;
		}
		for (const file of files) {
			if (!isAuditFile(file)) continue;
			const fullPath = path.join(dir, file);
			// 仅当调用方未回拨 now 时按 mtime 预过滤：跳过早于时间窗口的旧历史文件，避免全量读盘。
			if (now >= Date.now() - 60_000) {
				try {
					const stat = await fs.promises.stat(fullPath);
					if (stat.mtimeMs < cutoff) continue;
				} catch {
					continue;
				}
			}
			let content: string;
			try {
				content = await fs.promises.readFile(fullPath, "utf8");
			} catch {
				continue;
			}
			for (const line of content.split("\n")) {
				if (!line.trim()) continue;
				try {
					const record = JSON.parse(line) as AuditRecord & { ts?: string };
					const ts = record.ts ? Date.parse(record.ts) : Number.NaN;
					if (Number.isFinite(ts) && ts >= cutoff) dated.push({ record, ts });
				} catch {
					// 忽略损坏行。
				}
			}
		}
	}
	dated.sort((a, b) => a.ts - b.ts);
	return { records: dated.map((item) => item.record), sessions };
}

export function summarizeAudit(
	records: readonly AuditRecord[],
	options: { days?: number; sessions?: number } = {},
): AuditSummary {
	const summary: AuditSummary = {
		days: options.days ?? 7,
		total: records.length,
		failures: 0,
		costUsd: 0,
		tokens: 0,
		sessions: options.sessions ?? 0,
		byAgent: {},
		byKind: {},
		byDay: {},
		recentFailures: [],
	};
	for (const record of records) {
		const cost = typeof record.costUsd === "number" && Number.isFinite(record.costUsd) ? record.costUsd : 0;
		const tokens = typeof record.tokens === "number" && Number.isFinite(record.tokens) ? record.tokens : 0;
		const agent = typeof record.agent === "string" && record.agent ? record.agent : "unknown";
		summary.costUsd += cost;
		summary.tokens += tokens;
		summary.byAgent[agent] = (summary.byAgent[agent] ?? 0) + 1;
		const rawTs = (record as AuditRecord & { ts?: unknown }).ts;
		const day = (typeof rawTs === "string" ? rawTs : "unknown").slice(0, 10);
		const daily = (summary.byDay[day] ??= { total: 0, failures: 0, costUsd: 0, tokens: 0 });
		daily.total++;
		daily.costUsd += cost;
		daily.tokens += tokens;
		const isFailed =
			record.exitCode !== 0 ||
			Boolean(record.failureKind) ||
			(typeof record.stopReason === "string" && FAILED_STOP_REASONS.has(record.stopReason));
		if (isFailed) {
			summary.failures++;
			daily.failures++;
			const kind = record.failureKind || record.stopReason || `exit ${record.exitCode}`;
			summary.byKind[kind] = (summary.byKind[kind] ?? 0) + 1;
			summary.recentFailures.push(record);
		}
	}
	summary.recentFailures = summary.recentFailures.slice(-5);
	return summary;
}

export function formatAuditSummary(summary: AuditSummary): string {
	const lines = [`Subagent 审计（最近 ${summary.days} 天）`];
	if (summary.total === 0) {
		lines.push("没有审计记录。");
		return lines.join("\n");
	}
	lines.push(
		`- 调用 ${summary.total} 次，失败 ${summary.failures}，成本 $${summary.costUsd.toFixed(4)}，tokens ${summary.tokens}`,
	);
	const agents = Object.entries(summary.byAgent)
		.sort((a, b) => b[1] - a[1])
		.map(([name, count]) => `${name} ${count}`)
		.join(", ");
	lines.push(`- 按 agent: ${agents}`);
	const days = Object.entries(summary.byDay).sort(([a], [b]) => a.localeCompare(b));
	if (days.length > 0) {
		lines.push(
			`- 按天: ${days
				.map(
					([day, stat]) =>
						`${day.slice(5)} ${stat.total}${stat.failures ? `/${stat.failures} 失败` : ""} $${stat.costUsd.toFixed(4)}`,
				)
				.join("; ")}`,
		);
	}
	if (summary.failures > 0) {
		const kinds = Object.entries(summary.byKind)
			.sort((a, b) => b[1] - a[1])
			.map(([kind, count]) => `${kind} ${count}`)
			.join(", ");
		lines.push(`- 失败分类: ${kinds}`);
		lines.push("最近失败:");
		for (const failure of summary.recentFailures) {
			const rawTs = (failure as AuditRecord & { ts?: unknown }).ts;
			const ts = typeof rawTs === "string" ? rawTs : "?";
			const taskPreview =
				typeof failure.task === "string" ? failure.task.replace(/\s+/g, " ").trim().slice(0, 80) : "";
			const agent = typeof failure.agent === "string" && failure.agent ? failure.agent : "unknown";
			lines.push(
				`- ${ts} ${agent} (${failure.failureKind || failure.stopReason || "error"}): ${taskPreview}`,
			);
		}
	}
	return lines.join("\n");
}
