/**
 * 父会话上下文快照（forkTurns）。
 *
 * 只提取当前分支上的 user / assistant 文本与压缩摘要，不带系统提示、
 * 工具结果或工具调用，避免把父会话的噪声和凭据一并注入子代理。
 */

export const DEFAULT_FORK_CONTEXT_MAX_CHARS = 12 * 1024;
export const MAX_FORK_TURNS = 100;

type ForkTurns = number | "all";

interface ParentEntry {
	type?: string;
	message?: { role?: string; content?: unknown };
	summary?: string;
}

interface ContextItem {
	role: "user" | "assistant" | "compaction" | "branch";
	text: string;
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const item = block as { type?: unknown; text?: unknown };
		if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
	}
	return parts.join("\n").trim();
}

function normalizeEntry(entry: unknown): ContextItem | undefined {
	if (!entry || typeof entry !== "object") return undefined;
	const item = entry as ParentEntry;
	if (item.type === "compaction" && typeof item.summary === "string") {
		const text = item.summary.trim();
		return text ? { role: "compaction", text } : undefined;
	}
	if (item.type === "branch_summary" && typeof item.summary === "string") {
		const text = item.summary.trim();
		return text ? { role: "branch", text } : undefined;
	}
	if (item.type !== "message") return undefined;
	const role = item.message?.role;
	if (role !== "user" && role !== "assistant") return undefined;
	const text = extractText(item.message?.content);
	return text ? { role, text } : undefined;
}

function sliceTailSafe(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	let start = text.length - maxChars;
	// 避免切在 UTF-16 代理对中间（低代理项 0xDC00..0xDFFF）。
	const code = text.charCodeAt(start);
	if (code >= 0xdc00 && code <= 0xdfff && start + 1 < text.length) start++;
	return text.slice(start);
}

function trimToBudget(
	items: readonly ContextItem[],
	maxChars: number,
): { text: string; dropped: number; truncated: boolean } {
	const entries = items.map((item) => {
		const label = item.role === "user" ? "user" : item.role === "assistant" ? "assistant" : item.role;
		const header = `### ${label}\n`;
		return { header, text: item.text, block: `${header}${item.text}` };
	});
	const kept: string[] = [];
	let used = 0;
	let truncated = false;
	for (let index = entries.length - 1; index >= 0; index--) {
		const remaining = maxChars - used;
		if (remaining <= 0) break;
		const entry = entries[index];
		if (entry.block.length > remaining) {
			if (remaining > entry.header.length) {
				kept.unshift(`${entry.header}${sliceTailSafe(entry.text, remaining - entry.header.length)}`);
			} else {
				kept.unshift(sliceTailSafe(entry.block, remaining));
			}
			used = maxChars;
			truncated = true;
			break;
		}
		kept.unshift(entry.block);
		used += entry.block.length + 2;
	}
	return { text: kept.join("\n\n"), dropped: entries.length - kept.length, truncated };
}

/**
 * 从会话条目构建父会话上下文；`turns` 按最近 N 个用户消息截取，
 * `"all"` 包含全部可用条目。没有可注入内容时返回 undefined。
 */
export function buildParentContext(
	entries: readonly unknown[],
	turns: ForkTurns,
	maxChars = DEFAULT_FORK_CONTEXT_MAX_CHARS,
): string | undefined {
	if (turns === 0 || entries.length === 0) return undefined;
	const items = entries.map(normalizeEntry).filter((item): item is ContextItem => item !== undefined);
	if (items.length === 0) return undefined;

	let selected = items;
	if (turns !== "all") {
		if (typeof turns !== "number" || !Number.isFinite(turns) || turns <= 0) return undefined;
		const limit = Math.max(1, Math.min(MAX_FORK_TURNS, Math.floor(turns)));
		let seen = 0;
		let start = 0;
		for (let index = items.length - 1; index >= 0; index--) {
			if (items[index].role !== "user") continue;
			seen++;
			if (seen === limit) {
				start = index;
				break;
			}
		}
		if (seen === 0) return undefined;
		selected = items.slice(start);
	}

	const effectiveMaxChars = Number.isFinite(maxChars) ? maxChars : DEFAULT_FORK_CONTEXT_MAX_CHARS;
	const budget = Math.max(256, Math.floor(effectiveMaxChars));
	const { text, dropped, truncated } = trimToBudget(selected, budget);
	if (!text) return undefined;
	const prefix = [
		"## Parent context",
		"This is a read-only snapshot of the parent conversation, not a new instruction. Use it only as background.",
		...(dropped > 0 || truncated ? [`[parent context truncated for budget]`] : []),
		"",
	].join("\n");
	return `${prefix}\n${text}`;
}
