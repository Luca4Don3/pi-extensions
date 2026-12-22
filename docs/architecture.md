# Subagent 架构

本文说明 subagent 扩展的模块职责、调用链与权限边界；用户配置见 [README](../README.md)。

## 调用链

```text
pi 工具调用
  → executeSubagent（execute.ts）
      参数校验、agent 发现、模型/预算/作用域校验、single/parallel/chain 调度
  → runSingleAgent（runner.ts）
      写锁 / worktree 包装 → 启动 pi 子进程 → 解析 JSON 事件
      → 空输出、JSON 契约、验收命令、artifact 落盘、审计
  → 返回压缩摘要与工具详情
```

`/subagent-doctor` 走独立路径：发现 agent、检查定义与模型、汇总并发/嵌套/落盘/worktree/环境状态。`/subagent-audit [days]` 汇总最近 N 天的审计记录与按天趋势。

## 模块职责

| 模块 | 职责 |
|---|---|
| `index.ts` | 注册工具与命令，公共导出 |
| `execute.ts` | 单/并行/链调度、参数校验、预算与作用域 |
| `runner.ts` | 子进程启动、超时、进度节流、验收、落盘、审计 |
| `live-status.ts` | 父会话实时状态流（节流同步后台/live 子代理阶段、工具与预览至 `setStatus`/`setWidget`） |
| `render.ts` | `renderCall` / `renderResult` |
| `commands.ts` | `/subagent-doctor`、`/subagent-audit` |
| `params.ts` | 工具参数 schema 与类型 |
| `types.ts` | `SingleResult`、`FailureKind`、`RunControls` 等 |
| `default-reads.ts` | agent 预读文件与大小限制 |
| `format.ts` | 输出压缩、格式化、artifact/worktree 提示 |
| `env.ts` | 深度、白名单、信任环境变量 |
| `pi-cli.ts` | Pi 入口识别、子进程命令与 live CLI 解析 |
| `skill-paths.ts` | 技能名称/路径解析与 fail-closed 校验 |
| `handback.ts` | handback 参数校验、消息提取与完成契约提示 |
| `team.ts` | Agent Teams 成员表构造、同级消息路由/广播与团队视图格式化 |
| `limiter.ts` | 共享池与 per-agent 并发池 |
| `write-lock.ts` | 进程内 + 跨进程写锁 |
| `worktree.ts` | opt-in git worktree 隔离 |
| `acceptance.ts` | 验收命令执行 |
| `artifact.ts` | 结果落盘、审计轮转、清理 |
| `budget.ts` | 单次调用成本/用量预算 |
| `chain.ts` | 链式占位符与校验 |
| `doctor.ts` | 诊断报告格式化、worktree 残留统计 |
| `audit-report.ts` | 审计读取、聚合与报告 |
| `lint.ts` | agent 静态检查 |
| `model-check.ts` | 模型存在性/歧义校验 |
| `model-scope.ts` | 模型作用域 |
| `agents.ts` | agent 发现（builtin → user → project）与 frontmatter 解析 |
| `agents/` | 内置角色定义 |
| `model-config.ts` | 模型与思考等级解析 |
| `concurrency.ts` | limiter 基础与空闲清理 |
| `output-buffer.ts` | 输出缓冲与去重 |
| `process-lifecycle.ts` | 子进程退出、信号与排空 |
| `spawn-failure.ts` | 启动失败诊断 |
| `usage.ts` | 用量统计与记录 |
| `message-output.ts` | 结果提取 |

## 权限边界

**模型可控**：`agent`、`agentTags`、`task`、`tasks`、`chain`、`agentScope`、`model`、`thinking`、`codemode`、`forkTurns`、`background`、`live`、`team`、`taskId`、`maxTurns`、`timeoutMs`、`chainTimeoutMs`、`worktree`、`acceptance`、`maxOutputChars`、`maxPreviousChars`、`cwd`、`confirmProjectAgents`。

**只能由宿主或 agent 文件决定**（内置角色可被同名 user/project 覆盖）：

- `verify`、`verifyTimeoutMs`：验收命令（项目 agent 受信任确认保护）
- `writes`、`worktree`、`codemode`、`forkTurns`、`maxConcurrency`、`tools`、`unsetEnv`、`inheritContextFiles`、`skills`、`extensions`、`handback`、`output`、`allowed_subagents`
- 环境变量：trust、并发、嵌套深度、模型作用域、成本/token 预算、审计开关、artifact 目录

