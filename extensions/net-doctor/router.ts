/**
 * 按 host 注入 dispatcher。
 *
 * 这是整个扩展唯一会改变实际请求的地方，因此边界收得很紧：
 *   - 只对注册表里 mode !== "passthrough" 的 host 生效，其余原样透传；
 *   - 只注入 `dispatcher`，不改 URL、headers、body、signal 与 method；
 *   - **不重试、不重放**：非幂等请求一旦发出就不能再来一次，
 *     所以这里只做"换一条连接出口"，不承担失败恢复。
 *
 * Pi CLI 提供支持 dispatcher 的 undici fetch。SDK 宿主可以提供自己的 fetch。
 */

import { createHostRoutedFetch, registerFetchPolicy, type DispatcherLike, type FetchLike } from "./transport.ts";
import { isActiveRoute, matchRoute, ROUTES, type HostRoute, type RouteMode } from "./hosts.ts";

/** 每种模式对应的 dispatcher；缺失表示该模式不可用。 */
export interface RouteDispatchers {
	readonly "direct-v4"?: DispatcherLike;
	readonly direct?: DispatcherLike;
	readonly proxy?: DispatcherLike;
}

/** 从多种 fetch 入参里取出 hostname；取不到返回 undefined。 */
export function hostnameOf(input: unknown): string | undefined {
	try {
		if (typeof input === "string") return new URL(input).hostname;
		if (input instanceof URL) return input.hostname;
		if (input && typeof input === "object" && "url" in input) {
			return new URL(String((input as { url: unknown }).url)).hostname;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

/**
 * 选择该 host 应使用的 dispatcher。
 *
 * 返回 undefined 表示"不干预"。passthrough、未注册、以及对应模式的
 * agent 未构造出来，都归为不干预——保持 Pi 原有行为，而不是退化成直连。
 */
export function pickDispatcher(
	hostname: string | undefined,
	dispatchers: RouteDispatchers,
	routes: readonly HostRoute[] = ROUTES,
): DispatcherLike | undefined {
	if (hostname === undefined) return undefined;
	const route = matchRoute(hostname, routes);
	if (!route || !isActiveRoute(route)) return undefined;
	return dispatchers[route.mode as Exclude<RouteMode, "passthrough">];
}

/** 包装 fetch，命中时注入 dispatcher，其余请求原样透传。 */
export function createRoutedFetch(
	originalFetch: FetchLike,
	dispatchers: RouteDispatchers,
	getRoutes: () => readonly HostRoute[] = () => ROUTES,
): FetchLike {
	return createHostRoutedFetch(originalFetch, (input) => pickDispatcher(hostnameOf(input), dispatchers, getRoutes()));
}

export function installRouter(dispatchers: RouteDispatchers, getRoutes: () => readonly HostRoute[]): () => void {
	return registerFetchPolicy({
		hostDispatcher: (input) => pickDispatcher(hostnameOf(input), dispatchers, getRoutes()),
	});
}
