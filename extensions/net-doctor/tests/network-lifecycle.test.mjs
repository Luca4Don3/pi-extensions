import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
const fallback = extensionPath("opencode-fallback");
const openCode = "https://opencode.ai/v1";
const openDesign = "https://open-design.ai/v1";
const message = (model) => ({ method: "POST", body: JSON.stringify({ model }) });
const connectFailure = Object.assign(new Error("test connection failure"), { code: "ECONNREFUSED" });

test("独立包的传输层协议副本保持一致", () => {
	assert.equal(readFileSync(join(doctor, "transport.ts"), "utf8"), readFileSync(join(fallback, "transport.ts"), "utf8"));
});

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

for (const order of [[doctor, fallback], [fallback, doctor]]) {
	test(`Pi SDK 路由优先级与热重载：${order[0] === doctor ? "Net Doctor" : "OpenCode Fallback"} 先加载`, async (t) => {
		const { base, calls, configure, failNext, reload, route } = await start(t, order);
		const wrapper = globalThis.fetch;
		assert.notEqual(wrapper, base);
		const direct = await route(openCode + "/models");
		const proxy = await route(openCode + "/responses", { method: "POST" });
		const ipv4 = await route(openDesign);
		assert.ok(direct instanceof Agent);
		assert.ok(proxy instanceof ProxyAgent);
		assert.ok(ipv4 instanceof Agent);
		assert.notEqual(direct, ipv4);

		await configure("set opencode.ai direct-v4");
		assert.equal(globalThis.fetch, wrapper);
		assert.equal(await route(openCode + "/responses", { method: "POST" }), proxy);
		for (const model of ["claude-opus-4", "unknown-model", undefined]) {
			const request = new Request(openCode + "/messages", message(model));
			assert.equal(await route(request), proxy);
			assert.equal(await request.text(), message(model).body);
		}
		assert.equal(await route(openCode + "/messages", message("qwen3")), ipv4);
		assert.equal(await route("https://api.opencode.ai/v1/models"), direct);
		const before = calls.length;
		failNext();
		await assert.rejects(globalThis.fetch(openCode + "/models"), (error) => error === connectFailure);
		assert.deepEqual(calls.slice(before).map(({ args }) => args[1].dispatcher), [ipv4]);

		await configure("set opencode.ai direct");
		const doctorDirect = await route(openCode + "/models");
		assert.ok(doctorDirect instanceof Agent);
		assert.notEqual(doctorDirect, direct);
		await configure("set opencode.ai proxy");
		const doctorProxy = await route(openCode + "/models");
		assert.ok(doctorProxy instanceof ProxyAgent);
		assert.notEqual(doctorProxy, proxy);
		assert.equal(await route(openCode + "/responses"), proxy);

		await configure("set opencode.ai passthrough");
		assert.equal(await route(openCode + "/models"), direct);
		await configure("reset");
		failNext();
		assert.equal(await route(openCode + "/models"), proxy);
		assert.deepEqual(calls.slice(-2).map(({ args }) => args[1].dispatcher), [direct, proxy]);
		const receiver = {};
		await globalThis.fetch.call(receiver, "https://example.test");
		assert.deepEqual(calls.at(-1), { receiver, args: ["https://example.test"] });

		await reload(order);
		assert.notEqual(globalThis.fetch, wrapper);
		for (const dispatcher of [direct, proxy, ipv4, doctorDirect, doctorProxy]) assert.equal(dispatcher.closed, true);
		const newProxy = await route(openCode + "/responses");
		assert.notEqual(newProxy, proxy);
		assert.equal(newProxy.closed, false);

		await configure("set opencode.ai direct-v4");
		await reload(order.slice(0, 1));
		assert.equal(newProxy.closed, true);
		const remaining = await route(openCode + "/responses");
		assert.ok(remaining instanceof (order[0] === doctor ? Agent : ProxyAgent));
		assert.equal(remaining.closed, false);

		await reload([]);
		assert.equal(globalThis.fetch, base);
		assert.equal(remaining.closed, true);
		assert.equal(await route(openCode + "/responses"), undefined);
	});
}

test("Pi reload 保留外层 fetch 包装，解绑后捕获的旧包装原样转发", async (t) => {
	const { calls, reload, route } = await start(t, [doctor, fallback]);
	const captured = globalThis.fetch;
	let wrapperCalls = 0;
	const foreign = function (...args) {
		wrapperCalls++;
		return Reflect.apply(captured, this, args);
	};
	globalThis.fetch = foreign;
	const proxy = await route(openCode + "/responses");
	assert.ok(proxy instanceof ProxyAgent);
	await reload([]);
	assert.equal(proxy.closed, true);
	assert.equal(globalThis.fetch, foreign);
	const custom = { dispatcher: {} };
	assert.equal(await route(openCode + "/responses", custom), custom.dispatcher);
	assert.equal(calls.at(-1).args[1], custom);
	assert.equal(wrapperCalls, 2);
});
