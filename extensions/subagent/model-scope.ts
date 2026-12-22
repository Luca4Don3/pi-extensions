/**
 * 模型作用域：限制子代理可以使用的模型，防止 model 覆盖绕过成本或合规约束。
 *
 * 配置来自环境变量，模型无法修改；校验发生在启动子进程之前。
 */

export const MODEL_SCOPE_ENV = "PI_SUBAGENT_ALLOWED_MODELS";

/**
 * 解析允许列表；未设置或全为空白时返回 undefined（不限制）。
 * 字面量 `inherit` 展开为父会话当前模型。
 */
export function resolveModelScope(
	env: NodeJS.ProcessEnv = process.env,
	parentModel?: string,
): string[] | undefined {
	const raw = env[MODEL_SCOPE_ENV]?.trim();
	if (!raw) return undefined;
	const patterns: string[] = [];
	let hasEntries = false;
	for (const entry of raw.split(",")) {
		const pattern = entry.trim();
		if (!pattern) continue;
		hasEntries = true;
		if (pattern.toLowerCase() === "inherit") {
			if (parentModel) patterns.push(parentModel);
			continue;
		}
		patterns.push(pattern);
	}
	// 全逗号/空白视为未配置（不限制）；若显式声明了 inherit 但无父模型则 fail-closed 返回空列表。
	return hasEntries ? patterns : undefined;
}

/** 去掉 `:thinking` 后缀，只比较 `provider/id`。 */
export function stripThinkingSuffix(model: string): string {
	const match = model.match(/^(.*):(off|minimal|low|medium|high|xhigh|max)$/i);
	return match ? match[1] : model;
}

/** 单个 glob 模式匹配；只把 `*` 当作通配符，大小写不敏感。 */
export function matchesModelPattern(model: string, pattern: string): boolean {
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
	return new RegExp(`^${escaped}$`, "i").test(model);
}

/** 模型是否在允许范围内；scope 为 undefined 时始终允许。 */
export function isModelAllowed(model: string, scope: string[] | undefined): boolean {
	if (!scope) return true;
	const normalized = stripThinkingSuffix(model);
	return scope.some((pattern) => matchesModelPattern(normalized, stripThinkingSuffix(pattern)));
}

/** 返回第一个不在允许范围内的模型；全部允许时返回 undefined。 */
export function findDeniedModel(models: readonly string[], scope: string[] | undefined): string | undefined {
	if (!scope) return undefined;
	for (const model of models) {
		if (!isModelAllowed(model, scope)) return stripThinkingSuffix(model);
	}
	return undefined;
}
