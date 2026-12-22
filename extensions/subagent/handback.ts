/**
 * 显式 handback 完成契约。
 *
 * agent 配置 `handback: true` 时，子代理进程会注册 `handback` 工具，并要求
 * 在结束前调用一次；父进程从消息流里取最后一次调用，校验后作为完成信号。
 * 缺失或参数非法都判失败（fail closed），而不是把半成品当成功。
 */
import type { Message } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import type { HandbackResult, HandbackStatus } from "./types.js";

export const HANDBACK_TOOL = "handback";

export const HandbackParams = Type.Object({
	summary: Type.String({
		minLength: 1,
		description: "最终交付摘要；父代理会把这段文本作为子代理的结果。",
	}),
	status: Type.Optional(
		StringEnum(["done", "partial", "blocked"] as const, {
			description: "完成状态：done 已完成；partial 部分完成；blocked 被阻塞。省略时按 done 处理。",
		}),
	),
	artifacts: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			description: "父代理可能需要的文件路径或标识；只放真正有用的，不要复述整个结果。",
		}),
	),
	next: Type.Optional(Type.String({ description: "最有价值的一个下一步；没有就省略。" })),
});

export type HandbackParamsType = Static<typeof HandbackParams>;

export const HANDBACK_DESCRIPTION = [
	"Submit the final structured result for this subagent run.",
	"Call exactly once before finishing; ending without it is treated as a failed run.",
	"Put the deliverable in summary, and only real paths or identifiers in artifacts.",
].join(" ");

const STATUSES: readonly HandbackStatus[] = ["done", "partial", "blocked"];

export type HandbackExtraction =
	| { ok: true; value: HandbackResult }
	| { ok: false; error: string };

function validate(raw: unknown): HandbackExtraction {
	let value: unknown = raw;
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch {
			return { ok: false, error: "handback 参数不是合法 JSON" };
		}
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return { ok: false, error: "handback 参数不是对象" };
	}
	const record = value as Record<string, unknown>;
	const summary = typeof record.summary === "string" ? record.summary.trim() : "";
	if (!summary) return { ok: false, error: "handback.summary 不能为空" };

	const statusRaw = record.status;
	const status = statusRaw === undefined ? "done" : typeof statusRaw === "string" ? statusRaw.trim().toLowerCase() : "";
	if (!STATUSES.includes(status as HandbackStatus)) {
		return { ok: false, error: `handback.status 非法：${String(statusRaw)}` };
	}

	let artifacts: string[] | undefined;
	if (record.artifacts !== undefined) {
		if (
			!Array.isArray(record.artifacts) ||
			record.artifacts.some((artifact) => typeof artifact !== "string" || !artifact.trim())
		) {
			return { ok: false, error: "handback.artifacts 必须是非空字符串数组" };
		}
		artifacts = [...new Set(record.artifacts.map((artifact) => (artifact as string).trim()))];
	}

	let next: string | undefined;
	if (record.next !== undefined) {
		if (typeof record.next !== "string") return { ok: false, error: "handback.next 必须是字符串" };
		next = record.next.trim() || undefined;
	}

	return {
		ok: true,
		value: {
			summary,
			status: status as HandbackStatus,
			...(artifacts?.length ? { artifacts } : {}),
			...(next ? { next } : {}),
		},
	};
}

/** 取消息流中最后一次 assistant 发起的有效 handback 调用；未调用返回 undefined。 */
export function extractHandback(messages: readonly Message[]): HandbackExtraction | undefined {
	let found = false;
	let last: unknown;
	for (const message of messages) {
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		const stopReason = "stopReason" in message ? message.stopReason : undefined;
		if (stopReason === "error" || stopReason === "aborted" || stopReason === "length") continue;
		for (const block of message.content) {
			if (!block || typeof block !== "object") continue;
			const item = block as { type?: unknown; name?: unknown; arguments?: unknown };
			if (item.type !== "toolCall" || item.name !== HANDBACK_TOOL) continue;
			found = true;
			last = item.arguments;
		}
	}
	return found ? validate(last) : undefined;
}

/** 注入子代理系统提示的完成契约说明。 */
export function buildHandbackPolicy(): string {
	return [
		"## Handback",
		"",
		"Before finishing this task, call the `handback` tool exactly once with:",
		"- `summary`: the final deliverable the parent agent should read (concise but complete).",
		"- `status`: `done`, `partial`, or `blocked`.",
		"- `artifacts` (optional): paths or identifiers the parent may need.",
		"- `next` (optional): the single most useful next step.",
		"Do not finish without calling `handback`; ending without it is treated as a failed run.",
	].join("\n");
}
