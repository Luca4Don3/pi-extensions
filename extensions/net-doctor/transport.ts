import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { createRequire } from "node:module";
import { join } from "node:path";

export type FetchArgs = [input: unknown, init?: Record<string, unknown>];
export type FetchLike = (...args: FetchArgs) => Promise<Response>;
type HostDispatcher = (input: unknown) => object | undefined;

interface FetchPolicy {
	hostDispatcher?: HostDispatcher;
	opencodeFetch?: (base: FetchLike, hostDispatcher: HostDispatcher) => FetchLike;
}

interface FetchState {
	base: FetchLike;
	wrapper: typeof globalThis.fetch;
	fetch: FetchLike;
	policies: Set<FetchPolicy>;
}

// Both standalone packages ship this file. The versioned symbol is their runtime contract.
const FETCH_POLICIES = Symbol.for("@luca4don3/pi-extensions/fetch-policies/v1");
const noHostDispatcher: HostDispatcher = () => undefined;

export function dispatchFetch(base: FetchLike, receiver: unknown, args: FetchArgs, dispatcher?: object): Promise<Response> {
	if (dispatcher === undefined) return Reflect.apply(base, receiver, args);
	return Reflect.apply(base, receiver, [args[0], { ...args[1], dispatcher }]);
}

export function createHostRoutedFetch(base: FetchLike, hostDispatcher: HostDispatcher): FetchLike {
	return function (this: unknown, ...args: FetchArgs): Promise<Response> {
		return dispatchFetch(base, this, args, hostDispatcher(args[0]));
	};
}

function refresh(state: FetchState): void {
	let hostDispatcher = noHostDispatcher;
	let opencodeFetch: FetchPolicy["opencodeFetch"];
	for (const policy of state.policies) {
		hostDispatcher = policy.hostDispatcher ?? hostDispatcher;
		opencodeFetch = policy.opencodeFetch ?? opencodeFetch;
	}
	state.fetch = opencodeFetch?.(state.base, hostDispatcher) ?? createHostRoutedFetch(state.base, hostDispatcher);
}

export function registerFetchPolicy(policy: FetchPolicy): () => void {
	const registry = globalThis as typeof globalThis & { [FETCH_POLICIES]?: FetchState };
	let state = registry[FETCH_POLICIES];
	if (!state) {
		const base = globalThis.fetch as FetchLike;
		const patch: FetchState = {
			base,
			fetch: base,
			wrapper: function (this: unknown, ...args: FetchArgs): Promise<Response> {
				return Reflect.apply(patch.fetch, this, args);
			} as typeof globalThis.fetch,
			policies: new Set(),
		};
		globalThis.fetch = patch.wrapper;
		state = registry[FETCH_POLICIES] = patch;
	}
	const patch = state;
	patch.policies.add(policy);
	refresh(patch);

	return () => {
		if (!patch.policies.delete(policy)) return;
		if (patch.policies.size > 0) {
			refresh(patch);
			return;
		}
		// Another wrapper may still call ours. Release the policies and let it pass through.
		patch.fetch = patch.base;
		if (globalThis.fetch === patch.wrapper) globalThis.fetch = patch.base as typeof globalThis.fetch;
		delete registry[FETCH_POLICIES];
	};
}

export interface DispatcherLike {
	close(): Promise<void>;
}

export interface UndiciLike {
	Agent: new (options?: Record<string, unknown>) => DispatcherLike;
	ProxyAgent: new (uri: string) => DispatcherLike;
	request(
		url: string,
		options: Record<string, unknown>,
	): Promise<{ statusCode: number; body: { text(): Promise<string> } }>;
}

export function loadUndici(): UndiciLike {
	// Both Pi's extension loader and SDK expose the host package root.
	const manifest = join(getPackageDir(), "package.json");
	try {
		return createRequire(manifest)("undici") as UndiciLike;
	} catch (cause) {
		throw new Error("无法从 Pi 安装目录定位 undici", { cause });
	}
}

export async function closeDispatchers(dispatchers: readonly DispatcherLike[], owner: string): Promise<void> {
	await Promise.all(dispatchers.map(async (dispatcher) => {
		try {
			await dispatcher.close();
		} catch (error) {
			console.error(`[${owner}] 关闭 dispatcher 失败：`, error);
		}
	}));
}
