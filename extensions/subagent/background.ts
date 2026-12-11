/**
 * 后台 subagent 任务注册表。
 *
 * 只在当前 Pi 进程内有效；父会话退出时取消所有运行中任务。
 * 持久化 / 续聊是下一步，不在这里伪装成已完成。
 */

import { randomUUID } from "node:crypto";
import { isFailedResult, type SingleResult } from "./types.js";

export type BackgroundStatus = "running" | "completed" | "failed" | "cancelled";

export interface BackgroundJob {
	id: string;
	agent: string;
	task: string;
	startedAt: number;
	status: BackgroundStatus;
	controller: AbortController;
	promise?: Promise<void>;
	result?: SingleResult;
	error?: string;
	finishedAt?: number;
}

const jobs = new Map<string, BackgroundJob>();
const MAX_RETAINED_JOBS = 50;

function pruneJobs(): void {
	if (jobs.size <= MAX_RETAINED_JOBS) return;
	const removable = [...jobs.values()]
		.filter((job) => job.status !== "running")
		.sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
	for (const job of removable) {
		if (jobs.size <= MAX_RETAINED_JOBS) break;
		jobs.delete(job.id);
	}
}

export function createBackgroundJob(agent: string, task: string): BackgroundJob {
	pruneJobs();
	const job: BackgroundJob = {
		id: `bg-${randomUUID().slice(0, 8)}`,
		agent,
		task,
		startedAt: Date.now(),
		status: "running",
		controller: new AbortController(),
	};
	jobs.set(job.id, job);
	return job;
}

export function getBackgroundJob(id: string): BackgroundJob | undefined {
	return jobs.get(id);
}

export function listBackgroundJobs(): BackgroundJob[] {
	return [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
}

export function completeBackgroundJob(job: BackgroundJob, result: SingleResult): void {
	job.result = result;
	job.status = job.controller.signal.aborted
		? "cancelled"
		: isFailedResult(result)
			? "failed"
			: "completed";
	job.finishedAt = Date.now();
}

export function failBackgroundJob(job: BackgroundJob, error: unknown): void {
	job.error = error instanceof Error ? error.message : String(error);
	job.status = job.controller.signal.aborted ? "cancelled" : "failed";
	job.finishedAt = Date.now();
}

export function cancelBackgroundJob(id: string): boolean {
	const job = jobs.get(id);
	if (!job || job.status !== "running") return false;
	job.controller.abort();
	return true;
}

export function cancelAllBackgroundJobs(): void {
	for (const job of jobs.values()) {
		if (job.status === "running") job.controller.abort();
	}
}

export function clearBackgroundJobsForTests(): void {
	for (const job of jobs.values()) job.controller.abort();
	jobs.clear();
}
