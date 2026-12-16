/** 链式步骤的命名输出与占位符渲染。 */

export interface ChainStepLike {
	id?: string;
	task: string;
}

const CHAIN_ID_PATTERN = /^[A-Za-z0-9_.-]+$/;
const STEP_REFERENCE_PATTERN = /\{steps\.([A-Za-z0-9_.-]+)\}/g;

/**
 * 校验链式步骤的 id 与 `{steps.id}` 引用（不允许前向引用或自引用）。
 * 返回错误消息；无错误时返回 undefined。
 */
export function validateChainSteps(steps: readonly ChainStepLike[]): string | undefined {
	const allIds = new Set<string>();
	for (const step of steps) {
		if (step.id === undefined) continue;
		const id = step.id.trim();
		if (!id) return "链式步骤的 id 不能为空。";
		if (!CHAIN_ID_PATTERN.test(id)) return `链式步骤 id 只能包含字母、数字、下划线、点和短横线：${id}`;
		if (allIds.has(id)) return `链式步骤 id 重复：${id}`;
		allIds.add(id);
	}
	const seenIds = new Set<string>();
	for (const step of steps) {
		for (const match of step.task.matchAll(STEP_REFERENCE_PATTERN)) {
			const ref = match[1];
			if (!allIds.has(ref)) {
				return `链式步骤引用了不存在的 id：{steps.${ref}}`;
			}
			if (!seenIds.has(ref)) {
				return `链式步骤不能引用自身或后续步骤的 id：{steps.${ref}}`;
			}
		}
		if (step.id !== undefined) seenIds.add(step.id.trim());
	}
	return undefined;
}

/** 渲染任务文本：单次扫描替换 `{previous}` 与 `{steps.id}`，避免 `$` 转义与二次展开。 */
export function renderChainTask(
	task: string,
	previous: string,
	steps: ReadonlyMap<string, string>,
): string {
	return task.replace(/\{previous\}|\{steps\.([A-Za-z0-9_.-]+)\}/g, (placeholder, id?: string) =>
		id === undefined ? previous : (steps.get(id) ?? placeholder),
	);
}
