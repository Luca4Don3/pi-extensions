import type { AgentConfig } from "./agents.js";

/** 默认验收超时：与子代理单步超时分离，避免测试命令拖死调用。 */
export const DEFAULT_ACCEPTANCE_TIMEOUT_MS = 5 * 60 * 1000;
export const MIN_ACCEPTANCE_TIMEOUT_MS = 1000;
export const MAX_ACCEPTANCE_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_ACCEPTANCE_OUTPUT_CHARS = 4000;

export interface AcceptanceResult {
	command: string;
	passed: boolean;
	exitCode: number;
	timedOut: boolean;
	output: string;
}

export interface AcceptanceExecResult {
	code: number;
	stdout: string;
	stderr: string;
	killed: boolean;
}

export type AcceptanceExec = (
	command: string,
	args: string[],
	options: { cwd: string; timeout: number; signal?: AbortSignal; maxBuffer: number },
) => Promise<AcceptanceExecResult>;

const SAFE_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 按平台把命令字符串包成 shell 调用；命令来自 agent 定义，不是模型输入。 */
export function shellInvocation(
	command: string,
	platform: NodeJS.Platform = process.platform,
	unsetEnv?: readonly string[],
): { command: string; args: string[] } {
	const keys = (unsetEnv ?? []).map((key) => key.trim()).filter((key) => SAFE_ENV_NAME.test(key));
	if (platform === "win32") {
		const wrapped =
			keys.length > 0
				? `${keys.map((key) => `set "${key}="`).join(" & ")} & ${command}`
				: command;
		return { command: "cmd.exe", args: ["/d", "/s", "/c", wrapped] };
	}
	const wrapped =
		keys.length > 0
			? `unset ${keys.join(" ")} 2>/dev/null; ${command}`
			: command;
	return { command: "sh", args: ["-c", wrapped] };
}

function tail(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	let start = text.length - maxChars;
	const code = text.charCodeAt(start);
	if (code >= 0xdc00 && code <= 0xdfff && start + 1 < text.length) start++;
	return `…\n${text.slice(start)}`;
}

/** 执行 agent 声明的验收命令；输出只保留尾部，避免把测试日志塞进上下文。 */
export async function runAcceptance(input: {
	command: string;
	cwd: string;
	timeoutMs: number;
	signal?: AbortSignal;
	exec: AcceptanceExec;
	unsetEnv?: readonly string[];
}): Promise<AcceptanceResult> {
	const invocation = shellInvocation(input.command, process.platform, input.unsetEnv);
	let result: AcceptanceExecResult;
	try {
		result = await input.exec(invocation.command, invocation.args, {
			cwd: input.cwd,
			timeout: input.timeoutMs,
			signal: input.signal,
			maxBuffer: 4 * 1024 * 1024,
		});
	} catch (error) {
		if (input.signal?.aborted) throw error;
		return {
			command: input.command,
			passed: false,
			exitCode: 1,
			timedOut: false,
			output: tail(error instanceof Error ? error.message : String(error), MAX_ACCEPTANCE_OUTPUT_CHARS),
		};
	}
	const output = tail(
		[result.stdout, result.stderr].filter(Boolean).join("\n").trim(),
		MAX_ACCEPTANCE_OUTPUT_CHARS,
	);
	const timedOut = result.killed && !input.signal?.aborted;
	return {
		command: input.command,
		passed: result.code === 0 && !result.killed && !input.signal?.aborted,
		exitCode: result.code,
		timedOut,
		output,
	};
}

/** 验收只对声明了 verify 的 agent 生效；未声明时返回 undefined。 */
export function resolveAcceptanceTimeout(agent: AgentConfig, fallback = DEFAULT_ACCEPTANCE_TIMEOUT_MS): number {
	const configured = agent.verifyTimeoutMs;
	if (configured === undefined) return fallback;
	return Math.max(MIN_ACCEPTANCE_TIMEOUT_MS, Math.min(MAX_ACCEPTANCE_TIMEOUT_MS, configured));
}
