/**
 * worktree 自动清理测试：只清理已退出进程留下的干净工作树。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createWorktree, cleanupOrphanedWorktrees } = await jiti.import(
	new URL("../worktree.ts", import.meta.url).pathname,
);

function git(cwd, args) {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeRepo() {
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-worktree-cleanup-repo-"));
	git(repo, ["init"]);
	git(repo, ["config", "user.email", "test@local"]);
	git(repo, ["config", "user.name", "test"]);
	fs.writeFileSync(path.join(repo, "a.txt"), "init");
	git(repo, ["add", "."]);
	git(repo, ["commit", "-m", "init"]);
	return repo;
}

function sidecar(worktreePath) {
	return `${worktreePath}.json`;
}

test("活跃、dirty、dead 三种 worktree 的清理判断", async () => {
	const repo = makeRepo();
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-worktree-cleanup-root-"));
	const active = await createWorktree(repo, "active", root);
	const dirty = await createWorktree(repo, "dirty", root);
	try {
		// 活跃进程（当前 pid）的干净 worktree 不能被清理。
		let result = await cleanupOrphanedWorktrees(root);
		assert.equal(result.removed.length, 0);
		assert.ok(fs.existsSync(active.path));

		// dirty 即使 PID 已死也保留。
		fs.writeFileSync(path.join(dirty.path, "dirty.txt"), "x");
		fs.writeFileSync(sidecar(dirty.path), JSON.stringify({ pid: 999999, createdAt: Date.now(), label: "dirty" }));
		result = await cleanupOrphanedWorktrees(root);
		assert.ok(result.skipped.some((entry) => entry.path === dirty.path));
		assert.ok(fs.existsSync(dirty.path));

		// 干净且 PID 已死：自动清理目录与 sidecar。
		fs.writeFileSync(sidecar(active.path), JSON.stringify({ pid: 999999, createdAt: Date.now(), label: "active" }));
		result = await cleanupOrphanedWorktrees(root);
		assert.ok(result.removed.includes(active.path));
		assert.equal(fs.existsSync(active.path), false);
		assert.equal(fs.existsSync(sidecar(active.path)), false);
	} finally {
		try {
			git(repo, ["worktree", "remove", dirty.path, "--force"]);
		} catch {
			// 已清理。
		}
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(repo, { recursive: true, force: true });
	}
});

test("含未合并 detached commit 的死进程 worktree 不会被误删", async () => {
	const repo = makeRepo();
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-worktree-unmerged-root-"));
	const committed = await createWorktree(repo, "committed", root);
	try {
		fs.writeFileSync(path.join(committed.path, "committed.txt"), "keep me");
		git(committed.path, ["add", "."]);
		git(committed.path, ["commit", "-m", "agent commit"]);
		// 模拟父进程死亡，同时保留 baseCommit 元数据。
		const meta = JSON.parse(fs.readFileSync(sidecar(committed.path), "utf8"));
		fs.writeFileSync(sidecar(committed.path), JSON.stringify({ ...meta, pid: 999999 }));

		const result = await cleanupOrphanedWorktrees(root);
		assert.equal(result.removed.includes(committed.path), false);
		assert.ok(result.skipped.some((entry) => entry.path === committed.path && entry.dirty));
		assert.equal(fs.existsSync(committed.path), true);
	} finally {
		try {
			git(repo, ["worktree", "remove", committed.path, "--force"]);
		} catch {
			// 已清理。
		}
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(repo, { recursive: true, force: true });
	}
});
