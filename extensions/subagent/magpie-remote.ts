/**
 * Magpie 远端网关配置发现（只读）。
 *
 * 兼容三种常见配置：
 * - MAGPIE_BASE_URL / MAGPIE_GW_URL + MAGPIE_API_KEY
 * - ~/.pi/agent/magpie.json {baseUrl, apiKey}
 * - models.json 的 magpie provider baseUrl/apiKey
 *
 * 只在本地模型 registry 缺少 magpie/... 模型（例如远端路由组）时，
 * 才用 GET /v1/models 做一次短超时校验。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface MagpieRemoteConfig {
	baseUrl: string;
	apiKey?: string;
	source: "env" | "magpie.json" | "auth.json" | "models.json";
}

function normalizedBase(value: unknown): string | undefined {
	if (typeof value !== "string" || !value.trim()) return undefined;
	let base = value.trim().replace(/\/+$/, "");
	if (base.endsWith("/v1")) base = base.slice(0, -3);
	return base || undefined;
}

function literalKey(value: unknown): string | undefined {
	if (typeof value !== "string" || !value.trim()) return undefined;
	const key = value.trim();
	// models.json 支持 $VAR / !command；这里不执行命令，交给 Pi 自己的 provider 解析。
	return key.startsWith("$") || key.startsWith("!") ? undefined : key;
}

function readJson(file: string): Record<string, unknown> | undefined {
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

export function readMagpieRemoteConfig(
	env: NodeJS.ProcessEnv = process.env,
	agentDir = getAgentDir(),
): MagpieRemoteConfig | undefined {
	const envBase = normalizedBase(env.MAGPIE_BASE_URL) ?? normalizedBase(env.MAGPIE_GW_URL);
	if (envBase) {
		return {
			baseUrl: envBase,
			apiKey: literalKey(env.MAGPIE_API_KEY),
			source: "env",
		};
	}

	const magpieJson = readJson(path.join(agentDir, "magpie.json"));
	const fileBase = normalizedBase(magpieJson?.baseUrl);
	if (fileBase) {
		return {
			baseUrl: fileBase,
			apiKey: literalKey(magpieJson?.apiKey) ?? literalKey(env.MAGPIE_API_KEY),
			source: "magpie.json",
		};
	}

	const auth = readJson(path.join(agentDir, "auth.json"));
	const authEntry = auth?.magpie as Record<string, unknown> | undefined;
	const authEnv = authEntry?.env as Record<string, unknown> | undefined;
	const authBase = normalizedBase(authEnv?.MAGPIE_BASE_URL) ?? normalizedBase(authEnv?.MAGPIE_GW_URL);
	if (authBase) {
		return {
			baseUrl: authBase,
			apiKey: literalKey(authEntry?.key) ?? literalKey(authEntry?.apiKey) ?? literalKey(env.MAGPIE_API_KEY),
			source: "auth.json",
		};
	}

	const models = readJson(path.join(agentDir, "models.json"));
	const providers = models?.providers as Record<string, unknown> | undefined;
	const provider = providers?.magpie as Record<string, unknown> | undefined;
	const modelBase = normalizedBase(provider?.baseUrl);
	if (modelBase) {
		return {
			baseUrl: modelBase,
			apiKey: literalKey(provider?.apiKey) ?? literalKey(env.MAGPIE_API_KEY),
			source: "models.json",
		};
	}
	return undefined;
}

const modelCache = new Map<string, { expires: number; models: string[] }>();
const DEFAULT_CACHE_TTL_MS = 30_000;

/** 读取远端 Magpie 的模型 id；失败返回空数组，不阻断本地模型校验。 */
export async function fetchRemoteMagpieModels(
	config: MagpieRemoteConfig,
	options: { timeoutMs?: number; cacheTtlMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<string[]> {
	const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
	const cacheKey = `${config.baseUrl}\0${config.apiKey ?? ""}`;
	const cached = modelCache.get(cacheKey);
	if (cacheTtlMs > 0 && cached && cached.expires > Date.now()) return cached.models;
	const fetchImpl = options.fetchImpl ?? fetch;
	const timeout = Math.max(100, options.timeoutMs ?? 1500);
	try {
		const response = await fetchImpl(`${config.baseUrl}/v1/models`, {
			method: "GET",
			headers: {
				Accept: "application/json",
				...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
			},
			signal: AbortSignal.timeout(timeout),
		});
		if (!response.ok) return [];
		const payload = (await response.json()) as { data?: unknown };
		if (!Array.isArray(payload.data)) return [];
		const models = payload.data
			.map((item) => (item && typeof item === "object" ? (item as { id?: unknown }).id : undefined))
			.filter((id): id is string => typeof id === "string" && id.length > 0);
		if (cacheTtlMs > 0) modelCache.set(cacheKey, { expires: Date.now() + cacheTtlMs, models });
		return models;
	} catch {
		return [];
	}
}

/** 测试与显式刷新用。 */
export function clearMagpieRemoteModelCache(): void {
	modelCache.clear();
}
