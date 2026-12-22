/**
 * 后台 subagent 任务注册表与持久化 job 元数据。
 *
 * 子进程使用 Pi 的持久 session 时，父会话重启后仍可通过 jobId/taskId
 * 恢复子会话并继续对话；运行中的子进程本身不能跨重启接管，启动时标记
 * 为 interrupted，由用户决定是否续聊。
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { compactResultForDetails, compactText, resultOutput } from "./format.js";
import { isFailedResult, type SingleResult } from "./types.js";
import { JOB_ID_ENV } from "./env.js";
import { isLiveSession } from "./live-runner.js";
import { syncParentLiveStatus, type LiveProgress } from "./live-status.js";
import { mailboxDirectory } from "./mailbox.js";

export const BACKGROUND_JOB_DIR_ENV = "PI_SUBAGENT_JOB_DIR";
export const BACKGROUND_JOB_MAX_AGE_ENV = "PI_SUBAGENT_JOB_MAX_AGE_DAYS";
const DEFAULT_BACKGROUND_JOB_MAX_AGE_DAYS = 7;
export type BackgroundStatus = "running" | "completed" | "failed" | "cancelled" | "interrupted";

export interface BackgroundJob {
	id: string;
	agent: string;
	task: string;
	parentJobId?: string;
	rootJobId: string;
	depth: number;
	path: string;
	resumedFromJobId?: string;
	cwd: string;
	sessionId: string;
	sessionDir: string;
	startedAt: number;
	status: BackgroundStatus;
	/** 创建该 job 的进程；用于区分本进程与仍在运行的父进程。 */
	ownerPid?: number;
	controller: AbortController;
	promise?: Promise<void>;
	result?: SingleResult;
	error?: string;
	finishedAt?: number;
	/** 持久化摘要：重启后没有完整 SingleResult 也能展示结果。 */
	resultText?: string;
	failureKind?: string;
	stopReason?: string;
	artifactPath?: string;
	/** 运行中追加的任务，当前 run 完成后自动用同一 session 继续。 */
	followUps: string[];
	/** 是否使用 RPC 长连接（live）后台任务。 */
	live?: boolean;
	/** 轻量任务消息/邮箱记录。 */
	mailbox: MailboxMessage[];
	/** 所属 agent team 名称（可选，用于成员表注入与团队通信路由）。 */
	team?: string;
	/** live worktree 最终分支。 */
	worktreeBranch?: string;
	worktreeMergeCommand?: string;
	/** 仅驻留内存的实时执行进度（用于父会话实时状态流与 subagent-jobs 展示）。 */
	liveProgress?: LiveProgress;
}

export interface MailboxMessage {
	from?: string;
	text: string;
	ts: number;
}

interface StoredJob {
	id: string;
	agent: string;
	task: string;
	parentJobId?: string;
	rootJobId?: string;
	depth?: number;
	path?: string;
	resumedFromJobId?: string;
	cwd: string;
	sessionId: string;
	sessionDir: string;
	startedAt: number;
	status: BackgroundStatus;
	ownerPid?: number;
	finishedAt?: number;
	error?: string;
	resultText?: string;
	failureKind?: string;
	stopReason?: string;
	artifactPath?: string;
	followUps?: string[];
	live?: boolean;
	team?: string;
	mailbox?: MailboxMessage[];
	worktreeBranch?: string;
	worktreeMergeCommand?: string;
}

const jobs = new Map<string, BackgroundJob>();
const MAX_RETAINED_JOBS = 50;
const MAX_FOLLOW_UPS = 20;
let loaded = false;

export function backgroundJobRoot(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env[BACKGROUND_JOB_DIR_ENV]?.trim();
	return configured || path.join(os.tmpdir(), "pi-subagent-jobs");
}

function safeJobId(id: string): string {
	const safe = id
		.replace(/[^\w.-]+/g, "_")
		.replace(/\.{2,}/g, "_")
		.replace(/^[._]+|[._]+$/g, "")
		.slice(0, 120);
	return safe || "unknown";
}

function jobFile(id: string, root = backgroundJobRoot()): string {
	const resolvedRoot = path.resolve(root);
	const target = path.resolve(resolvedRoot, `${safeJobId(id)}.json`);
	const rel = path.relative(resolvedRoot, target);
	if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
		return path.join(resolvedRoot, "unknown.json");
	}
	return target;
}

