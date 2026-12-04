/** 链式步骤的命名输出与占位符渲染。 */

export interface ChainStepLike {
	id?: string;
	task: string;
}

const CHAIN_ID_PATTERN = /^[A-Za-z0-9_.-]+$/;
const STEP_REFERENCE_PATTERN = /\{steps\.([A-Za-z0-9_.-]+)\}/g;

/**
 * 校验链式步骤的 id 与 `{steps.id}` 引用。
 * 返回错误消息；无错误时返回 undefined。
 */
export function validateChainSteps(steps: readonly ChainStepLike[]): string | undefined {
	const ids = new Set<string>();
	for (const step of steps) {
		if (step.id === undefined) continue;
		const id = step.id.trim();
		if (!id) return "链式步骤的 id 不能为空。";
		if (!CHAIN_ID_PATTERN.test(id)) return `链式步骤 id 只能包含字母、数字、下划线、点和短横线：${id}`;
		if (ids.has(id)) return `链式步骤 id 重复：${id}`;
		ids.add(id);
	}
	for (const step of steps) {
		for (const match of step.task.matchAll(STEP_REFERENCE_PATTERN)) {
			if (!ids.has(match[1])) {
				return `链式步骤引用了不存在的 id：{steps.${match[1]}}`;
			}
		}
	}
	return undefined;
}

/** 渲染任务文本：先替换 `{previous}`，再替换任意 `{steps.id}`。 */
export function renderChainTask(
	task: string,
	previous: string,
	steps: ReadonlyMap<string, string>,
): string {
	return task
		.replace(/\{previous\}/g, previous)
		.replace(STEP_REFERENCE_PATTERN, (placeholder, id: string) => steps.get(id) ?? placeholder);
}
