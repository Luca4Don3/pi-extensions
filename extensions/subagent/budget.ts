/**
 * 单次调用的成本/用量预算。
 *
 * 配置来自宿主环境变量，模型无法修改。预算在子任务完成后累计，
 * 仅在启动下一个任务前检查；已经运行的任务不会被停止。
 */

export const MAX_COST_ENV = "PI_SUBAGENT_MAX_COST_USD";
export const MAX_TOKENS_ENV = "PI_SUBAGENT_MAX_TOKENS";

export interface BudgetLimits {
	maxCostUsd?: number;
	maxTokens?: number;
}

export interface BudgetUsage {
	costUsd: number;
	tokens: number;
}

export interface UsageLike {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

function readPositive(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const value = Number(raw.trim());
	return Number.isFinite(value) && value > 0 ? value : undefined;
}

function readPositiveInteger(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const value = Number(raw.trim());
	return Number.isInteger(value) && value > 0 ? value : undefined;
}

/** 解析预算；未设置或全部非法时返回 undefined（不限制）。 */
export function resolveBudget(env: NodeJS.ProcessEnv = process.env): BudgetLimits | undefined {
	const maxCostUsd = readPositive(env[MAX_COST_ENV]);
	const maxTokens = readPositiveInteger(env[MAX_TOKENS_ENV]);
	if (maxCostUsd === undefined && maxTokens === undefined) return undefined;
	return {
		...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
		...(maxTokens !== undefined ? { maxTokens } : {}),
	};
}

function finiteNonNegative(value: number): number {
	return Number.isFinite(value) && value > 0 ? value : 0;
}

export function usageTokens(usage: Pick<UsageLike, "input" | "output" | "cacheRead" | "cacheWrite">): number {
	return (
		finiteNonNegative(usage.input) +
		finiteNonNegative(usage.output) +
		finiteNonNegative(usage.cacheRead) +
		finiteNonNegative(usage.cacheWrite)
	);
}

/** 把一次子任务的用量累加进预算计数器；忽略 NaN/非有限数避免预算失效。 */
export function addUsage(target: BudgetUsage, usage: UsageLike): void {
	target.tokens += usageTokens(usage);
	target.costUsd += finiteNonNegative(usage.cost);
}

/** 返回超限原因；未超限或未配置预算时返回 undefined。 */
export function budgetExceeded(limits: BudgetLimits | undefined, usage: BudgetUsage): string | undefined {
	if (!limits) return undefined;
	if (limits.maxCostUsd !== undefined && usage.costUsd >= limits.maxCostUsd) {
		return `已用成本 $${usage.costUsd.toFixed(4)} 达到上限 $${limits.maxCostUsd}`;
	}
	if (limits.maxTokens !== undefined && usage.tokens >= limits.maxTokens) {
		return `已用 token ${usage.tokens} 达到上限 ${limits.maxTokens}`;
	}
	return undefined;
}