export function backgroundJobMaxAgeMs(env: NodeJS.ProcessEnv = process.env): number {
	const days = Number(env[BACKGROUND_JOB_MAX_AGE_ENV]?.trim());
	const effective = Number.isFinite(days) && days > 0 ? days : DEFAULT_BACKGROUND_JOB_MAX_AGE_DAYS;
	return effective * 24 * 60 * 60 * 1000;
}

function removeJobArtifacts(job: BackgroundJob): void {
	try {
		fs.unlinkSync(jobFile(job.id));
	} catch {
		// 已删除或不可写。
	}
	try {
		fs.rmSync(mailboxDirectory(job.id), { recursive: true, force: true });
	} catch {
		// mailbox 清理失败不影响结果。
	}
	try {
		const sessionsRoot = path.resolve(backgroundJobRoot(), "sessions");
		const sessionDir = path.resolve(job.sessionDir);
		// 续聊会用新的 job 共享同一个 sessionDir，不能误删其他 job 仍在用的会话。
		const shared = [...jobs.values()].some(
			(other) => other.id !== job.id && path.resolve(other.sessionDir) === sessionDir,
		);
		if (!shared && sessionDir.startsWith(`${sessionsRoot}${path.sep}`)) {
			fs.rmSync(sessionDir, { recursive: true, force: true });
		}
	} catch {
		// 自定义 sessionDir 或清理失败时保留。
	}
}

function toStored(job: BackgroundJob): StoredJob {
	return {
		id: job.id,
		agent: job.agent,
		task: job.task,
		parentJobId: job.parentJobId,
		rootJobId: job.rootJobId,
		depth: job.depth,
		path: job.path,
		resumedFromJobId: job.resumedFromJobId,
		cwd: job.cwd,
		sessionId: job.sessionId,
		sessionDir: job.sessionDir,
		startedAt: job.startedAt,
		status: job.status,
		ownerPid: job.ownerPid,
		finishedAt: job.finishedAt,
		error: job.error,
		resultText: job.resultText,
		failureKind: job.failureKind,
		stopReason: job.stopReason,
		artifactPath: job.artifactPath,
		followUps: job.followUps,
		live: job.live,
		team: job.team,
		mailbox: job.mailbox,
		worktreeBranch: job.worktreeBranch,
		worktreeMergeCommand: job.worktreeMergeCommand,
	};
}

function persist(job: BackgroundJob): void {
	const root = backgroundJobRoot();
	const tmp = path.join(root, `.tmp-${randomUUID()}`);
	try {
		fs.mkdirSync(root, { recursive: true, mode: 0o700 });
		const target = jobFile(job.id, root);
		fs.writeFileSync(tmp, JSON.stringify(toStored(job)), {
			encoding: "utf8",
			mode: 0o600,
		});
		fs.renameSync(tmp, target);
	} catch {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// ignore
		}
		// 持久化是续聊增强，失败不应影响当前任务。
	}
}

