/**
 * 子代理公共后置收尾流水线：统一普通子进程与 live RPC 会话的
 * handback 校验、空输出判定、JSON/Schema 契约、verify 验收、artifact 落盘与审计写入。
 */

import { runAcceptance, type AcceptanceExec } from "./acceptance.js";
import { appendAudit, shouldPersistOutput, writeArtifact } from "./artifact.js";
import { parseStructuredOutput, resultOutput } from "./format.js";
import { extractHandback } from "./handback.js";
import { getFinalOutput, hasTextOutput } from "./message-output.js";
import { loadOutputSchema, validateAgainstSchema } from "./output-schema.js";
import type { SingleResult } from "./types.js";

/** 校验 handback 完成契约（仅在 exitCode === 0 且尚无其他失败时生效）。 */
export function applyHandbackContract(requireHandback: boolean | undefined, result: SingleResult): void {
	if (!requireHandback || result.exitCode !== 0 || result.failureKind !== undefined) return;
	const extracted = extractHandback(result.messages);
	if (extracted === undefined) {
		result.stopReason = "handback";
		result.failureKind = "handback";
		result.errorMessage = "子代理未调用 handback；完成契约要求提交结构化结果。";
	} else if (!extracted.ok) {
		result.stopReason = "handback";
		result.failureKind = "handback";
		result.errorMessage = `handback 参数非法：${extracted.error}`;
	} else {
		result.handback = extracted.value;
	}
}

/** 成功退出但既无 handback 也无文本输出时标记为 empty 失败。 */
export function applyEmptyOutputCheck(result: SingleResult): void {
	if (
		result.exitCode === 0 &&
		result.failureKind === undefined &&
		!result.handback &&
		!hasTextOutput(result.messages)
	) {
		result.stopReason = "empty";
		result.failureKind = "empty";
		result.errorMessage = result.errorMessage || "子代理未返回任何文本输出";
	}
}

/** 校验 output: json 与可选 outputSchema。 */
export async function applyOutputSchemaContract(
	options: { output?: "json"; outputSchema?: string; cwd: string },
	result: SingleResult,
): Promise<void> {
	if (options.output !== "json" || result.exitCode !== 0 || result.failureKind !== undefined) return;
	let parsed: unknown;
	try {
		parsed = parseStructuredOutput(result.handback?.summary || getFinalOutput(result.messages));
	} catch (error) {
		result.failureKind = "schema";
		result.stopReason = "schema";
		result.errorMessage = `输出不是合法 JSON：${(error as Error).message}`;
		return;
	}
	if (options.outputSchema) {
		try {
			const schema = await loadOutputSchema(options.outputSchema, options.cwd);
			const errors = validateAgainstSchema(parsed, schema);
			if (errors.length > 0) throw new Error(errors.slice(0, 5).join("; "));
		} catch (error) {
			result.failureKind = "schema";
			result.stopReason = "schema";
			result.errorMessage = `输出不符合 outputSchema：${(error as Error).message}`;
			return;
		}
	}
	result.structuredOutput = parsed;
}

/** 执行 agent 声明的 verify 验收命令。 */
export async function applyAcceptanceContract(
	options: {
		verify?: string;
		verifyTimeoutMs: number;
		cwd: string;
		exec?: AcceptanceExec;
		skipAcceptance?: boolean;
		signal?: AbortSignal;
		unsetEnv?: readonly string[];
	},
	result: SingleResult,
): Promise<void> {
	const command = options.verify?.trim();
	const hasDeliverable = Boolean(result.handback) || hasTextOutput(result.messages);
	if (
		!command ||
		!options.exec ||
		options.skipAcceptance ||
		result.exitCode !== 0 ||
		result.failureKind !== undefined ||
		!hasDeliverable ||
		options.signal?.aborted
	) {
		return;
	}
	const acceptance = await runAcceptance({
		command,
		cwd: options.cwd,
		timeoutMs: options.verifyTimeoutMs,
		signal: options.signal,
		exec: options.exec,
		unsetEnv: options.unsetEnv,
	});
	result.acceptance = acceptance;
	if (!acceptance.passed) {
		result.failureKind = "acceptance";
		result.stopReason = "acceptance";
		result.errorMessage = `验收命令失败（${command}，exit ${acceptance.exitCode}${acceptance.timedOut ? "，超时" : ""}）：${acceptance.output || "(无输出)"}`;
	}
}

/** 输出达到阈值时落盘；失败不影响任务结果。 */
export async function persistResultArtifact(
	options: { sessionId?: string; agentName: string; task: string },
	result: SingleResult,
): Promise<void> {
	if (!options.sessionId) return;
	const fullOutput = resultOutput(result);
	if (!fullOutput.trim() || !shouldPersistOutput(fullOutput)) return;
	try {
		const artifact = await writeArtifact({
			sessionId: options.sessionId,
			agent: options.agentName,
			task: options.task,
			output: fullOutput,
			model: result.model,
			usage: result.usage,
			status: result.failureKind ? `failed (${result.failureKind})` : "ok",
		});
		result.artifactPath = artifact.path;
		result.artifactTruncated = artifact.truncated;
	} catch {
		// 落盘是附加能力，不能因为它失败而让任务失败。
	}
}

/** 写入单次任务审计记录；失败不影响任务结果。 */
export async function recordRunAudit(
	options: {
		sessionId?: string;
		agentName: string;
		task: string;
		durationMs: number;
		maxTurns?: number;
		worktreeBranch?: string;
	},
	result: SingleResult,
): Promise<void> {
	if (!options.sessionId) return;
	try {
		await appendAudit(options.sessionId, {
			agent: options.agentName,
			task: options.task.slice(0, 200),
			exitCode: result.exitCode,
			failureKind: result.failureKind,
			stopReason: result.stopReason,
			tokens:
				result.usage.input +
				result.usage.output +
				result.usage.cacheRead +
				result.usage.cacheWrite,
			costUsd: result.usage.cost,
			durationMs: options.durationMs,
			artifactPath: result.artifactPath,
			maxTurns: options.maxTurns,
			worktreeBranch: options.worktreeBranch ?? result.worktree?.branch,
			acceptance: result.acceptance
				? result.acceptance.passed
					? "passed"
					: "failed"
				: undefined,
			structured: result.structuredOutput !== undefined,
		});
	} catch {
		// 审计失败不影响任务。
	}
}
