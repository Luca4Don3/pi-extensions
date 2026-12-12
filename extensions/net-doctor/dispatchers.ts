import type { DispatcherLike, UndiciLike } from "./transport.ts";

/** 默认代理端口，指向本机常见的 HTTP 代理端口；可用 PI_NET_DOCTOR_PROXY 覆盖。 */
export const DEFAULT_PROXY_URL = "http://127.0.0.1:7897";

/**
 * 解析应使用的代理地址。
 *
 * 优先级：`PI_NET_DOCTOR_PROXY` > `HTTPS_PROXY` > 默认值。
 * 显式环境变量优先，是因为诊断时经常需要临时指向另一个节点做对照。
 */
export function resolveProxyUrl(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.PI_NET_DOCTOR_PROXY?.trim();
	if (explicit) return explicit;
	const inherited = env.HTTPS_PROXY?.trim() || env.https_proxy?.trim();
	if (inherited) return inherited;
	return DEFAULT_PROXY_URL;
}

/** 连接参数：所有 agent 共用，避免各处超时口径不一致。 */
const CONNECT_TIMEOUT_MS = 8_000;

/**
 * 直连并强制 IPv4。
 *
 * `family: 4` 是关键：本机实测 IPv6 路径有约 40% 的 SYN 超时，
 * 而 `autoSelectFamily` 默认要先等 2s 才回退，于是每次新连接都可能白等 2s。
 * 强制 IPv4 后 p50 从 2815ms 降到 718ms，且落点稳定。
 * `autoSelectFamily: false` 与 `family: 4` 同时给，是为了不留下任何"再试一次 v6"的余地。
 */
export function createDirectV4Agent(undici: UndiciLike): DispatcherLike {
	return new undici.Agent({
		connect: {
			family: 4,
			autoSelectFamily: false,
			timeout: CONNECT_TIMEOUT_MS,
		},
	});
}

/** 直连，地址族交给系统（用于对照：这就是 Pi 的默认行为）。 */
export function createDirectAgent(undici: UndiciLike): DispatcherLike {
	return new undici.Agent({
		connect: {
			timeout: CONNECT_TIMEOUT_MS,
			autoSelectFamilyAttemptTimeout: 2_000,
		},
	});
}

/** 走代理。 */
export function createProxyAgent(
	undici: UndiciLike,
	proxyUrl: string,
): DispatcherLike {
	return new undici.ProxyAgent(proxyUrl);
}