function isProcessAlive(pid: number | undefined): boolean {
	if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function fromStored(stored: StoredJob, keepRunning = false): BackgroundJob | undefined {
	if (!stored || typeof stored.id !== "string" || typeof stored.agent !== "string") return undefined;
	return {
		id: stored.id,
		agent: stored.agent,
		task: typeof stored.task === "string" ? stored.task : "",
		parentJobId: typeof stored.parentJobId === "string" ? stored.parentJobId : undefined,
		rootJobId: typeof stored.rootJobId === "string" ? stored.rootJobId : stored.id,
		depth: Number.isInteger(stored.depth) && (stored.depth ?? 0) >= 0 ? stored.depth! : 0,
		path: typeof stored.path === "string" ? stored.path : `/root/${stored.id}`,
		resumedFromJobId:
			typeof stored.resumedFromJobId === "string" ? stored.resumedFromJobId : undefined,
		cwd: typeof stored.cwd === "string" ? stored.cwd : process.cwd(),
		sessionId: typeof stored.sessionId === "string" ? stored.sessionId : "",
		sessionDir: typeof stored.sessionDir === "string" ? stored.sessionDir : "",
		startedAt: Number.isFinite(stored.startedAt) ? stored.startedAt : Date.now(),
		status: stored.status === "running" && !keepRunning ? "interrupted" : stored.status,
		ownerPid: Number.isInteger(stored.ownerPid) ? stored.ownerPid : undefined,
		controller: new AbortController(),
		finishedAt: Number.isFinite(stored.finishedAt) ? stored.finishedAt : undefined,
		error: stored.error,
		resultText: stored.resultText,
		failureKind: stored.failureKind,
		stopReason: stored.stopReason,
		artifactPath: stored.artifactPath,
		followUps: Array.isArray(stored.followUps) ? stored.followUps : [],
		live: stored.live === true,
		team: typeof stored.team === "string" && stored.team.trim() ? stored.team.trim() : undefined,
		mailbox: Array.isArray(stored.mailbox)
			? stored.mailbox.filter(
					(item): item is MailboxMessage =>
						Boolean(item) && typeof item.text === "string" && Number.isFinite(item.ts),
				)
			: [],
		worktreeBranch: typeof stored.worktreeBranch === "string" ? stored.worktreeBranch : undefined,
		worktreeMergeCommand:
			typeof stored.worktreeMergeCommand === "string" ? stored.worktreeMergeCommand : undefined,
	};
}

function syncJobFromFile(filePath: string, maxAgeMs: number, pruneExpired: boolean): void {
	try {
		const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as StoredJob;
		if (!parsed || typeof parsed.id !== "string") return;
		const existing = jobs.get(parsed.id);
		// 本进程持有的内存 job 带有活的 controller/promise，不从磁盘覆盖。
		if (existing && existing.ownerPid === process.pid) return;
		if (pruneExpired && parsed.status !== "running") {
			const age = Date.now() - (parsed.finishedAt ?? parsed.startedAt ?? 0);
			if (age > maxAgeMs) {
				const stale = fromStored(parsed);
				if (stale) removeJobArtifacts(stale);
				return;
			}
		}
		const ownerAlive = parsed.status === "running" && isProcessAlive(parsed.ownerPid);
		const job = fromStored(parsed, ownerAlive);
		if (!job) return;
		jobs.set(job.id, job);
		// owner 仍存活说明是跨进程 mailbox 读取，不是本进程重启；只有 owner
		// 已退出才标记 interrupted，并保留 session 供续聊。
		if (parsed.status === "running" && !ownerAlive) persist(job);
	} catch {
		// 忽略损坏或并发写入中的 job 文件。
	}
}

function scanDiskJobs(pruneExpired: boolean): void {
	const root = backgroundJobRoot();
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return;
	}
	const maxAgeMs = backgroundJobMaxAgeMs();
	const jsonFiles = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json"));
	const diskFileNames = new Set(jsonFiles.map((entry) => entry.name));
	const ordered = pruneExpired
		? jsonFiles
				.map((entry) => {
					const full = path.join(root, entry.name);
					let mtimeMs = 0;
					try {
						mtimeMs = fs.statSync(full).mtimeMs;
					} catch {
						mtimeMs = 0;
					}
					return { full, mtimeMs };
				})
				// 新 job 先加载，续聊共享的 sessionDir 不会被旧 job 的过期清理误删。
				.sort((a, b) => b.mtimeMs - a.mtimeMs)
				.map((item) => item.full)
		: jsonFiles.map((entry) => path.join(root, entry.name));

	for (const full of ordered) {
		syncJobFromFile(full, maxAgeMs, pruneExpired);
	}
	if (!pruneExpired) {
		// 回收已被其他进程清理掉的非本进程 job，防止内存 Map 无限增长。
		for (const [id, job] of jobs) {
			if (job.ownerPid === process.pid) continue;
			if (!diskFileNames.has(`${safeJobId(id)}.json`)) {
				jobs.delete(id);
			}
		}
	}
}

function ensureLoaded(): void {
	if (loaded) return;
	loaded = true;
	scanDiskJobs(true);
}

function pruneJobs(): void {
	if (jobs.size <= MAX_RETAINED_JOBS) return;
	const removable = [...jobs.values()]
		// 活跃的 live 会话即便处于空闲（status === completed）也仍在运行 RPC 子进程，不能删除其 sessionDir/mailbox。
		.filter((job) => job.status !== "running" && !isLiveSession(job.id))
		.sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
	for (const job of removable) {
		if (jobs.size <= MAX_RETAINED_JOBS) break;
		jobs.delete(job.id);
		removeJobArtifacts(job);
	}
}

export interface NewBackgroundJobOptions {
	cwd?: string;
	sessionId?: string;
	sessionDir?: string;
	parentJobId?: string;
	resumedFromJobId?: string;
	live?: boolean;
	team?: string;
	followUps?: string[];
}

