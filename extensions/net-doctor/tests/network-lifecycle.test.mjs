import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const pi = await import(process.env.PI_NETWORK_TEST_SDK ?? "@earendil-works/pi-coding-agent");
const { Agent, ProxyAgent } = createRequire(join(pi.getPackageDir(), "package.json"))("undici");
const extensionPath = (name) => fileURLToPath(new URL(`../../${name}/`, import.meta.url));
const doctor = extensionPath("net-doctor");
const openCode = "https://opencode.ai/v1";
const openDesign = "https://open-design.ai/v1";
const connectFailure = Object.assign(new Error("test connection failure"), { code: "ECONNREFUSED" });

async function start(t, packages) {
	const dir = mkdtempSync(join(tmpdir(), "pi-network-lifecycle-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const original = globalThis.fetch;
	const calls = [];
	let failCount = 0;
	const base = async function (...args) {
		calls.push({ receiver: this, args });
		if (failCount > 0) {
			failCount--;
			throw connectFailure;
		}
		return new Response();
	};
	const outbound = t.mock.method(Socket.prototype, "connect", () => {
		throw new Error("Network access in offline test");
	});
	process.env.PI_CODING_AGENT_DIR = dir;
	globalThis.fetch = base;
	const settings = pi.SettingsManager.create(dir, dir);
	let session;
	t.after(async () => {
		try {
			if (session) {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				session.dispose();
			}
			assert.equal(outbound.mock.callCount(), 0);
		} finally {
			globalThis.fetch = original;
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});
	const setPackages = async (entries) => {
		settings.setPackages(entries);
		await settings.flush();
	};
	await setPackages(packages);
	const created = await pi.createAgentSession({
		cwd: dir, agentDir: dir, settingsManager: settings, sessionManager: pi.SessionManager.inMemory(dir),
	});
	session = created.session;
	assert.deepEqual(created.extensionsResult.errors, []);
	assert.deepEqual(created.extensionsResult.extensions.map(({ path }) => path), packages.map((path) => join(path, "index.ts")));

	return {
		base,
		calls,
		failNext: () => { failCount++; },
		async route(...args) {
			await globalThis.fetch(...args);
			return calls.at(-1).args[1]?.dispatcher;
		},
		async configure(args) {
			const command = session.extensionRunner.getRegisteredCommands().find(({ name }) => name === "net-doctor");
			const notices = [];
			await command.handler(args, { ui: { notify: (...notice) => notices.push(notice) } });
			assert.equal(notices.at(-1)[1], "info");
		},
		async reload(entries) {
			await setPackages(entries);
			await session.reload();
		},
	};
}

test("Pi SDK 路由：默认 passthrough，覆盖立即生效且不重试", async (t) => {
	const { base, calls, configure, failNext, route } = await start(t, [doctor]);
	const wrapper = globalThis.fetch;
	assert.notEqual(wrapper, base);

	// 注册表默认：opencode.ai 为 passthrough，open-design.ai 为 direct-v4
	assert.equal(await route(openCode + "/models"), undefined);
	const ipv4 = await route(openDesign);
	assert.ok(ipv4 instanceof Agent);

	// 覆盖 opencode.ai 后立即按新模式选择 dispatcher
	await configure("set opencode.ai direct-v4");
	assert.equal(globalThis.fetch, wrapper);
	const doctorV4 = await route(openCode + "/models");
	assert.ok(doctorV4 instanceof Agent);
	// 同一模式复用同一个连接池，不按 host 复制 agent
	assert.equal(doctorV4, ipv4);

	const before = calls.length;
	failNext();
	await assert.rejects(globalThis.fetch(openCode + "/models"), (error) => error === connectFailure);
	assert.deepEqual(calls.slice(before).map(({ args }) => args[1]?.dispatcher), [doctorV4]);

	await configure("set opencode.ai direct");
	const doctorDirect = await route(openCode + "/models");
	assert.ok(doctorDirect instanceof Agent);
	assert.notEqual(doctorDirect, doctorV4);

	await configure("set opencode.ai proxy");
	const doctorProxy = await route(openCode + "/models");
	assert.ok(doctorProxy instanceof ProxyAgent);
	assert.notEqual(doctorProxy, doctorDirect);

	await configure("set opencode.ai passthrough");
	assert.equal(await route(openCode + "/models"), undefined);
	// 覆盖只影响被设置的 host
	assert.equal(await route(openDesign), ipv4);

	await configure("reset");
	assert.equal(await route(openCode + "/models"), undefined);

	// 未命中注册表的请求保留 receiver 与参数形状
	const receiver = {};
	await globalThis.fetch.call(receiver, "https://example.test");
	assert.deepEqual(calls.at(-1), { receiver, args: ["https://example.test"] });
});

test("Pi reload 关闭旧 dispatcher，并从磁盘恢复覆盖", async (t) => {
	const { base, configure, reload, route } = await start(t, [doctor]);
	const wrapper = globalThis.fetch;
	const ipv4 = await route(openDesign);
	assert.ok(ipv4 instanceof Agent);

	// 覆盖写入磁盘后重载：旧实例的连接池全部关闭，新实例按配置重建
	await configure("set opencode.ai direct-v4");
	const openCodeV4 = await route(openCode + "/models");
	assert.ok(openCodeV4 instanceof Agent);

	await reload([doctor]);
	assert.notEqual(globalThis.fetch, wrapper);
	for (const dispatcher of [ipv4, openCodeV4]) assert.equal(dispatcher.closed, true);

	const newIpv4 = await route(openDesign);
	const newOpenCode = await route(openCode + "/models");
	assert.ok(newIpv4 instanceof Agent);
	assert.ok(newOpenCode instanceof Agent);
	assert.equal(newIpv4.closed, false);
	assert.equal(newOpenCode.closed, false);

	// 移除唯一启用的扩展后恢复安装前的 fetch
	await reload([]);
	assert.equal(globalThis.fetch, base);
	assert.equal(newIpv4.closed, true);
	assert.equal(newOpenCode.closed, true);
	assert.equal(await route(openDesign), undefined);
});

test("Pi reload 保留外层 fetch 包装，解绑后捕获的旧包装原样转发", async (t) => {
	const { calls, reload, route } = await start(t, [doctor]);
	const ipv4 = await route(openDesign);
	assert.ok(ipv4 instanceof Agent);
	const captured = globalThis.fetch;
	let wrapperCalls = 0;
	const foreign = function (...args) {
		wrapperCalls++;
		return Reflect.apply(captured, this, args);
	};
	globalThis.fetch = foreign;
	const second = await route(openDesign);
	assert.ok(second instanceof Agent);
	await reload([]);
	assert.equal(second.closed, true);
	assert.equal(globalThis.fetch, foreign);
	const custom = { dispatcher: {} };
	assert.equal(await route(openDesign, custom), custom.dispatcher);
	assert.equal(calls.at(-1).args[1], custom);
	assert.equal(wrapperCalls, 2);
});