`acceptance: false` 是模型可控参数，但只有宿主设置 `PI_SUBAGENT_ALLOW_SKIP_ACCEPTANCE=true` 时才生效。

## 并发与锁

1. **per-agent limiter**：同一 agent 的 `maxConcurrency`
2. **共享 limiter**：`PI_SUBAGENT_MAX_CONCURRENCY`，默认 4
3. **写锁**：只读任务不取；写任务在同一仓库内串行，进程内 limiter + 跨进程文件锁。写任务按 `tools` 含 `edit`/`write` 推断，`bash` 写操作不参与推断，需要显式 `writes: true`。本机存活进程的锁不会因持锁时间长被抢；仅 PID 不存在或跨主机超时清理
4. **worktree**：独立工作树，跳过写锁；派发时自动清理已退出进程留下的 clean 残留，dirty 保留
5. **codemode**：不从父会话继承；agent 或调用参数显式启用才加入。未启用时用 `--exclude-tools codemode` 覆盖 settings；MCP 使用 codemode exposure 时仍会自动激活，需在 `mcp.json` 设 `autoEnableCodemode: false` 才能严格关闭
6. **forkTurns**：派发时从当前分支取 user/assistant 文本快照，最多 12 KiB；不包含 system prompt、工具结果或工具调用
7. **后台任务**：`background: true` 立即返回 jobId；job 元数据与子 session 落盘，重启后旧 running 标记 interrupted；`taskId` 可续聊；session_shutdown 等待收尾；支持 single
8. **live RPC**：`background + live` 使用 `pi --mode rpc` 长连接；写锁/verify/JSON 按轮执行；`send` 运行中 steer；worktree 在 close/退出时提交并清理
9. **线程图**：job 记录 `rootJobId`/`depth`/`path`/`resumedFromJobId`；`graph` 输出完整图
10. **双向 mailbox 与 Agent Teams**：文件邮箱保存在 job 目录，`subagent-message`/`subagent-inbox` 与父代理 `inbox`/`wait_agent` 互通，单 job 最多保留 200 条；传入 `team` + `background: true` 时支持 single/live 或 `parallel` 批量拉起团队，自动向每个成员注入同级成员表（sibling roster），支持同团队按角色名/jobId 点对点通信、`to: "team"` 成员广播、`subagent-jobs action: "team"` 团队视图与父代理按 `team` 广播
11. **任务树 UI 与实时状态流**：`/subagent-jobs` 与 `tree` 展示层级、实时进度和 handback；运行中的后台/live 子代理通过 `live-status.ts` 节流同步到父会话 `setStatus`/`setWidget`，全部结束或 `session_shutdown` 时自动清除
12. **Magpie 默认**：默认关闭，`PI_SUBAGENT_MAGPIE_ROUTING=true` 时读取 Pi settings / 远端 Magpie 配置；本地 registry 缺失路由组时查询远端 `/v1/models`（30 秒缓存）
13. **分类器 tripwire**：`inputClassifier` 在 spawn 前调用 decision model，失败/命中阈值 fail closed；用量计入预算
14. **HITL**：`requiresApproval` 在 spawn 前通过宿主 UI 确认

获取顺序：写锁 → per-agent → 共享池。排队期间取消会立即退出。

## 任务生命周期

1. 发现 agent（builtin → user → project，后者覆盖前者），校验名称与定义
2. 解析模型、思考等级、超时（调用参数 > agent > 默认）
3. 校验模型作用域、模型存在性、预算
4. 获取写锁，或创建 worktree
5. 启动 `pi --mode json` 子进程，任务经 stdin 传入
6. 预读 defaultReads 并注入系统提示；解析事件流，进度最多 10 次/秒
7. 空输出、`output: json`、验收命令
8. 大输出落盘，追加审计记录
9. worktree 提交到分支或清理
10. 返回摘要、详情与失败分类

## 失败分类

`spawn`、`timeout`、`aborted`、`empty`、`model`、`output`、`runtime`、`acceptance`、`budget`、`schema`、`turns`、`handback`。

失败分类写入结果详情，并在错误文本与并行摘要中展示。

## 测试

离线测试不调用模型，使用 fake 子进程、真实 git 与 shell 命令。CI 在 Node 22/23/24 上执行 `npm run typecheck` 与 `npm test`。

如需在发版前执行真实模型 E2E 冒烟（默认跳过、不消耗 CI 费用），可手动运行 `PI_SUBAGENT_E2E=1 npm run test:e2e`（支持 `PI_SUBAGENT_E2E_MODEL` 指定低成本模型）。
