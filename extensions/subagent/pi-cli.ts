/**
 * 解析子代理应当启动的 Pi 入口。
 *
 * 上游 Pi 的 subagent 示例直接复用 `process.argv[1]`，把宿主的入口脚本当成
 * pi 执行；在 SDK 嵌入场景（例如 pi-web 的 next-server）里 `-p` 等参数含义
 * 不同，子代理会在启动时失败（earendil-works/pi#9872）。这里改为：
 *
 * 1. `PI_SUBAGENT_CLI` 显式覆盖（供嵌入宿主声明真实入口）；
 * 2. 只有能确认属于 Pi 包的 `argv[1]` 才复用当前解释器；
 * 3. Pi 自身的二进制直接复用 `process.execPath`；
 * 4. 回退到宿主安装目录里的 CLI bundle；
 * 5. 最后才用 PATH 里的 `pi`。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";

/** 覆盖子进程入口的环境变量；接受可执行文件，或需要 node 执行的 .js 脚本。 */
export const PI_CLI_ENV = "PI_SUBAGENT_CLI";
/** live（RPC 长连接）子进程的 CLI 脚本路径；优先于 {@link PI_CLI_ENV}。 */
export const PI_RPC_CLI_ENV = "PI_SUBAGENT_RPC_CLI";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const SCRIPT_EXTENSIONS = /\.(c|m)?js$/i;

function realpathSafe(file: string): string {
	try {
		return fs.realpathSync(file);
	} catch {
		return path.resolve(file);
	}
}

function nearestPackageName(start: string): string | undefined {
	let dir = start;
	for (let depth = 0; depth < 8; depth++) {
		try {
			const parsed = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as {
				name?: unknown;
			};
			if (typeof parsed.name === "string") return parsed.name;
		} catch {
			// 没有 package.json 或内容非法：继续向上找。
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}

const BUNFS_RE = /^(\/\$bunfs\/root\/|[a-z]:[/\\]~bun[/\\])/i;

/** `argv[1]` 是可确认的 Pi 入口时返回其绝对路径，否则返回 undefined。 */
export function piEntryPath(script: string | undefined): string | undefined {
	if (!script || BUNFS_RE.test(script)) return undefined;
	if (!fs.existsSync(script)) return undefined;
	const resolved = realpathSafe(script).replace(/\\/g, "/");
	if (resolved.includes(`/node_modules/${PI_PACKAGE}/`)) return resolved;
	if (nearestPackageName(path.dirname(resolved)) === PI_PACKAGE) return resolved;
	return undefined;
}

/** 仅当当前进程可正向确认为独立 Pi 二进制（如 `pi` 或 Bun 打包单文件）时返回 true。 */
function isStandalonePiBinary(
	execPath: string = process.execPath,
	argv1: string | undefined = process.argv[1],
): boolean {
	if (/^pi(\.exe)?$/i.test(path.basename(execPath))) return true;
	return Boolean(argv1 && BUNFS_RE.test(argv1));
}

function defaultPiCommand(platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? "pi.cmd" : "pi";
}

function hostCliScript(): string | undefined {
	try {
		const root = getPackageDir();
		for (const candidate of [path.join(root, "dist/bundle/cli.js"), path.join(root, "dist/cli.js")]) {
			if (fs.existsSync(candidate)) return candidate;
		}
	} catch {
		// 宿主没有可用的包根时，让调用方回退到 PATH 里的 pi。
	}
	return undefined;
}

/** 普通子进程：返回 command + args。 */
export function resolvePiInvocation(
	args: string[],
	env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[] } {
	const configured = env[PI_CLI_ENV]?.trim();
	if (configured) {
		return SCRIPT_EXTENSIONS.test(configured)
			? { command: isStandalonePiBinary() ? "node" : process.execPath, args: [path.resolve(configured), ...args] }
			: { command: configured, args };
	}
	const entry = piEntryPath(process.argv[1]);
	if (entry) return { command: process.execPath, args: [entry, ...args] };
	if (isStandalonePiBinary()) return { command: process.execPath, args };
	const script = hostCliScript();
	if (script) return { command: process.execPath, args: [script, ...args] };
	return { command: defaultPiCommand(), args };
}

/** live（RpcClient）子进程：返回要交给 node 的 CLI 脚本绝对路径。 */
export function resolvePiCliPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const rpcConfigured = env[PI_RPC_CLI_ENV]?.trim();
	if (rpcConfigured) return path.resolve(rpcConfigured);
	const cliConfigured = env[PI_CLI_ENV]?.trim();
	if (cliConfigured && SCRIPT_EXTENSIONS.test(cliConfigured)) return path.resolve(cliConfigured);
	const entry = piEntryPath(process.argv[1]);
	if (entry) return entry;
	return hostCliScript();
}

/** 供 `/subagent-doctor` 展示当前入口来源，嵌入宿主排查时不用猜。 */
export function describePiCli(env: NodeJS.ProcessEnv = process.env): {
	subagent: string;
	live: string;
} {
	const configured = env[PI_CLI_ENV]?.trim();
	const entry = piEntryPath(process.argv[1]);
	let command: string;
	let source: string;
	if (configured) {
		source = `${PI_CLI_ENV}=${configured}`;
		const invocation = resolvePiInvocation([], env);
		command = invocation.args.length > 0 ? `${invocation.command} ${invocation.args[0]}` : invocation.command;
	} else if (entry) {
		source = "argv[1]（Pi 包内入口）";
		command = `${process.execPath} ${entry}`;
	} else if (isStandalonePiBinary()) {
		source = "Pi 二进制（process.execPath）";
		command = process.execPath;
	} else {
		const script = hostCliScript();
		source = script ? "宿主安装目录的 CLI bundle" : "PATH 中的 pi";
		command = script ? `${process.execPath} ${script}` : defaultPiCommand();
	}
	return {
		subagent: `${command}（${source}）`,
		live: resolvePiCliPath(env) ?? "未找到（live 不可用）",
	};
}
