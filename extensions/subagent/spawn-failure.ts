/**
 * 子进程启动失败的诊断。
 *
 * `resolvePiInvocation` 会先确认 Pi 入口；都无法解析时回退到 PATH 里的 `pi`，
 * 一旦找不到或不可执行，spawn 只会给一个裸 error 事件。这里把它转成可行动
 * 的诊断文本，只包含命令名与系统错误码，不打印堆栈或任意系统路径。
 */

import * as fs from "node:fs";

/** 把 spawn 失败转成可行动的诊断；command 是实际尝试启动的命令。 */
export function describeSpawnFailure(error: unknown, command: string, cwd?: string): string {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	if (code === "ENOENT") {
		if (cwd && !fs.existsSync(cwd)) {
			return "工作目录不存在或不可访问（ENOENT）：请检查 cwd 配置。";
		}
		return `找不到可执行文件 ${command}：请确认 pi 已在 PATH 中，或用 PI_SUBAGENT_CLI 指定入口。`;
	}
	if (code === "EACCES") {
		return `可执行文件 ${command} 没有执行权限。`;
	}
	const message = (error as Error | undefined)?.message;
	return `无法启动 ${command}：${typeof message === "string" && message.length > 0 ? message : "未知错误"}`;
}
