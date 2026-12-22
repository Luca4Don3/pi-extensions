import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { Text } from "@earendil-works/pi-tui";
import type { AgentScope } from "./agents.js";
import { COLLAPSED_ITEM_COUNT } from "./constants.js";
import { formatToolCall, getDisplayItems, resultOutput, type DisplayItem } from "./format.js";
import { asAgentScope } from "./params.js";
import { isFailedResult, type SingleResult, type SubagentDetails } from "./types.js";
import { aggregateUsage, formatUsageStats } from "./usage.js";

// 剥离终端控制序列（CSI / OSC / ESC），避免子进程输出破坏 TUI 配色或光标位置。
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

function sanitizeTui(text: unknown): string {
	if (typeof text !== "string") return "";
	return text.replace(ANSI_ESCAPE_RE, "");
}

function previewSingleLine(text: unknown, maxChars: number): string {
	const clean = sanitizeTui(text).replace(/\s+/g, " ").trim();
	if (!clean) return "...";
	if (clean.length <= maxChars) return clean;
	let end = maxChars;
	const code = clean.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end--;
	return `${clean.slice(0, end)}...`;
}

function formatAgentLabel(item: { agent?: unknown; agentTags?: unknown; taskId?: unknown } | undefined): string {
	if (typeof item?.agent === "string" && item.agent.trim()) return sanitizeTui(item.agent.trim());
	if (typeof item?.taskId === "string" && item.taskId.trim()) return `resume:${sanitizeTui(item.taskId.trim())}`;
	if (Array.isArray(item?.agentTags)) {
		const tags = item.agentTags
			.filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0)
			.map((tag) => sanitizeTui(tag.trim()));
		if (tags.length > 0) return `[${tags.join("+")}]`;
	}
	return "...";
}

function formatCallBadges(args: Record<string, unknown>, scope: AgentScope): string {
	const badges: string[] = [scope];
	if (args.live) badges.push("live");
	else if (args.background) badges.push("bg");
	if (args.worktree) badges.push("worktree");
	if (args.codemode === true) badges.push("codemode");
	if (typeof args.model === "string" && args.model.trim()) badges.push(sanitizeTui(args.model.trim()));
	return `[${badges.join(" · ")}]`;
}

function failureBadge(r: SingleResult): string | undefined {
	return r.failureKind || r.stopReason || undefined;
}

function formatResultExtras(r: SingleResult, theme: any): string {
	const parts: string[] = [];
	if (r.handback && r.handback.status !== "done") {
		parts.push(theme.fg("warning", `handback: ${sanitizeTui(r.handback.status)}`));
	}
	if (r.worktree?.branch) {
		parts.push(theme.fg("accent", `branch: ${sanitizeTui(r.worktree.branch)}`));
	}
	if (r.artifactPath) {
		parts.push(theme.fg("muted", `artifact: ${sanitizeTui(r.artifactPath)}`));
	}
	if (r.acceptance) {
		parts.push(
			r.acceptance.passed
				? theme.fg("success", "verify: passed")
				: theme.fg("error", `verify: failed (exit ${r.acceptance.exitCode})`),
		);
	}
	return parts.length > 0 ? `\n${parts.join(theme.fg("muted", " · "))}` : "";
}

export function renderCall(args: any, theme: any, _context?: any): Text {
	const safeArgs = args && typeof args === "object" ? args : {};
	const scope: AgentScope = asAgentScope(safeArgs.agentScope);
	const badges = formatCallBadges(safeArgs, scope);
	if (Array.isArray(safeArgs.chain) && safeArgs.chain.length > 0) {
		let text =
			theme.fg("toolTitle", theme.bold("subagent ")) +
			theme.fg("accent", `链式 (${safeArgs.chain.length} 步)`) +
			theme.fg("muted", ` ${badges}`);
		for (let i = 0; i < Math.min(safeArgs.chain.length, 3); i++) {
			const step = safeArgs.chain[i];
			const rawTask = typeof step?.task === "string" ? step.task : "";
			// Clean up {previous} placeholder for display
			const cleanTask = rawTask.replace(/\{previous\}/g, "");
			const preview = previewSingleLine(cleanTask, 40);
			text +=
				"\n  " +
				theme.fg("muted", `${i + 1}.`) +
				" " +
				theme.fg("accent", formatAgentLabel(step)) +
				theme.fg("dim", ` ${preview}`);
		}
		if (safeArgs.chain.length > 3) text += `\n  ${theme.fg("muted", `... 还有 ${safeArgs.chain.length - 3} 个`)}`;
		return new Text(text, 0, 0);
	}
	if (Array.isArray(safeArgs.tasks) && safeArgs.tasks.length > 0) {
		let text =
			theme.fg("toolTitle", theme.bold("subagent ")) +
			theme.fg("accent", `并行 (${safeArgs.tasks.length} 个任务)`) +
			theme.fg("muted", ` ${badges}`);
		for (const t of safeArgs.tasks.slice(0, 3)) {
			const preview = previewSingleLine(t?.task, 40);
			text += `\n  ${theme.fg("accent", formatAgentLabel(t))}${theme.fg("dim", ` ${preview}`)}`;
		}
		if (safeArgs.tasks.length > 3) text += `\n  ${theme.fg("muted", `... 还有 ${safeArgs.tasks.length - 3} 个`)}`;
		return new Text(text, 0, 0);
	}
	const agentName = formatAgentLabel(safeArgs);
	const preview = previewSingleLine(safeArgs.task, 60);
	let text =
		theme.fg("toolTitle", theme.bold("subagent ")) +
		theme.fg("accent", agentName) +
		theme.fg("muted", ` ${badges}`);
	text += `\n  ${theme.fg("dim", preview)}`;
	return new Text(text, 0, 0);
}

