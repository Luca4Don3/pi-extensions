/**
 * Magpie 的 Pi 子代理模型分配（只读）。
 *
 * Magpie 把子代理设置写在 Pi 的 settings.json：
 *   subagents.defaultModel / defaultThinking / agentOverrides
 * 这些值只作为默认值；调用参数和 agent 显式 model 优先。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { THINKING_LEVELS } from "./model-config.js";

export const MAGPIE_SETTINGS_ENV = "PI_SUBAGENT_MAGPIE_SETTINGS";
export const MAGPIE_ROUTING_ENV = "PI_SUBAGENT_MAGPIE_ROUTING";

/** 默认关闭：只有宿主显式开启时才把 Magpie 分配作为回退默认。 */
export function magpieRoutingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[MAGPIE_ROUTING_ENV]?.trim().toLowerCase();
	return value === "true" || value === "1";
}

export interface MagpieAgentOverride {
	model?: string;
	thinking?: ThinkingLevel;
}

export interface MagpieSubagentSettings {
	defaultModel?: string;
	defaultProvider?: string;
	defaultThinking?: ThinkingLevel;
	agentOverrides: Record<string, MagpieAgentOverride>;
	agentOverridesByProvider: Record<string, Record<string, MagpieAgentOverride>>;
}

function thinkingLevel(value: unknown): ThinkingLevel | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	return THINKING_LEVELS.includes(normalized as ThinkingLevel)
		? (normalized as ThinkingLevel)
		: undefined;
}

function hasThinkingSuffix(value: string): boolean {
	const lower = value.toLowerCase();
	return THINKING_LEVELS.some((level) => lower.endsWith(`:${level}`));
}

function model(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function magpieSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
	return env[MAGPIE_SETTINGS_ENV]?.trim() || path.join(getAgentDir(), "settings.json");
}

export function readMagpieSubagentSettings(
	filePath = magpieSettingsPath(),
): MagpieSubagentSettings | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
	} catch {
		return undefined;
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const subagents = (raw as Record<string, unknown>).subagents;
	if (!subagents || typeof subagents !== "object" || Array.isArray(subagents)) return undefined;
	const source = subagents as Record<string, unknown>;
	const agentOverrides: Record<string, MagpieAgentOverride> = {};
	const overrides = source.agentOverrides ?? source.agent_overrides;
	if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
		for (const [name, value] of Object.entries(overrides as Record<string, unknown>)) {
			if (!value || typeof value !== "object" || Array.isArray(value)) continue;
			const item = value as Record<string, unknown>;
			const entry: MagpieAgentOverride = {};
			const entryModel = model(item.model);
			const entryThinking = thinkingLevel(item.thinking);
			if (entryModel) entry.model = entryModel;
			if (entryThinking) entry.thinking = entryThinking;
			if (entry.model || entry.thinking) agentOverrides[name] = entry;
		}
	}
	const agentOverridesByProvider: Record<string, Record<string, MagpieAgentOverride>> = {};
	const rawByProvider = source.agentOverridesByProvider ?? source.agent_overrides_by_provider;
	if (rawByProvider && typeof rawByProvider === "object" && !Array.isArray(rawByProvider)) {
		for (const [provider, value] of Object.entries(rawByProvider as Record<string, unknown>)) {
			if (!value || typeof value !== "object" || Array.isArray(value)) continue;
			const perAgent: Record<string, MagpieAgentOverride> = {};
			for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
				if (!item || typeof item !== "object" || Array.isArray(item)) continue;
				const fields = item as Record<string, unknown>;
				const entry: MagpieAgentOverride = {};
				const entryModel = model(fields.model);
				const entryThinking = thinkingLevel(fields.thinking);
				if (entryModel) entry.model = entryModel;
				if (entryThinking) entry.thinking = entryThinking;
				if (entry.model || entry.thinking) perAgent[name] = entry;
			}
			if (Object.keys(perAgent).length > 0) agentOverridesByProvider[provider] = perAgent;
		}
	}
	const defaultModel = model(source.defaultModel ?? source.default_model);
	const defaultProvider = model(source.defaultProvider ?? source.default_provider);
	const defaultThinking = thinkingLevel(source.defaultThinking ?? source.default_thinking);
	if (
		!defaultModel &&
		!defaultProvider &&
		!defaultThinking &&
		Object.keys(agentOverrides).length === 0 &&
		Object.keys(agentOverridesByProvider).length === 0
	) {
		return undefined;
	}
	return {
		defaultModel,
		defaultProvider,
		defaultThinking,
		agentOverrides,
		agentOverridesByProvider,
	};
}

/** 只返回 Magpie 提供的默认值；call/agent 显式值由调用方优先处理。 */
export function resolveMagpieDefaults(
	agentName: string,
	agentModel: string | undefined,
	callModel: string | undefined,
	settings: MagpieSubagentSettings | undefined,
	parentProvider?: string,
): { model?: string; thinking?: ThinkingLevel } {
	if (callModel !== undefined) return {};
	const providerOverride = parentProvider
		? settings?.agentOverridesByProvider?.[parentProvider]?.[agentName]
		: undefined;
	const override = { ...settings?.agentOverrides[agentName], ...providerOverride };
	const explicitAgent = agentModel?.trim();
	if (explicitAgent?.toLowerCase() === "inherit") return {};
	let selected = explicitAgent || override.model || settings?.defaultModel;
	if (!explicitAgent && selected && !selected.includes("/") && settings?.defaultProvider) {
		selected = `${settings.defaultProvider}/${selected}`;
	}
	return {
		model: selected,
		thinking:
			explicitAgent && hasThinkingSuffix(explicitAgent)
				? undefined
				: (override.thinking ?? settings?.defaultThinking),
	};
}
