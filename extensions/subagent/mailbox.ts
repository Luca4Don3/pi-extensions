/**
 * 文件邮箱：跨父/子 Pi 进程传递 agent 消息。
 *
 * 任务目录在 PI_SUBAGENT_JOB_DIR/mailboxes/<jobId>/；每条消息一个 JSON 文件，
 * 因此不同进程可以并发追加，不需要共享内存或 socket。
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const MAILBOX_JOB_ID_ENV = "PI_SUBAGENT_JOB_ID";
const MAX_MAILBOX_FILES = 200;
let lastMessageTs = 0;

/** 进程内单调时间戳，避免同一毫秒内随机 ID 打乱裁剪顺序。 */
function nextMessageTs(): number {
	const now = Date.now();
	lastMessageTs = now > lastMessageTs ? now : lastMessageTs + 1;
	return lastMessageTs;
}

export interface MailboxMessage {
	id: string;
	from: string;
	to?: string;
	text: string;
	ts: number;
	kind?: "message" | "question" | "reply";
	questionId?: string;
	replyTo?: string;
}

function safeId(value: string): string {
	const safe = value
		.replace(/[^\w.-]+/g, "_")
		.replace(/\.{2,}/g, "_")
		.replace(/^[._]+|[._]+$/g, "")
		.slice(0, 120);
	return safe || "unknown";
}

export function mailboxRoot(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.PI_SUBAGENT_JOB_DIR?.trim();
	return configured
		? path.resolve(configured, "mailboxes")
		: path.join(os.tmpdir(), "pi-subagent-jobs", "mailboxes");
}

export function mailboxDirectory(jobId: string, env: NodeJS.ProcessEnv = process.env): string {
	const root = path.resolve(mailboxRoot(env));
	const target = path.resolve(root, safeId(jobId));
	const rel = path.relative(root, target);
	if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
		return path.join(root, "unknown");
	}
	return target;
}

export function appendMailboxMessage(
	jobId: string,
	input: { from: string; to?: string; text: string; kind?: MailboxMessage["kind"]; questionId?: string; replyTo?: string },
	env: NodeJS.ProcessEnv = process.env,
): MailboxMessage {
	const dir = mailboxDirectory(jobId, env);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const message: MailboxMessage = {
		id: randomUUID(),
		from: input.from,
		to: input.to,
		text: input.text,
		ts: nextMessageTs(),
		...(input.kind ? { kind: input.kind } : {}),
		...(input.questionId ? { questionId: input.questionId } : {}),
		...(input.replyTo ? { replyTo: input.replyTo } : {}),
	};
	const target = path.join(dir, `${message.ts}-${message.id}.json`);
	const tmp = path.join(dir, `.tmp-${randomUUID()}`);
	try {
		fs.writeFileSync(tmp, JSON.stringify(message), {
			encoding: "utf8",
			mode: 0o600,
		});
		fs.renameSync(tmp, target);
	} catch (error) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// ignore
		}
		throw error;
	}
	try {
		const names = fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
		const excess = names.length - MAX_MAILBOX_FILES;
		if (excess > 0) {
			// 修剪最旧消息时尽量保留尚未回复的 supervisor 提问，避免等待中的问题被挤掉。
			const replied = new Set<string>();
			const candidates = names.slice(0, excess);
			let hasQuestionCandidate = false;
			const parsedCandidates = new Map<string, MailboxMessage | undefined>();
			for (const name of candidates) {
				try {
					const msg = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as MailboxMessage;
					parsedCandidates.set(name, msg);
					if (msg?.kind === "question") hasQuestionCandidate = true;
				} catch {
					parsedCandidates.set(name, undefined);
				}
			}
			if (hasQuestionCandidate) {
				for (const name of names) {
					try {
						const msg = parsedCandidates.has(name)
							? parsedCandidates.get(name)
							: (JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as MailboxMessage);
						if (msg?.kind === "reply" && msg.replyTo) replied.add(msg.replyTo);
					} catch {
						// ignore
					}
				}
			}
			for (const name of candidates) {
				const msg = parsedCandidates.get(name);
				if (msg?.kind === "question" && msg.questionId && !replied.has(msg.questionId)) continue;
				try {
					fs.unlinkSync(path.join(dir, name));
				} catch {
					// 并发清理时单个文件可能已删除，继续清理其余文件。
				}
			}
		}
	} catch {
		// 并发清理不影响消息写入。
	}
	return message;
}

/** 轻量统计邮箱消息条数，不读取和解析文件内容（供 graph 等汇总视图使用）。 */
export function countMailboxMessages(jobId: string, env: NodeJS.ProcessEnv = process.env): number {
	const dir = mailboxDirectory(jobId, env);
	try {
		return fs.readdirSync(dir).filter((name) => name.endsWith(".json")).length;
	} catch {
		return 0;
	}
}

