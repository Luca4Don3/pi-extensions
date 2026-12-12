/**
 * Magpie 远端网关配置发现与模型查询测试。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { readMagpieRemoteConfig, fetchRemoteMagpieModels, clearMagpieRemoteModelCache } = await jiti.import(
	new URL("../magpie-remote.ts", import.meta.url).pathname,
);

test("环境变量优先并规范化 /v1", () => {
	const config = readMagpieRemoteConfig(
		{ MAGPIE_BASE_URL: "http://10.0.0.2:3425/v1/", MAGPIE_API_KEY: "sk-test" },
		"/nonexistent",
	);
	assert.deepEqual(config, {
		baseUrl: "http://10.0.0.2:3425",
		apiKey: "sk-test",
		source: "env",
	});
});

test("支持 magpie.json 和 models.json 回退", () => {
	const dir = fs.mkdtempSync(join(tmpdir(), "pi-magpie-remote-"));
	try {
		fs.writeFileSync(join(dir, "magpie.json"), JSON.stringify({
			baseUrl: "http://192.168.1.20:3425",
			apiKey: "sk-file",
		}));
		assert.equal(readMagpieRemoteConfig({}, dir)?.baseUrl, "http://192.168.1.20:3425");
		assert.equal(readMagpieRemoteConfig({}, dir)?.apiKey, "sk-file");

		fs.rmSync(join(dir, "magpie.json"));
		fs.writeFileSync(join(dir, "auth.json"), JSON.stringify({
			magpie: { type: "api_key", key: "sk-auth", env: { MAGPIE_BASE_URL: "http://10.0.0.9:3425/v1" } },
		}));
		assert.equal(readMagpieRemoteConfig({}, dir)?.baseUrl, "http://10.0.0.9:3425");
		assert.equal(readMagpieRemoteConfig({}, dir)?.source, "auth.json");
		fs.rmSync(join(dir, "auth.json"));

		fs.writeFileSync(join(dir, "models.json"), JSON.stringify({
			providers: { magpie: { baseUrl: "https://magpie.example/v1", apiKey: "sk-model" } },
		}));
		const config = readMagpieRemoteConfig({}, dir);
		assert.equal(config?.baseUrl, "https://magpie.example");
		assert.equal(config?.source, "models.json");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("查询 /v1/models 并解析 id，失败返回空数组", async () => {
	const calls = [];
	const fetchImpl = async (url, init) => {
		calls.push({ url, init });
		return { ok: true, json: async () => ({ data: [{ id: "group/fast" }, { id: "cloud/model" }] }) };
	};
	const models = await fetchRemoteMagpieModels(
		{ baseUrl: "http://10.0.0.2:3425", apiKey: "sk-test", source: "env" },
		{ fetchImpl },
	);
	assert.deepEqual(models, ["group/fast", "cloud/model"]);
	assert.equal(calls[0].url, "http://10.0.0.2:3425/v1/models");
	assert.equal(calls[0].init.headers.Authorization, "Bearer sk-test");
	const failed = await fetchRemoteMagpieModels(
		{ baseUrl: "http://10.0.0.2:3425", source: "env" },
		{ fetchImpl: async () => ({ ok: false }) },
	);
	assert.deepEqual(failed, []);
});

test("远端模型查询有短 TTL 缓存", async () => {
	clearMagpieRemoteModelCache();
	let calls = 0;
	const fetchImpl = async () => {
		calls++;
		return { ok: true, json: async () => ({ data: [{ id: "group/fast" }] }) };
	};
	const config = { baseUrl: "http://cache.test:3425", source: "env" };
	const first = await fetchRemoteMagpieModels(config, { fetchImpl });
	const second = await fetchRemoteMagpieModels(config, { fetchImpl });
	assert.deepEqual(first, ["group/fast"]);
	assert.deepEqual(second, ["group/fast"]);
	assert.equal(calls, 1);
	clearMagpieRemoteModelCache();
});
