/**
 * 父会话实时状态流：将后台与 live RPC 子代理的实时阶段、工具调用与文本预览
 * 节流同步到父会话的状态栏（setStatus）与常驻组件（setWidget），并在全部任务
 * 结束或会话关闭时自动清理。
 */

import { getFinalOutput } from "./message-output.js";
import type { SingleResult } from "./types.js";

export const PARENT_STATUS_KEY = "subagent";
export const PARENT_WIDGET_KEY = "subagent-live";
const DEFAULT_THROTTLE_MS = 250;
const MAX_WIDGET_JOBS = 5;
const MAX_PREVIEW_CHARS = 72;

export interface LiveProgress {
	phase?: string;
	currentTool?: string;
	lastText?: string;
	turns?: number;
	updatedAt: number;
}

export interface LiveStatusJobView {
	id: string;
	agent: string;
	status: string;
	live?: boolean;
	ownerPid?: number;
	startedAt: number;
	liveProgress?: LiveProgress;
}

export interface ParentStatusSink {
	setStatus?: (key: string, text: string | undefined) => void;
	setWidget?: (key: string, content: string[] | undefined) => void;
}

let activeSink: ParentStatusSink | undefined;
let lastRenderedAt = 0;
let pendingTimer: ReturnType<typeof setTimeout> | undefined;
let latestJobs: LiveStatusJobView[] = [];

/** 绑定父会话 UI 接收端（在 session_start 或后台任务启动时挂载）。 */
export function attachParentStatusSink(sink: ParentStatusSink | undefined): void {
	if (!sink) return;
	if (typeof sink.setStatus !== "function" && typeof sink.setWidget !== "function") return;
	activeSink = sink;
}

/** 清理父会话状态与定时器（在 session_shutdown 或测试收尾时调用）。 */
export function clearParentStatusSink(): void {
	if (pendingTimer) {
		clearTimeout(pendingTimer);
		pendingTimer = undefined;
	}
	const sink = activeSink;
	activeSink = undefined;
	latestJobs = [];
	lastRenderedAt = 0;
	if (sink) {
		try {
			sink.setStatus?.(PARENT_STATUS_KEY, undefined);
			sink.setWidget?.(PARENT_WIDGET_KEY, undefined);
		} catch {
			// UI 清理失败不影响退出。
		}
	}
}

function compactOneLine(text: string, maxChars = MAX_PREVIEW_CHARS): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

/** 将单条实时进度格式化为紧凑行内摘要（用于状态栏、widget 与 subagent-jobs）。 */
export function formatLiveProgress(progress: LiveProgress | undefined): string {
	if (!progress) return "";
	const parts: string[] = [];
	if (progress.currentTool) {
		parts.push(`tool:${progress.currentTool}`);
	} else if (progress.phase) {
		parts.push(progress.phase);
	}
	if (progress.turns && progress.turns > 0) {
		parts.push(`${progress.turns}t`);
	}
	if (progress.lastText) {
		parts.push(compactOneLine(progress.lastText, 48));
	}
	return parts.join(" · ");
}

/** 生成父会话底部状态栏的一行摘要。 */
export function formatParentStatusText(active: readonly LiveStatusJobView[]): string | undefined {
	if (active.length === 0) return undefined;
	if (active.length === 1) {
		const job = active[0];
		const detail = formatLiveProgress(job.liveProgress);
		return detail
			? `subagent: 1 running (${job.agent} · ${detail})`
			: `subagent: 1 running (${job.agent})`;
	}
	const names = active.slice(0, 3).map((job) => job.agent);
	const suffix = active.length > 3 ? ` +${active.length - 3}` : "";
	return `subagent: ${active.length} running (${names.join(", ")}${suffix})`;
}

/** 生成父会话实时状态流 widget 文本行（有界，最多显示 5 个运行中子代理）。 */
export function formatParentWidgetLines(
	active: readonly LiveStatusJobView[],
	now = Date.now(),
): string[] | undefined {
	if (active.length === 0) return undefined;
	const lines: string[] = [`Subagents running (${active.length}):`];
	for (const job of active.slice(0, MAX_WIDGET_JOBS)) {
		const elapsedSec = Math.max(0, (now - job.startedAt) / 1000).toFixed(1);
		const tag = job.live ? `${job.agent} · live` : job.agent;
		const p = job.liveProgress;
		const stage = p?.currentTool ? `tool:${p.currentTool}` : (p?.phase || "running");
		const turns = p?.turns && p.turns > 0 ? ` · ${p.turns}t` : "";
		const preview = p?.lastText ? ` — ${compactOneLine(p.lastText, MAX_PREVIEW_CHARS)}` : "";
		lines.push(`  • ${job.id} [${tag}] ${stage}${turns} (${elapsedSec}s)${preview}`);
	}
	if (active.length > MAX_WIDGET_JOBS) {
		lines.push(`  … +${active.length - MAX_WIDGET_JOBS} more (use /subagent-jobs)`);
	}
	return lines;
}

