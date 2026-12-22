import { appendHeldWriteLock, HELD_WRITE_LOCKS_ENV } from "./write-lock.js";

/** 嵌套深度与白名单环境变量。 */
export const DEPTH_ENV = "PI_SUBAGENT_DEPTH";
export const HANDBACK_ENV = "PI_SUBAGENT_HANDBACK";
export const MAX_DEPTH_ENV = "PI_SUBAGENT_MAX_DEPTH";
export const ALLOWED_AGENTS_ENV = "PI_SUBAGENT_ALLOWED_AGENTS";
export const NO_ALLOWED_AGENTS_SENTINEL = "__none__";
export const SKIP_ACCEPTANCE_ENV = "PI_SUBAGENT_ALLOW_SKIP_ACCEPTANCE";
export const JOB_ID_ENV = "PI_SUBAGENT_JOB_ID";
const DEFAULT_MAX_DEPTH = 2;

export function isProtectedSubagentEnvKey(key: string): boolean {
	return key.trim().toUpperCase().startsWith("PI_SUBAGENT_");
}

function readNonNegativeInt(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const value = Number(raw.trim());
	return Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** 当前子代理深度；主会话为 0。 */
export function readSubagentDepth(env: NodeJS.ProcessEnv = process.env): number {
	return readNonNegativeInt(env[DEPTH_ENV]) ?? 0;
}

/** 允许的最大嵌套深度；0 表示不限制。 */
export function resolveMaxDepth(env: NodeJS.ProcessEnv = process.env): number {
	return readNonNegativeInt(env[MAX_DEPTH_ENV]) ?? DEFAULT_MAX_DEPTH;
}

/** 当前子代理允许派发的 agent 列表；未设置表示不限制，空数组表示禁止派发任何子代理。 */
export function readAllowedAgents(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
	const raw = env[ALLOWED_AGENTS_ENV]?.trim();
	if (!raw) return undefined;
	if (raw.toLowerCase() === NO_ALLOWED_AGENTS_SENTINEL) return [];
	const allowed = raw
		.split(",")
		.map((name) => name.trim())
		.filter(Boolean);
	return allowed.length > 0 ? allowed : undefined;
}

/** 构造子进程环境：深度 +1，并把本 agent 的白名单传给下一层。 */
export function buildChildEnvironment(
	agent: { allowedSubagents?: string[]; unsetEnv?: string[]; handback?: boolean },
	depth: number,
	base: NodeJS.ProcessEnv = process.env,
	jobId?: string,
	heldWriteLockKey?: string,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base };
	// 先按 agent 声明移除变量；宿主策略变量（PI_SUBAGENT_*）禁止被 unsetEnv 移除，
	// 防止子进程绕过模型范围、预算、嵌套深度或信任边界限制。
	for (const key of agent.unsetEnv ?? []) {
		if (isProtectedSubagentEnvKey(key)) continue;
		delete env[key];
	}
	// 前台子进程不是后台 job，不能继承父进程的 job 身份；否则会错误注册
	// subagent-message/inbox/contact_supervisor，并把消息写进父 job 的邮箱。
	delete env[JOB_ID_ENV];
	delete env.PI_SUBAGENT_SUPERVISOR_DISABLED;
	// handback 由当前层 agent 决定，不能被父层或 unsetEnv 继承/移除。
	delete env[HANDBACK_ENV];
	if (agent.handback) env[HANDBACK_ENV] = "1";
	env[DEPTH_ENV] = String(depth + 1);
	// 空数组表示禁止下一层派发任何子代理；undefined 表示不设白名单限制，避免继承上一层无关名单。
	env[ALLOWED_AGENTS_ENV] =
		agent.allowedSubagents === undefined
			? ""
			: agent.allowedSubagents.length === 0
				? NO_ALLOWED_AGENTS_SENTINEL
				: agent.allowedSubagents.join(",");
	if (jobId?.trim()) env[JOB_ID_ENV] = jobId.trim();
	if (heldWriteLockKey) {
		env[HELD_WRITE_LOCKS_ENV] = appendHeldWriteLock(base, heldWriteLockKey);
	}
	return env;
}

export const TRUST_PROJECT_AGENTS_ENV = "PI_SUBAGENT_TRUST_PROJECT_AGENTS";

/** 读取宿主授权；未设置视为未授权；非法值显式报错且不回显原值。 */
export function readTrustProjectAgents(env: Record<string, string | undefined> = process.env): boolean {
	const raw = env[TRUST_PROJECT_AGENTS_ENV];
	if (raw === undefined) return false;
	const value = raw.trim();
	if (value !== "true" && value !== "false") {
		throw new Error(`${TRUST_PROJECT_AGENTS_ENV} 必须为 true 或 false`);
	}
	return value === "true";
}