export function renderResult(
	result: AgentToolResult<SubagentDetails>,
	{ expanded }: { expanded?: boolean },
	theme: any,
	_context?: any,
): Text {
	const details = result?.details as SubagentDetails | undefined;
	const fallbackContent = Array.isArray(result?.content) ? result.content[0] : undefined;
	if (!details || !Array.isArray(details.results) || details.results.length === 0) {
		return new Text(fallbackContent?.type === "text" ? sanitizeTui(fallbackContent.text) : "(无输出)", 0, 0);
	}

	const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
		const toShow = limit ? items.slice(-limit) : items;
		const skipped = limit && items.length > limit ? items.length - limit : 0;
		let text = "";
		if (skipped > 0) text += theme.fg("muted", `前 ${skipped} 项已省略\n`);
		for (const item of toShow) {
			if (item.type === "text") {
				const clean = sanitizeTui(item.text);
				const preview = expanded ? clean : clean.split("\n").slice(0, 3).join("\n");
				text += `${theme.fg("toolOutput", preview)}\n`;
			} else {
				text += `${theme.fg("muted", "→ ") + sanitizeTui(formatToolCall(item.name, item.args, theme.fg.bind(theme)))}\n`;
			}
		}
		return text.trimEnd();
	};

	const safeUsage = (r: SingleResult) => (r?.usage ? formatUsageStats(r.usage, r.model) : "");

	if (details.mode === "single" && details.results.length === 1) {
		const r = details.results[0];
		const isError = isFailedResult(r);
		const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
		const displayItems = getDisplayItems(r.messages);
		const finalOutput = sanitizeTui(resultOutput(r));
		const badge = isError ? failureBadge(r) : undefined;

		if (expanded) {
			let text = `${icon} ${theme.fg("toolTitle", theme.bold(sanitizeTui(r.agent)))}${theme.fg("muted", ` (${r.agentSource})`)}`;
			if (badge) text += ` ${theme.fg("error", `[${sanitizeTui(badge)}]`)}`;
			if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${sanitizeTui(r.errorMessage)}`)}`;
			text += formatResultExtras(r, theme);
			text += `\n${theme.fg("muted", "─── 任务 ───")}`;
			text += `\n${theme.fg("dim", sanitizeTui(r.task))}`;
			text += `\n${theme.fg("muted", "─── 工具调用 ───")}`;
			const toolCalls = displayItems.filter((i) => i.type === "toolCall");
			if (toolCalls.length === 0) {
				text += `\n${theme.fg("dim", "(none)")}`;
			} else {
				const maxShow = Math.min(toolCalls.length, 30);
				for (let i = 0; i < maxShow; i++) {
					const item = toolCalls[i];
					text += `\n${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}`;
				}
				if (toolCalls.length > maxShow) {
					text += `\n${theme.fg("muted", `... 还有 ${toolCalls.length - maxShow} 次调用`)}`;
				}
			}
			if (finalOutput) {
				text += `\n${theme.fg("muted", "─── 输出 ───")}`;
				const lines = finalOutput.trim().split("\n");
				const maxLines = 60;
				const showLines = lines.slice(0, maxLines);
				text += `\n${theme.fg("toolOutput", showLines.join("\n"))}`;
				if (lines.length > maxLines) {
					text += `\n${theme.fg("muted", `... 还有 ${lines.length - maxLines} 行已省略`)}`;
				}
			}
			const usageStr = safeUsage(r);
			if (usageStr) text += `\n\n${theme.fg("dim", usageStr)}`;
			text += `\n${theme.fg("muted", "(Ctrl+O 折叠)")}`;
			return new Text(text, 0, 0);
		}

		let text = `${icon} ${theme.fg("toolTitle", theme.bold(sanitizeTui(r.agent)))}${theme.fg("muted", ` (${r.agentSource})`)}`;
		if (badge) text += ` ${theme.fg("error", `[${sanitizeTui(badge)}]`)}`;
		if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${sanitizeTui(r.errorMessage)}`)}`;
		else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(无输出)")}`;
		else {
			text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
		}
		text += formatResultExtras(r, theme);
		const usageStr = safeUsage(r);
		if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
		text += `\n${theme.fg("muted", "(Ctrl+O 展开)")}`;
		return new Text(text, 0, 0);
	}

	if (details.mode === "chain") {
		const successCount = details.results.filter((r) => !isFailedResult(r)).length;
		const icon = successCount === details.results.length ? theme.fg("success", "✓") : theme.fg("error", "✗");

		if (expanded) {
			let text = `${icon} ${theme.fg("toolTitle", theme.bold("chain "))}${theme.fg("accent", `${successCount}/${details.results.length} 步`)}`;

			for (const r of details.results) {
				const rFailed = isFailedResult(r);
				const rIcon = !rFailed ? theme.fg("success", "✓") : theme.fg("error", "✗");
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = sanitizeTui(resultOutput(r));
				const badge = rFailed ? failureBadge(r) : undefined;

				text += `\n${theme.fg("muted", `\n─── Step ${r.step}: `) + theme.fg("accent", sanitizeTui(r.agent))} ${rIcon}`;
				if (badge) text += ` ${theme.fg("error", `[${sanitizeTui(badge)}]`)}`;
				if (rFailed && r.errorMessage) text += `\n${theme.fg("error", `Error: ${sanitizeTui(r.errorMessage)}`)}`;
				text += formatResultExtras(r, theme);
				text += `\n${theme.fg("muted", "任务: ")}${theme.fg("dim", sanitizeTui(r.task))}`;

				const toolCalls = displayItems.filter((i) => i.type === "toolCall");
				if (toolCalls.length > 0) {
					const maxShow = Math.min(toolCalls.length, 15);
					for (let i = 0; i < maxShow; i++) {
						const item = toolCalls[i];
						text += `\n${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}`;
					}
					if (toolCalls.length > maxShow) {
						text += `\n${theme.fg("muted", `... +${toolCalls.length - maxShow} 次`)}`;
					}
				}

				if (finalOutput) {
					const lines = finalOutput.trim().split("\n");
					const maxLines = 30;
					if (lines.length > maxLines) {
						text += `\n${theme.fg("muted", `... ${lines.length - maxLines} 行已省略`)}`;
					}
					const showLines = lines.slice(-maxLines);
					text += `\n${theme.fg("toolOutput", showLines.join("\n"))}`;
				}

				const stepUsage = safeUsage(r);
				if (stepUsage) text += `\n${theme.fg("dim", stepUsage)}`;
			}

			const totalUsage = formatUsageStats(aggregateUsage(details.results));
			if (totalUsage) text += `\n\n${theme.fg("dim", `总计: ${totalUsage}`)}`;
			text += `\n${theme.fg("muted", "(Ctrl+O 折叠)")}`;
			return new Text(text, 0, 0);
		}

		// Collapsed view
		let text =
			icon +
			" " +
			theme.fg("toolTitle", theme.bold("chain ")) +
			theme.fg("accent", `${successCount}/${details.results.length} 步`);
		for (const r of details.results) {
			const rFailed = isFailedResult(r);
			const rIcon = !rFailed ? theme.fg("success", "✓") : theme.fg("error", "✗");
			const displayItems = getDisplayItems(r.messages);
			const badge = rFailed ? failureBadge(r) : undefined;
			text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", sanitizeTui(r.agent))} ${rIcon}`;
			if (badge) text += ` ${theme.fg("error", `[${sanitizeTui(badge)}]`)}`;
			if (rFailed && r.errorMessage) text += `\n${theme.fg("error", `Error: ${sanitizeTui(r.errorMessage)}`)}`;
			else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(无输出)")}`;
			else text += `\n${renderDisplayItems(displayItems, 5)}`;
			text += formatResultExtras(r, theme);
		}
		const usageStr = formatUsageStats(aggregateUsage(details.results));
		if (usageStr) text += `\n\n${theme.fg("dim", `总计: ${usageStr}`)}`;
		text += `\n${theme.fg("muted", "(Ctrl+O 展开)")}`;
		return new Text(text, 0, 0);
	}

	if (details.mode === "parallel") {
		const running = details.results.filter((r) => r.exitCode === -1).length;
		const successCount = details.results.filter((r) => r.exitCode !== -1 && !isFailedResult(r)).length;
		const failCount = details.results.length - running - successCount;
		const isRunning = running > 0;
		const icon = isRunning
			? theme.fg("warning", "⏳")
			: failCount > 0
				? theme.fg("warning", "◐")
				: theme.fg("success", "✓");
		const status = isRunning
			? `${successCount + failCount}/${details.results.length} 完成, ${running} 运行中`
			: `${successCount}/${details.results.length} 个任务`;

		if (expanded && !isRunning) {
			let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;

			for (const r of details.results) {
				const rFailed = isFailedResult(r);
				const rIcon = !rFailed ? theme.fg("success", "✓") : theme.fg("error", "✗");
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = sanitizeTui(resultOutput(r));
				const badge = rFailed ? failureBadge(r) : undefined;

				text += `\n${theme.fg("muted", `\n─── `) + theme.fg("accent", sanitizeTui(r.agent))} ${rIcon}`;
				if (badge) text += ` ${theme.fg("error", `[${sanitizeTui(badge)}]`)}`;
				if (rFailed && r.errorMessage) text += `\n${theme.fg("error", `Error: ${sanitizeTui(r.errorMessage)}`)}`;
				text += formatResultExtras(r, theme);
				text += `\n${theme.fg("muted", "任务: ")}${theme.fg("dim", sanitizeTui(r.task))}`;

				const toolCalls = displayItems.filter((i) => i.type === "toolCall");
				if (toolCalls.length > 0) {
					const maxShow = Math.min(toolCalls.length, 15);
					for (let i = 0; i < maxShow; i++) {
						const item = toolCalls[i];
						text += `\n${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}`;
					}
					if (toolCalls.length > maxShow) {
						text += `\n${theme.fg("muted", `... +${toolCalls.length - maxShow} 次`)}`;
					}
				}

				if (finalOutput) {
					const lines = finalOutput.trim().split("\n");
					const maxLines = 30;
					if (lines.length > maxLines) {
						text += `\n${theme.fg("muted", `... ${lines.length - maxLines} 行已省略`)}`;
					}
					const showLines = lines.slice(-maxLines);
					text += `\n${theme.fg("toolOutput", showLines.join("\n"))}`;
				}

				const taskUsage = safeUsage(r);
				if (taskUsage) text += `\n${theme.fg("dim", taskUsage)}`;
			}

			const totalUsage = formatUsageStats(aggregateUsage(details.results));
			if (totalUsage) text += `\n\n${theme.fg("dim", `总计: ${totalUsage}`)}`;
			text += `\n${theme.fg("muted", "(Ctrl+O 折叠)")}`;
			return new Text(text, 0, 0);
		}

		// Collapsed view (or still running)
		let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
		for (const r of details.results) {
			const rFailed = r.exitCode !== -1 && isFailedResult(r);
			const rIcon =
				r.exitCode === -1
					? theme.fg("warning", "⏳")
					: !rFailed
						? theme.fg("success", "✓")
						: theme.fg("error", "✗");
			const displayItems = getDisplayItems(r.messages);
			const badge = rFailed ? failureBadge(r) : undefined;
			text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", sanitizeTui(r.agent))} ${rIcon}`;
			if (badge) text += ` ${theme.fg("error", `[${sanitizeTui(badge)}]`)}`;
			if (rFailed && r.errorMessage) text += `\n${theme.fg("error", `Error: ${sanitizeTui(r.errorMessage)}`)}`;
			else if (displayItems.length === 0)
				text += `\n${theme.fg("muted", r.exitCode === -1 ? "(运行中...)" : "(无输出)")}`;
			else text += `\n${renderDisplayItems(displayItems, 5)}`;
			text += formatResultExtras(r, theme);
		}
		if (!isRunning) {
			const usageStr = formatUsageStats(aggregateUsage(details.results));
			if (usageStr) text += `\n\n${theme.fg("dim", `总计: ${usageStr}`)}`;
		}
		text += `\n${theme.fg("muted", "(Ctrl+O 展开)")}`;
		return new Text(text, 0, 0);
	}

	return new Text(fallbackContent?.type === "text" ? sanitizeTui(fallbackContent.text) : "(无输出)", 0, 0);
}