export function readMailboxMessages(jobId: string, env: NodeJS.ProcessEnv = process.env): MailboxMessage[] {
	const dir = mailboxDirectory(jobId, env);
	let entries: string[];
	try {
		entries = fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
	} catch {
		return [];
	}
	const messages: MailboxMessage[] = [];
	for (const name of entries) {
		try {
			const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as MailboxMessage;
			if (parsed && typeof parsed.text === "string" && typeof parsed.from === "string") messages.push(parsed);
		} catch {
			// 跳过损坏的消息。
		}
	}
	messages.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
	return messages;
}

function fileTimestampPrefix(name: string): number | undefined {
	const dash = name.indexOf("-");
	if (dash <= 0) return undefined;
	const ts = Number(name.slice(0, dash));
	return Number.isFinite(ts) ? ts : undefined;
}

/** 异步增量扫描邮箱，只读未检查过且满足时间戳前缀的文件，避免同步轮询阻塞事件循环。 */
async function scanMailboxAsync(
	dir: string,
	checked: Set<string>,
	minTs: number,
	predicate: (message: MailboxMessage) => boolean,
): Promise<MailboxMessage | undefined> {
	let entries: string[];
	try {
		entries = (await fs.promises.readdir(dir)).filter((name) => name.endsWith(".json")).sort();
	} catch {
		return undefined;
	}
	for (const name of entries) {
		if (checked.has(name)) continue;
		const prefixTs = fileTimestampPrefix(name);
		if (minTs > 0 && prefixTs !== undefined && prefixTs <= minTs) {
			checked.add(name);
			continue;
		}
		try {
			const raw = await fs.promises.readFile(path.join(dir, name), "utf8");
			const parsed = JSON.parse(raw) as MailboxMessage;
			checked.add(name);
			if (parsed && typeof parsed.text === "string" && typeof parsed.from === "string" && predicate(parsed)) {
				return parsed;
			}
		} catch {
			// 文件可能正在写入或损坏；下次唤醒再试。
		}
	}
	return undefined;
}

/** 基于 fs.watch + 慢速兜底定时器异步等待匹配消息。 */
async function waitForMailboxPredicate(
	jobId: string,
	timeoutMs: number,
	pollMs: number,
	minTs: number,
	predicate: (message: MailboxMessage) => boolean,
	signal?: AbortSignal,
): Promise<MailboxMessage | undefined> {
	const dir = mailboxDirectory(jobId);
	const deadline = Date.now() + timeoutMs;
	const checked = new Set<string>();

	const immediate = await scanMailboxAsync(dir, checked, minTs, predicate);
	if (immediate || signal?.aborted) return signal?.aborted ? undefined : immediate;

	let watcher: fs.FSWatcher | undefined;
	let wake: (() => void) | undefined;
	const trigger = () => {
		const fn = wake;
		wake = undefined;
		fn?.();
	};
	const tryWatch = () => {
		if (watcher) return;
		try {
			if (!fs.existsSync(dir)) return;
			watcher = fs.watch(dir, () => trigger());
			watcher.on("error", () => {
				try {
					watcher?.close();
				} catch {
					// ignore
				}
				watcher = undefined;
			});
		} catch {
			watcher = undefined;
		}
	};
	tryWatch();

	try {
		while (Date.now() < deadline) {
			if (signal?.aborted) return undefined;
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			tryWatch();
			const waitMs = watcher ? Math.min(Math.max(pollMs, 1000), remaining) : Math.min(pollMs, remaining);
			await new Promise<void>((resolve) => {
				let done = false;
				const finish = () => {
					if (done) return;
					done = true;
					clearTimeout(timer);
					signal?.removeEventListener("abort", finish);
					if (wake === finish) wake = undefined;
					resolve();
				};
				wake = finish;
				const timer = setTimeout(finish, waitMs);
				signal?.addEventListener("abort", finish, { once: true });
			});
			if (signal?.aborted) return undefined;
			const found = await scanMailboxAsync(dir, checked, minTs, predicate);
			if (found) return found;
		}
	} finally {
		try {
			watcher?.close();
		} catch {
			// ignore
		}
	}
	if (signal?.aborted) return undefined;
	return scanMailboxAsync(dir, checked, minTs, predicate);
}

/** 等待新的邮箱消息；用于父代理 wait_agent。 */
export async function waitForMailboxMessage(
	jobId: string,
	options: { timeoutMs?: number; from?: string; afterTs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<MailboxMessage | undefined> {
	const timeoutMs = Math.max(100, options.timeoutMs ?? 300_000);
	const pollMs = Math.max(50, options.pollMs ?? 200);
	const after = options.afterTs ?? 0;
	return waitForMailboxPredicate(
		jobId,
		timeoutMs,
		pollMs,
		after,
		(message) => message.ts > after && (!options.from || message.from === options.from),
		options.signal,
	);
}

/** 等待父代理对某条 supervisor 问题的回复。 */
export async function waitForSupervisorReply(
	jobId: string,
	questionId: string,
	options: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<MailboxMessage | undefined> {
	const timeoutMs = Math.max(100, options.timeoutMs ?? 600_000);
	const pollMs = Math.max(50, options.pollMs ?? 200);
	return waitForMailboxPredicate(
		jobId,
		timeoutMs,
		pollMs,
		0,
		(message) => message.kind === "reply" && message.replyTo === questionId,
		options.signal,
	);
}