export function createBackgroundJob(
	agent: string,
	task: string,
	options: NewBackgroundJobOptions = {},
): BackgroundJob {
	ensureLoaded();
	const id = `bg-${randomUUID().slice(0, 8)}`;
	const sessionId = options.sessionId ?? `sub-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
	const sessionDir =
		options.sessionDir ?? path.join(backgroundJobRoot(), "sessions", id);
	const parentJobId = options.parentJobId ?? (process.env[JOB_ID_ENV]?.trim() || undefined);
	const parent = parentJobId ? jobs.get(parentJobId) : undefined;
	const rootJobId = parent?.rootJobId ?? parent?.id ?? id;
	const depth = parent ? parent.depth + 1 : 0;
	const pathSegment = `${agent.replace(/[^\w.-]+/g, "_") || "agent"}-${id.slice(3)}`;
	const jobPath = parent ? `${parent.path}/${pathSegment}` : `/root/${pathSegment}`;
	const job: BackgroundJob = {
		id,
		agent,
		task,
		parentJobId,
		rootJobId,
		depth,
		path: jobPath,
		resumedFromJobId: options.resumedFromJobId,
		cwd: options.cwd ?? process.cwd(),
		live: options.live === true,
		team: options.team?.trim() || undefined,
		sessionId,
		sessionDir,
		startedAt: Date.now(),
		status: "running",
		ownerPid: process.pid,
		controller: new AbortController(),
		followUps: options.followUps ? [...options.followUps] : [],
		mailbox: [],
		liveProgress: { phase: "starting", updatedAt: Date.now() },
	};
	// 先注册再清理：续聊复用旧 job 的 sessionDir 时，pruneJobs 才能识别该 sessionDir 正在被共享而不误删。
	jobs.set(id, job);
	pruneJobs();
	persist(job);
	syncParentLiveStatus(jobs.values(), true);
	return job;
}

export function getBackgroundJob(id: string): BackgroundJob | undefined {
	ensureLoaded();
	const existing = jobs.get(id);
	if (!existing || existing.ownerPid !== process.pid) {
		syncJobFromFile(jobFile(id), backgroundJobMaxAgeMs(), false);
	}
	return jobs.get(id);
}

export function listBackgroundJobs(): BackgroundJob[] {
	ensureLoaded();
	scanDiskJobs(false);
	return [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
}

export function listTeamJobs(team: string): BackgroundJob[] {
	const name = team.trim();
	if (!name) return [];
	return listBackgroundJobs().filter((job) => job.team === name);
}

export function isBackgroundSessionRunning(sessionId: string): boolean {
	ensureLoaded();
	scanDiskJobs(false);
	return [...jobs.values()].some((job) => job.sessionId === sessionId && job.status === "running");
}

function finishPersisted(job: BackgroundJob, status: BackgroundStatus, result?: SingleResult): void {
	job.status = status;
	job.finishedAt = Date.now();
	job.liveProgress = undefined;
	if (result) {
		// 仅保留压缩后的 SingleResult，避免 50 个历史 job 长期占用上百 MB 原始消息内存。
		job.result = compactResultForDetails(result, 3000);
		job.resultText = compactText(resultOutput(result), 2000, "background output");
		job.failureKind = result.failureKind;
		job.stopReason = result.stopReason;
		job.artifactPath = result.artifactPath;
		if (result.worktree?.branch) job.worktreeBranch = result.worktree.branch;
		if (result.worktree?.mergeCommand) job.worktreeMergeCommand = result.worktree.mergeCommand;
		if (status === "failed" && result.errorMessage && !job.error) {
			job.error = result.errorMessage;
		}
	}
	persist(job);
	syncParentLiveStatus(jobs.values(), true);
}

/** 更新运行中后台任务的内存态实时进度并节流同步到父会话 UI。 */
export function updateBackgroundProgress(job: BackgroundJob, patch: Partial<LiveProgress>): void {
	if (job.status !== "running") return;
	const next: LiveProgress = {
		...job.liveProgress,
		...patch,
		updatedAt: patch.updatedAt ?? Date.now(),
	};
	job.liveProgress = next;
	syncParentLiveStatus(jobs.values(), false);
}

/** 强制按当前内存任务表刷新一次父会话实时状态流。 */
export function refreshParentLiveStatus(force = true): void {
	ensureLoaded();
	syncParentLiveStatus(jobs.values(), force);
}

export function completeBackgroundJob(job: BackgroundJob, result: SingleResult): void {
	const status = job.controller.signal.aborted
		? "cancelled"
		: isFailedResult(result)
			? "failed"
			: "completed";
	finishPersisted(job, status, result);
}

export function recordBackgroundWorktree(
	job: BackgroundJob,
	info: { branch?: string; mergeCommand?: string },
): void {
	job.worktreeBranch = info.branch;
	job.worktreeMergeCommand = info.mergeCommand;
	persist(job);
}

export function markBackgroundRunning(job: BackgroundJob): void {
	job.status = "running";
	job.finishedAt = undefined;
	job.error = undefined;
	job.result = undefined;
	job.resultText = undefined;
	job.failureKind = undefined;
	job.stopReason = undefined;
	job.artifactPath = undefined;
	job.liveProgress = { phase: "running", updatedAt: Date.now() };
	persist(job);
	syncParentLiveStatus(jobs.values(), true);
}

export function markBackgroundCancelled(job: BackgroundJob): void {
	if (job.status !== "running") return;
	finishPersisted(job, "cancelled");
}

export function failBackgroundJob(job: BackgroundJob, error: unknown): void {
	job.error = error instanceof Error ? error.message : String(error);
	finishPersisted(job, job.controller.signal.aborted ? "cancelled" : "failed");
}

export function addMailboxMessage(id: string, text: string, from?: string): boolean {
	const job = getBackgroundJob(id);
	if (!job) return false;
	// 非本进程拥有的 job 不覆写其主元数据文件，文件邮箱（mailbox.ts）为跨进程唯一真相源。
	if (job.ownerPid && job.ownerPid !== process.pid) return true;
	job.mailbox.push({ text, from: from?.trim() || undefined, ts: Date.now() });
	if (job.mailbox.length > 50) job.mailbox.shift();
	persist(job);
	return true;
}

export function queueBackgroundTask(id: string, task: string): "queued" | "not-running" | "full" {
	const job = getBackgroundJob(id);
	if (!job || job.status !== "running") return "not-running";
	// 跨进程任务无法由当前进程出队，拒绝写入以免静默丢任务并覆写远端元数据。
	if (job.ownerPid && job.ownerPid !== process.pid) return "not-running";
	if (job.followUps.length >= MAX_FOLLOW_UPS) return "full";
	job.followUps.push(task);
	persist(job);
	return "queued";
}

export function takeQueuedTask(job: BackgroundJob): string | undefined {
	const task = job.followUps.shift();
	if (task !== undefined) persist(job);
	return task;
}

export function drainQueuedTasks(job: BackgroundJob): string[] {
	if (job.followUps.length === 0) return [];
	const rest = job.followUps.splice(0);
	persist(job);
	return rest;
}

export function cancelBackgroundJob(id: string): boolean {
	const job = getBackgroundJob(id);
	if (!job || job.status !== "running") return false;
	// 另一个仍存活的进程拥有的 job 不能由本进程 abort；否则只会改本地状态。
	if (job.ownerPid && job.ownerPid !== process.pid) {
		if (isProcessAlive(job.ownerPid)) return false;
		// owner 已退出：将孤儿任务标为 interrupted 并落盘，而不是 abort 一个空的本地 controller。
		finishPersisted(job, "interrupted");
		return true;
	}
	job.controller.abort();
	return true;
}

export function cancelAllBackgroundJobs(): void {
	// 本会话未触碰过后台任务时无需在 session_shutdown 扫盘。
	if (!loaded && jobs.size === 0) return;
	for (const job of jobs.values()) {
		if (job.status === "running" && (!job.ownerPid || job.ownerPid === process.pid)) {
			job.controller.abort();
		}
	}
}

/** 测试用：只清空内存，保留磁盘上的 job 元数据，用于验证重启恢复。 */
export function reloadBackgroundJobsForTests(): void {
	for (const job of jobs.values()) {
		if (job.status === "running") job.controller.abort();
	}
	jobs.clear();
	loaded = false;
}

/** 测试用：停止运行中的任务并清空内存与持久化文件。 */
export function clearBackgroundJobsForTests(): void {
	for (const job of jobs.values()) job.controller.abort();
	jobs.clear();
	loaded = false;
	try {
		fs.rmSync(backgroundJobRoot(), { recursive: true, force: true });
	} catch {
		// 忽略清理失败。
	}
}
