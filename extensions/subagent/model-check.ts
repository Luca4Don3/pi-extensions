import { stripThinkingSuffix } from "./model-scope.js";

export interface ModelCandidate {
	provider: string;
	id: string;
}

export interface ModelCheck {
	ok: boolean;
	message?: string;
	suggestions?: string[];
}

function formatSuggestions(candidates: readonly string[], query: string): string[] {
	const base = query.split("/").filter(Boolean).pop() ?? query;
	const lower = base.toLowerCase();
	if (!lower) return [];
	const matches = candidates.filter((id) => id.toLowerCase().includes(lower));
	return matches.slice(0, 5);
}

/**
 * 校验模型是否存在于宿主 registry。
 * 接受完整 `provider/id` 或唯一裸 id；歧义与未知都会返回可行动的提示。
 */
export function checkModel(model: string, candidates: readonly ModelCandidate[]): ModelCheck {
	const query = stripThinkingSuffix(model.trim());
	if (!query) return { ok: false, message: "模型不能为空。" };
	if (candidates.length === 0) return { ok: true };

	const ids = candidates.map((candidate) => `${candidate.provider}/${candidate.id}`);
	if (query.includes("/")) {
		if (ids.some((id) => id.toLowerCase() === query.toLowerCase())) return { ok: true };
		const suggestions = formatSuggestions(ids, query);
		return {
			ok: false,
			message: `未知模型 ${query}${suggestions.length ? `；相近候选：${suggestions.join(", ")}` : ""}`,
			suggestions,
		};
	}

	const matches = candidates.filter((candidate) => candidate.id.toLowerCase() === query.toLowerCase());
	if (matches.length === 1) return { ok: true };
	if (matches.length > 1) {
		const qualified = matches.map((candidate) => `${candidate.provider}/${candidate.id}`);
		return {
			ok: false,
			message: `模型 ${query} 在多个 provider 下存在，请使用 provider/id：${qualified.join(", ")}`,
			suggestions: qualified,
		};
	}

	const suggestions = formatSuggestions(ids, query);
	return {
		ok: false,
		message: `未知模型 ${query}${suggestions.length ? `；相近候选：${suggestions.join(", ")}` : ""}`,
		suggestions,
	};
}