function activeLocalJobs(jobs: Iterable<LiveStatusJobView>): LiveStatusJobView[] {
	const active: LiveStatusJobView[] = [];
	for (const job of jobs) {
		if (job.status !== "running") continue;
		if (job.ownerPid && job.ownerPid !== process.pid) continue;
		active.push(job);
	}
	return active.sort((a, b) => a.startedAt - b.startedAt);
}

function flushRender(): void {
	if (pendingTimer) {
		clearTimeout(pendingTimer);
		pendingTimer = undefined;
	}
	if (!activeSink) return;
	lastRenderedAt = Date.now();
	const active = activeLocalJobs(latestJobs);
	try {
		activeSink.setStatus?.(PARENT_STATUS_KEY, formatParentStatusText(active));
		activeSink.setWidget?.(PARENT_WIDGET_KEY, formatParentWidgetLines(active, lastRenderedAt));
	} catch {
		// UI 渲染异常不得干扰子代理执行。
	}
}

/**
 * 将当前后台任务快照同步到父会话 UI。
 * 全部任务清空或显式 force=true 时立即刷新；高频中间进度按 250ms 节流合并。
 */
export function syncParentLiveStatus(
	jobs: Iterable<LiveStatusJobView>,
	force = false,
	throttleMs = DEFAULT_THROTTLE_MS,
): void {
	latestJobs = [...jobs];
	if (!activeSink) return;
	const active = activeLocalJobs(latestJobs);
	const now = Date.now();
	if (force || active.length === 0 || now - lastRenderedAt >= throttleMs) {
		flushRender();
		return;
	}
	if (!pendingTimer) {
		pendingTimer = setTimeout(() => {
			pendingTimer = undefined;
			flushRender();
		}, Math.max(10, throttleMs - (now - lastRenderedAt)));
		pendingTimer.unref?.();
	}
}

/** 从普通子进程 onUpdate 回调的 SingleResult 提取实时进度。 */
export function extractProgressFromResult(
	result: SingleResult,
	statusText?: string,
): LiveProgress {
	const now = Date.now();
	const turns = result.usage?.turns ?? 0;
	let currentTool: string | undefined;
	for (let i = result.messages.length - 1; i >= 0; i--) {
		const msg = result.messages[i];
		if (msg.role === "toolResult") break;
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (let j = msg.content.length - 1; j >= 0; j--) {
				const part = msg.content[j];
				if (part && typeof part === "object" && part.type === "toolCall" && "name" in part) {
					currentTool = String(part.name);
					break;
				}
			}
			if (currentTool) break;
		}
	}
	const output = getFinalOutput(result.messages);
	const lastText = output ? compactOneLine(output, MAX_PREVIEW_CHARS) : undefined;
	const phase =
		statusText && statusText.includes("等待")
			? "waiting"
			: currentTool
				? "tool"
				: lastText
					? "responding"
					: "running";
	return {
		phase,
		currentTool,
		lastText,
		turns,
		updatedAt: now,
	};
}

/** 从 live RPC 事件流增量提取实时进度。 */
export function extractProgressFromRpcEvent(
	event: { type?: string; [key: string]: unknown },
	prev?: LiveProgress,
): LiveProgress | undefined {
	const now = Date.now();
	const type = event.type;
	if (type === "turn_start") {
		return {
			...prev,
			phase: "thinking",
			currentTool: undefined,
			updatedAt: now,
		};
	}
	if (type === "tool_execution_start") {
		const toolName =
			typeof event.toolName === "string"
				? event.toolName
				: typeof event.name === "string"
					? event.name
					: undefined;
		return {
			...prev,
			phase: "tool",
			currentTool: toolName || "tool",
			updatedAt: now,
		};
	}
	if (type === "tool_execution_end") {
		return {
			...prev,
			phase: "thinking",
			currentTool: undefined,
			updatedAt: now,
		};
	}
	if (type === "message_end") {
		const msg = event.message as { role?: string; content?: unknown } | undefined;
		if (msg?.role !== "assistant") return undefined;
		let text = "";
		if (Array.isArray(msg.content)) {
			for (const part of msg.content) {
				if (part && typeof part === "object" && (part as { type?: string }).type === "text") {
					const piece = (part as { text?: unknown }).text;
					if (typeof piece === "string") text += piece;
				}
			}
		}
		return {
			...prev,
			phase: text.trim() ? "responding" : (prev?.phase ?? "running"),
			currentTool: undefined,
			lastText: text.trim() ? compactOneLine(text, MAX_PREVIEW_CHARS) : prev?.lastText,
			turns: (prev?.turns ?? 0) + 1,
			updatedAt: now,
		};
	}
	return undefined;
}
