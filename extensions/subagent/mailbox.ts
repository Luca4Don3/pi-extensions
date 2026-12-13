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
	return value.replace(/[^\w.-]+/g, "_").slice(0, 120) || "unknown";
}

export function mailboxRoot(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.PI_SUBAGENT_JOB_DIR?.trim();
	return path.join(configured || path.join(os.tmpdir(), "pi-subagent-jobs"), "mailboxes");
}

export function mailboxDirectory(jobId: string, env: NodeJS.ProcessEnv = process.env): string {
	return path.join(mailboxRoot(env), safeId(jobId));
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
	fs.writeFileSync(path.join(dir, `${message.ts}-${message.id}.json`), JSON.stringify(message), {
		encoding: "utf8",
		mode: 0o600,
	});
	try {
		const names = fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
		for (const name of names.slice(0, Math.max(0, names.length - MAX_MAILBOX_FILES))) {
			fs.unlinkSync(path.join(dir, name));
		}
	} catch {
		// 并发清理不影响消息写入。
	}
	return message;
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

/** 等待新的邮箱消息；用于父代理 wait_agent。 */
export async function waitForMailboxMessage(
	jobId: string,
	options: { timeoutMs?: number; from?: string; afterTs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<MailboxMessage | undefined> {
	const timeoutMs = Math.max(100, options.timeoutMs ?? 300_000);
	const pollMs = Math.max(50, options.pollMs ?? 200);
	const deadline = Date.now() + timeoutMs;
	const after = options.afterTs ?? 0;
	while (Date.now() < deadline) {
		if (options.signal?.aborted) return undefined;
		const found = readMailboxMessages(jobId)
			.filter((message) => message.ts > after)
			.find((message) => !options.from || message.from === options.from);
		if (found) return found;
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
	return undefined;
}

/** 等待父代理对某条 supervisor 问题的回复。 */
export async function waitForSupervisorReply(
	jobId: string,
	questionId: string,
	options: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<MailboxMessage | undefined> {
	const timeoutMs = Math.max(100, options.timeoutMs ?? 600_000);
	const pollMs = Math.max(50, options.pollMs ?? 200);
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (options.signal?.aborted) return undefined;
		const reply = readMailboxMessages(jobId).find(
			(message) => message.kind === "reply" && message.replyTo === questionId,
		);
		if (reply) return reply;
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
	return undefined;
}
