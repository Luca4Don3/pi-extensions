/**
 * Pi 入口识别：嵌入宿主时不得把宿主入口脚本当成 pi 执行。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { piEntryPath, resolvePiInvocation, resolvePiCliPath, describePiCli, PI_CLI_ENV } = await jiti.import(
	new URL("../pi-cli.ts", import.meta.url).pathname,
);
const { getPackageDir } = await import("@earendil-works/pi-coding-agent");

fs.mkdirSync(resolve(".temp"), { recursive: true });
const dir = fs.mkdtempSync(join(resolve(".temp"), "subagent-pi-cli-"));
const hostScript = join(dir, "host-entry.cjs");
fs.writeFileSync(hostScript, "// 模拟被嵌入宿主自己的入口脚本\n");
const hostJsScript = join(dir, "host-entry.mjs");
fs.writeFileSync(hostJsScript, "// 模拟宿主入口脚本\n");
const originalArgv1 = process.argv[1];

after(() => {
	process.argv[1] = originalArgv1;
	fs.rmSync(dir, { recursive: true, force: true });
});

test("宿主入口脚本不被识别为 Pi", () => {
	assert.equal(piEntryPath(hostScript), undefined);
	assert.equal(piEntryPath(join(dir, "missing.cjs")), undefined);
	assert.equal(piEntryPath(undefined), undefined);
	assert.equal(piEntryPath("/$bunfs/root/virtual.js"), undefined);
});

test("Pi 包内脚本被识别并返回绝对路径", () => {
	const cli = join(getPackageDir(), "dist/bundle/cli.js");
	assert.ok(fs.existsSync(cli), "宿主 CLI bundle 应存在");
	assert.equal(piEntryPath(cli), fs.realpathSync(cli));
});

test("嵌入宿主时回退到宿主 CLI bundle，而不是宿主入口", () => {
	process.argv[1] = hostScript;
	const invocation = resolvePiInvocation(["--mode", "json"], {});
	assert.equal(invocation.command, process.execPath);
	assert.notEqual(invocation.args[0], hostScript);
	assert.match(invocation.args[0], /dist[\\/]bundle[\\/]cli\.js$/);
});

test("PI_SUBAGENT_CLI 显式覆盖优先", () => {
	const script = resolvePiInvocation(["--no-session"], { [PI_CLI_ENV]: hostJsScript });
	assert.equal(script.command, process.execPath);
	assert.deepEqual(script.args, [hostJsScript, "--no-session"]);

	const command = resolvePiInvocation([], { [PI_CLI_ENV]: "/opt/bin/fake-pi" });
	assert.deepEqual(command, { command: "/opt/bin/fake-pi", args: [] });
});

test("live 子进程拿到包内 CLI 脚本", () => {
	assert.match(resolvePiCliPath({}), /dist[\\/]bundle[\\/]cli\.js$/);
});

test("PI_SUBAGENT_RPC_CLI 覆盖 live 脚本", () => {
	assert.equal(resolvePiCliPath({ PI_SUBAGENT_RPC_CLI: "/opt/rpc-cli.cjs" }), "/opt/rpc-cli.cjs");
	assert.equal(resolvePiCliPath({ PI_SUBAGENT_RPC_CLI: "/opt/custom-pi-wrapper" }), "/opt/custom-pi-wrapper");
});

test("Windows bunfs 路径不被误判为 Pi 入口，spawn-failure 区分不存在的 cwd", async () => {
	assert.equal(piEntryPath("B:/~BUN/root/entry.js"), undefined);
	assert.equal(piEntryPath("B:\\~BUN\\root\\entry.js"), undefined);
	const { describeSpawnFailure } = await jiti.import(new URL("../spawn-failure.ts", import.meta.url).pathname);
	const msg = describeSpawnFailure({ code: "ENOENT" }, "node", "/nonexistent-dir-pi-test-xyz");
	assert.match(msg, /工作目录不存在/);
});

test("doctor 入口来源说明当前解析方式", () => {
	const fallback = describePiCli({});
	assert.match(fallback.subagent, /宿主安装目录的 CLI bundle|PATH 中的 pi|argv\[1\]/);
	assert.match(fallback.live, /cli\.js$/);
	const explicit = describePiCli({ [PI_CLI_ENV]: hostJsScript });
	assert.match(explicit.subagent, /PI_SUBAGENT_CLI=/);
});
