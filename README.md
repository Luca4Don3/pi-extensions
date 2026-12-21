# Pi Extensions

[![CI](https://github.com/Luca4Don3/pi-extensions/actions/workflows/ci.yml/badge.svg)](https://github.com/Luca4Don3/pi-extensions/actions/workflows/ci.yml)

[Pi](https://pi.dev) 扩展集合：一个仓库统一管理，一次安装、按需启用、统一更新。

## 包含的扩展

每个插件目录都是**完整独立的 Pi 包**（自带 `package.json`），可以单独安装：

| 插件 | 目录 | 安装 | 作用 |
| --- | --- | --- | --- |
| Subagent | `extensions/subagent/` | `pi install ~/pi-extensions/extensions/subagent` | 独立上下文子 agent：single / parallel / chain、后台任务、可恢复会话、codemode、worktree、审计 |
| Chinese Prompt | `extensions/chinese-prompt/` | `pi install ~/pi-extensions/extensions/chinese-prompt` | 注入中文强约束 system prompt，推理与输出全程简体中文 |
| Net Doctor | `extensions/net-doctor/` | `pi install ~/pi-extensions/extensions/net-doctor` | 按 host 施加链路策略（直连 IPv4 / 代理），并提供 `/net-doctor` 只读诊断对照表 |

## 仓库结构

```text
pi-extensions/
├── extensions/
│   ├── subagent/
│   │   ├── index.ts              # 工具入口与公共导出
│   │   ├── execute.ts            # 单/并行/链调度
│   │   ├── runner.ts             # 子进程启动、超时、落盘、审计
│   │   ├── render.ts             # TUI 渲染
│   │   ├── commands.ts           # /subagent-doctor、/subagent-audit
│   │   ├── params.ts             # 工具参数 schema
│   │   ├── types.ts              # 共享类型
│   │   ├── constants.ts          # 固定上限
│   │   ├── format.ts             # 压缩与格式化
│   │   ├── env.ts                # 深度/白名单/信任环境变量
│   │   ├── pi-cli.ts             # Pi 入口识别与子进程命令解析
│   │   ├── skill-paths.ts        # 技能名称/路径解析
│   │   ├── handback.ts           # handback 完成契约与消息提取
│   │   ├── limiter.ts            # 共享与 per-agent 并发池
│   │   ├── write-lock.ts         # 跨进程写锁
│   │   ├── worktree.ts           # opt-in worktree
│   │   ├── acceptance.ts         # 验收命令
│   │   ├── artifact.ts           # 落盘、审计与清理
│   │   ├── budget.ts             # 成本/用量预算
│   │   ├── chain.ts              # 链式占位符
│   │   ├── doctor.ts             # 诊断报告
│   │   ├── lint.ts               # agent 静态检查
│   │   ├── model-check.ts        # 模型存在性
│   │   ├── model-scope.ts        # 模型作用域
│   │   ├── audit-report.ts        # 审计聚合
│   │   ├── agents.ts             # agent 发现
│   │   ├── model-config.ts       # 模型与思考等级
│   │   ├── concurrency.ts        # limiter 基础
│   │   ├── output-buffer.ts      # 输出缓冲与去重
│   │   ├── process-lifecycle.ts  # 子进程生命周期
│   │   ├── spawn-failure.ts      # 启动失败诊断
│   │   ├── usage.ts              # 用量统计
│   │   ├── message-output.ts     # 结果提取
│   │   ├── parent-context.ts     # forkTurns 父会话快照
│   │   ├── background.ts         # 后台 job 注册表与持久化
│   │   ├── background-tool.ts    # subagent-jobs 工具
│   │   ├── default-reads.ts      # defaultReads 预读
│   │   ├── output-schema.ts      # outputSchema 校验
│   │   ├── agents/               # 内置角色定义
│   │   ├── examples/agents/      # 可复制的自定义示例
│   │   └── tests/                # 离线测试
│   ├── chinese-prompt/
│   │   ├── index.ts
│   │   └── package.json
│   ├── net-doctor/
│   │   ├── index.ts              # 命令入口 + 策略安装
│   │   ├── hosts.ts              # 厂商链路注册表（数据）
│   │   ├── dispatchers.ts        # 按模式创建 undici agent
│   │   ├── router.ts             # 按 host 注入 dispatcher
│   │   ├── transport.ts          # Pi 宿主依赖解析与共享路由注册
│   │   ├── probe.ts              # 只读测量
│   │   ├── report.ts             # 对照表与结论
│   │   ├── config.ts             # 策略覆盖持久化
│   │   ├── package.json
│   │   └── tests/                # 离线测试
├── .github/workflows/ci.yml
├── tsconfig.json
├── package.json                  # 根 manifest：pi.extensions 声明所有插件入口
├── LICENSE
└── README.md
```

`package.json` 用 glob 声明入口，新增插件通常不需要改它：

```json
{
  "pi": {
    "extensions": ["extensions/*/index.ts"]
  }
}
```

## 设计原则

- 一个 GitHub 仓库集中收录所有自研 Pi Extension
- 每个插件保留独立目录与 `package.json`，可单独安装
- 不发布 npm 包，不开发自定义安装器，不修改 Pi 核心
- 安装、更新、卸载全部交给 Pi 原生包管理器
- 优先按需安装，同时兼容整仓 Git 安装

已知限制：在不使用 npm、不拆分 Git 仓库、不开发安装器的前提下，Pi 原生不支持「用一条 GitHub 子目录地址只下载并安装指定插件」。按目录安装需要用本地路径源（方式一）。

### 与上游 pi-subagents 共存

本插件与上游 [`pi-subagents`](https://github.com/nicobailon/pi-subagents) 都注册 `subagent` 工具。同时安装时结果可能取决于加载顺序。

扩展启动会检测：

- Pi `settings.json` / 项目 `.pi/settings.json` 的 `packages`
- `~/.pi/agent/extensions/subagent/package.json`
- `~/.pi/agent/npm/node_modules/pi-subagents/package.json`

检测到上游时只发出 warning，不擅自禁用任何一方；请只保留一个实现。

## 安装与启用

这个仓库是**插件集合**，不是一个「装上就全用」的单一扩展。设计上仓库只是「存放位置 + 分发渠道」，**每个插件目录都是完整的独立包**，按需单独安装。

当前仓库包含 3 个插件，用 git 源整仓安装会加载全部插件，再用 `pi config` 或过滤列表按需启用：

```bash
pi install git:github.com/Luca4Don3/pi-extensions
```

如果只想装其中几个，用方式一（按目录）或方式二（过滤）。

Pi 的 git 源在源码层面把 `packageRoot` 固定为 clone 目录（`package-manager.js`：`metadata.packageRoot = installedPath`），所以 `pi install git:...` 只能按**仓库**粒度安装；要按**目录**粒度安装，用下面的本地路径源。

### 方式一：克隆后按目录独立安装

```bash
git clone https://github.com/Luca4Don3/pi-extensions ~/pi-extensions

# 只安装需要的插件，每个都是独立的包条目
pi install ~/pi-extensions/extensions/subagent
```

这样 `pi list` / `pi remove` / `pi config` 都以单个插件为粒度，互不影响：

```bash
pi list
# User packages:
#   ~/pi-extensions/extensions/subagent

pi remove ~/pi-extensions/extensions/subagent
```

更新只需要拉取仓库：

```bash
git -C ~/pi-extensions pull
```

本地路径包是「直接读解析后的路径、不复制文件」，所以 `git pull` 后下次启动 Pi 就是新版本，**不需要重新安装**。

### 方式二：整仓安装 + 过滤启用

如果不想自己 clone，也可以用 git 源整仓安装，再用过滤列表决定加载哪些插件：

```bash
pi install git:github.com/Luca4Don3/pi-extensions
```

然后把 `settings.json` 写成对象形式，只列出要启用的插件入口：

```json
{
  "packages": [
    {
      "source": "git:github.com/Luca4Don3/pi-extensions",
      "extensions": [
        "extensions/subagent/index.ts",
        "extensions/net-doctor/index.ts"
      ]
    }
  ]
}
```

写成字符串形式会加载 manifest 声明的**全部**插件（当前为 subagent、chinese-prompt、net-doctor），集合会越来越大，建议一律用对象形式。

```bash
pi update git:github.com/Luca4Don3/pi-extensions
```

`extensions` 数组支持 glob 与排除，例如 `["extensions/*/index.ts", "!extensions/legacy/index.ts"]`；`[]` 表示一个都不加载，`+path` / `-path` 用于精确包含或排除。

### 方式三：单次试跑（不写入任何配置）

```bash
pi -e ~/pi-extensions/extensions/subagent/index.ts
```

## 需要理解的两件事

**查找插件**：直接在 GitHub 仓库里浏览，每个插件一个独立目录。

**启用插件**：Pi **不会**自动阅读仓库并智能挑选插件。它只加载你通过 `settings.json` 启用的扩展。至于什么时候调用 `subagent` 这类工具，由模型根据工具描述和任务自行决定。

## 新增一个插件

1. 创建 `extensions/<name>/index.ts`，默认导出一个接收 `ExtensionAPI` 的工厂函数
2. 创建 `extensions/<name>/package.json`，声明 `pi.extensions: ["./index.ts"]`，让该插件可被单独安装（方式二）
3. 在 `extensions/<name>/tests/` 下补离线测试
4. 根 `package.json` 的 `pi.extensions` 已用 glob（`extensions/*/index.ts`），通常无需改动
5. 提交并推送；本地执行 `pi update` 拉取，再在 `settings.json` 的过滤列表里按需启用

## 版本与兼容性

版本号采用 Linux 式 `主版本.次版本.补丁版本`，不再使用 `-beta.N` 后缀：

- **次版本**（MINOR）递增表示新增功能，补丁号归零（如 `0.8.0 → 0.9.0`）；一次功能发布会同时递增根包与受影响子包的次版本号。
- **补丁版本**（PATCH）只用于修复，同一稳定线内的修复不引入新功能（如 `0.9.1`）。
- **主版本**（MAJOR）只在存在不兼容变更时递增；`0.x` 阶段仍可能调整内部接口，但对外工具参数保持稳定。
- 发布候选版使用 `-rc.N`（如 `0.9.0-rc.1`），不再使用 `-beta.N`。
- 根 `package.json` 的版本是集合版本，与各子包版本相互独立：根版本表示仓库整体发布，子包版本记录各插件自身的变更。具体版本号以各目录的 `package.json` 为准。
- `subagent` 自 `1.0.0` 起视为稳定基线：工具参数、agent frontmatter 字段与环境变量保持向后兼容；破坏性变更需要 `2.0.0`。`2.0.0` 收紧了 codemode 继承：父会话启用的 codemode 不再隐式传入子代理，需要角色或调用显式启用。根包仍按集合版本以 `0.x` 演进。

最低支持 Pi 1.1.0，CI 使用最新稳定版（`@latest`）。Node 侧要求 `>=22.19.0`（pi 1.4.0 的 engines 下限），因此 Node 20 / 21 不在支持范围，Node 22 / 24 为 LTS，Node 23 仅作非 LTS 回归。

已在 Pi 1.10.0（2026-12-12 发布）上验证：类型检查与全部单元测试通过。1.10.0 的破坏性变更只涉及 codemode 的 `reachesTools`（延迟注册的工具不再列入可达工具），本仓库扩展都同步注册工具、未使用该接口，因此不受影响。`pi.appendUsage()`（1.8.0+）、`RpcClient`、`getPackageDir()` 等所用接口保持兼容；1.10.0 对 `before_agent_start` 系统提示的模型归属修复对 `chinese-prompt` 是正向修正。

---

# Subagent

把任务委派给独立上下文的子 agent，避免主上下文被大量探索和试错污染。

## 工作方式

模块职责与调用链见 [docs/architecture.md](docs/architecture.md)。

每次调用会 **spawn 一个独立的 `pi` 进程**（`--mode json -p --no-skills --no-prompt-templates`）。普通任务使用 `--no-session`；`background` / `taskId` 续聊使用持久 session（`--session-id` + `--session-dir`）。任务文本经 stdin 传入而不是命令行参数，避免超长任务触发系统参数长度上限，也不会出现在进程列表里。解析其 JSON 事件流后，把子 agent 的输出压缩后回传主上下文。子 agent 的中间过程不会进入你的上下文。

## 特性总览

| 分类 | 能力 |
| --- | --- |
| 执行 | `single`、`parallel`（最多 8）、`chain`（`{previous}` / `{steps.id}`）、`background`、`taskId` 续聊、父子 job 层级、live RPC |
| 选择 | 按 `agent` 或 `agentTags`；`user` / `project` / `both`；内置、用户、项目同优先级覆盖 |
| 上下文 | `forkTurns`、`defaultReads`、`gitStatus`、`inheritContextFiles`、`skills`、`extensions`、`cwd` |
| 模型 | `model`、`:thinking` 后缀、`thinking`、模型作用域、Magpie 子代理默认（opt-in）、启动前存在性校验、`appendUsage` 用量上报 |
| 工具与权限 | `tools`、`disallowedTools`、`codemode` 显式启用、`writes`、`allowed_subagents`、嵌套深度、项目 agent 确认 |
| 可靠性 | 超时、整链时限、`maxTurns`、空回答判失败、`failureKind`、输入护栏、HITL 审批、分类器 tripwire、输出上限、JSON / `outputSchema`、`handback` 完成契约、`verify` 验收 |
| 隔离 | 同仓库写锁 + 跨进程锁、opt-in worktree、`unsetEnv`、路径与 symlink 防护 |
| 观测与运维 | audit、artifact、`/subagent-doctor`、`/subagent-audit`、`subagent-jobs`、`/subagent-jobs` 任务树、双向 mailbox、Supervisor Q&A、进度节流 |
| 成本 | `PI_SUBAGENT_MAX_COST_USD`、`PI_SUBAGENT_MAX_TOKENS` |

三种前台模式：

| 模式 | 参数 | 说明 |
| --- | --- | --- |
| single | `agent` + `task` | 单个子 agent |
| parallel | `tasks[]` | 最多 8 个任务，受共享并发池限制 |
| chain | `chain[]` | 顺序执行，用 `{previous}` 注入上一步的压缩输出 |

`background: true` 是 single 的后台变体；`taskId` 复用已有后台子会话。
```json
{ "agent": "scout", "task": "定位 subagent 的 agent 发现逻辑" }
```

以下角色名（`scout` / `coder` 等）仅为示例，实际名称取决于你在 agent 目录中的定义。

```json
{ "chain": [
  { "agent": "scout", "task": "定位相关代码" },
  { "agent": "coder", "task": "按上一步结论修改：{previous}" }
] }
```

其它参数：`agentScope`（`user` / `project` / `both`）、`confirmProjectAgents`、`agentTags`（single 顶层或每个 task/chain 步骤按能力标签选择）、`maxOutputChars`、`maxPreviousChars`、`timeoutMs`、`chainTimeoutMs`、`maxTurns`、`codemode`、`forkTurns`、`background`、`taskId`、`worktree`、`cwd`、`model`、`thinking`。`codemode` / `forkTurns` 可放在 single 顶层或每个 task/chain 步骤，覆盖 agent 默认值。chain 的每个步骤可设置 `id`，后续步骤用 `{steps.id}` 引用该步输出，不受 `{previous}` 只能取上一步的限制。

完整调用参数：

| 参数 | 适用 | 说明 |
| --- | --- | --- |
| `agent` | single | 单个 agent 名称；与 `agentTags` 互斥 |
| `agentTags` | single / task / chain | 能力标签，全部匹配且唯一；与 `agent` 互斥 |
| `task` | single | 任务文本；`taskId` 续聊时必填 |
| `tasks[]` | parallel | 每项含 `agent` / `agentTags` + `task`，可带 `cwd`、`thinking`、`codemode`、`forkTurns` |
| `chain[]` | chain | 顺序步骤，支持 `{previous}`、`{steps.id}`、`id` 及 per-step 参数 |
| `agentScope` | 全部 | `user`（默认）/ `project` / `both` |
| `confirmProjectAgents` | 全部 | 跳过项目 agent 确认的请求；只有宿主环境变量授权才生效 |
| `maxOutputChars` | 全部 | 回传主上下文上限，200–12000 |
| `maxPreviousChars` | chain | 传给下一步的上一步输出上限 |
| `timeoutMs` | 全部 | 单任务超时，1 秒–60 分钟 |
| `chainTimeoutMs` | chain | 整链总时限，1 秒–4 小时 |
| `maxTurns` | 全部 | assistant 轮次上限；agent 默认 + 调用覆盖 |
| `codemode` | single / task / chain | 本次是否启用 codemode；不继承父会话 |
| `forkTurns` | single / task / chain | 带最近 N 个用户轮次或（agent 配置）`all` 的父会话上下文 |
| `background` | single | 后台启动，立即返回 `jobId` |
| `live` | single + background | 使用 RPC 长连接；支持写锁、verify、JSON 契约和 worktree 收尾 |
| `taskId` | single | 恢复后台 job 的子会话；需同时提供 `task` |
| `worktree` | single / parallel | 在临时 git worktree 运行；chain 拒绝 |
| `cwd` | single / task / chain | 工作目录；续聊默认使用原 job cwd |
| `model` | 全部 | `provider/id`，可带 `:thinking` 后缀 |
| `thinking` | 全部 | 单任务思考等级，受主会话上限封顶 |
| `acceptance` | 全部 | 是否运行 agent 的 `verify`；`false` 需宿主授权 |

`subagent-jobs` 参数：

| 参数 | 说明 |
| --- | --- |
| `action` | `list` / `tree` / `graph` / `status` / `wait` / `cancel` / `interrupt` / `send` / `message` / `inbox` / `wait_agent` / `close` / `reply` |
| `jobId` | `status` / `wait` / `cancel` / `interrupt` / `send` / `message` / `inbox` / `wait_agent` / `close` / `reply` 必填 |
| `task` | `send` 必填；当前 run 完成后继续执行 |
| `text` | `message` / `reply` 必填；写入目标 job 的 mailbox |
| `replyTo` | `reply` 必填；子代理提问通知里的 `questionId` |
| `fromJobId` | `message` / `wait_agent` 可选；记录或筛选消息来源 |
| `afterTs` | `inbox` / `wait_agent` 可选；只返回此时间戳之后的消息 |
| `timeoutMs` | `wait` / `wait_agent` 超时，默认 5 分钟，100 ms–10 分钟 |

Magpie 适配（可选）：读取 Pi `settings.json` 中的 `subagents` 配置（与 Magpie / pi-subagents 使用同一字段）：

```json
{
  "subagents": {
    "defaultModel": "group/fast",
    "defaultProvider": "magpie",
    "defaultThinking": "low",
    "agentOverrides": {
      "reviewer": { "model": "magpie/group/review", "thinking": "high" }
    },
    "agentOverridesByProvider": {
      "magpie": {
        "scout": { "model": "magpie/group/scan", "thinking": "medium" }
      }
    }
  }
}
```

- **默认关闭**；设置 `PI_SUBAGENT_MAGPIE_ROUTING=true` 后才读取
- 只作为**回退默认值**，不写回配置
- 优先级：调用参数 `model/thinking` > agent 显式 `model` > 当前 provider 的 `agentOverridesByProvider` > `agentOverrides` > `defaultModel/defaultThinking` > 父会话模型
- `defaultProvider` 只补全不含 `/` 的裸模型名
- `agentOverridesByProvider` 按父会话当前 provider 生效，provider 内字段覆盖普通 `agentOverrides`
- `agent.model: inherit` 跳过 Magpie 默认，明确继承父会话
- 路由组需要已被 Magpie 暴露到 Pi 的 `models.json`，否则启动前模型校验会拒绝
- 没有 `subagents` 配置时行为完全不变

远端 Magpie：

- 支持 `MAGPIE_BASE_URL` + `MAGPIE_API_KEY`
- 支持 `~/.pi/agent/magpie.json` 的 `baseUrl` / `apiKey`
- 支持 Pi `/login magpie` 保存到 `auth.json` 的 `env.MAGPIE_BASE_URL` 与 key
- 支持 Pi `models.json` 里 `magpie` provider 的 `baseUrl` / `apiKey`
- 本地模型 registry 缺少 `magpie/...` 路由组时，会用 1.5 秒超时查询远端 `/v1/models` 再校验；结果缓存 30 秒
- 远端配置同样只在 `PI_SUBAGENT_MAGPIE_ROUTING=true` 时使用

`model` 接受 `provider/id`，可带 `:thinking` 后缀，用于覆盖本次调用的模型；`thinking` 按任务指定思考等级，优先于模型后缀。两者都可以放在 single 顶层、`tasks[]` 或 `chain[]` 的每一项里。省略时继承主会话模型，思考等级按角色取保守默认（侦查 `low`，其他 `medium`），且任何取值都不得超过主会话当前等级；越界会在启动子进程前显式失败，不会等到链式执行中途才报错。

项目级定义默认需要确认；无交互界面且未获宿主授权时拒绝执行请求中的项目级定义，用户级定义不受影响。

信任边界：`confirmProjectAgents=false` 是**模型可控的工具参数**，只表示“本次调用请求跳过确认”，本身不构成可信授权，也不会建立任何持久信任或白名单。真正跳过项目级确认只能由宿主环境变量授权：

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `PI_SUBAGENT_TRUST_PROJECT_AGENTS` | 未设置 | 只接受严格的 `true` / `false`（首尾空白允许），非法值在工具执行开始显式报错且不回显原值。只有显式为 `true` 时，模型传 `confirmProjectAgents:false` 才真正跳过确认 |

未设置或为 `false` 时，模型即使传 `confirmProjectAgents:false` 也按需确认：有 UI 时询问，无 UI 时拒绝，不会被静默放行。模型传 `true` 或省略时行为不变（有 UI 询问、无 UI 拒绝）。

授权值校验发生在启动任何子进程之前，因此“参数模式错误 + 授权值非法”同时出现时会先报配置错误；调用方应先修正环境变量。

执行期固定上限：标准输出单行 1 MiB、标准错误尾部 64 KiB、消息缓存 256 条且总计 2 MiB、工具去重标识 1024 个且单个不超过 4 KiB。缓存淘汰会在结果详情中标记；单行或去重超限会停止进程并明确失败，用量可能不完整。正常退出码为零才视为成功；信号退出记录信号并判为失败。进程退出后只允许排空管道 1 秒，逾期关闭本地管道并报告输出不完整，不将其视为成功。

轮次上限：长检索或多工具任务可设置 `maxTurns`（调用参数或 agent frontmatter）。超过后终止子代理，返回 `failureKind: "turns"`，已产生的输出与用量保留。默认不限制；建议给检索类角色设置 60–100。

超时与空回答：每次调用默认 30 分钟超时，可用 `timeoutMs` 覆盖（范围 1 秒到 60 分钟，所有模式共用）；chain 另有一条整链总时限，默认 60 分钟，可用 `chainTimeoutMs` 覆盖（范围 1 秒到 4 小时），每步实际超时取两者较小值。超时会依次发送 SIGTERM/SIGKILL，并以退出码 124、`stopReason: "timeout"` 判为失败。子进程正常退出但没有任何文本输出时同样判为失败（`stopReason: "empty"`），避免空回答被当成完成；只有思考块或工具调用的回答不算输出。

并发与结果落盘：所有 subagent 调用共享一个进程级 FIFO 并发池，默认 4 个名额，可用 `PI_SUBAGENT_MAX_CONCURRENCY` 调整（1–16，未设置或非法值回退默认）。多个 parallel 批次同时发起时，超出名额的任务排队，不会无限拉起子进程。单条结果超过 20 KiB 时，完整输出会写入系统临时目录下的 `pi-subagent-outputs/<session-id>/`，模型只接收截断摘要与文件路径；成功与失败结果都会落盘，文件头部记录 `status`。文件上限 1 MiB，超出部分截断并标记。落盘失败不影响任务结果。扩展启动时会清理超过 `PI_SUBAGENT_ARTIFACT_MAX_AGE_DAYS`（默认 7）天的旧文件并删除变空的会话目录；落盘根目录可用 `PI_SUBAGENT_ARTIFACT_DIR` 覆盖。每次任务结束还会向同一会话目录的 `runs.jsonl` 追加一行审计记录（agent、task、exitCode、failureKind、tokens、cost、duration、artifactPath、maxTurns、worktreeBranch、acceptance、structured）；文件超过 1 MiB 时轮转为 `runs.1.jsonl`；设置 `PI_SUBAGENT_AUDIT=off` 可关闭审计。task 只保留前 200 字符，可能包含敏感信息；文件权限为 0600，但不要依赖它隔离秘密。

进度更新：每个子代理的流式进度最多 10 次/秒；首次立即发送，中间更新合并，完成、失败或取消时强制刷新最终状态，避免快速事件流放大 TUI 重渲染。

并行写入：只读任务可以并行；写任务（`writes: true`，或 `tools` 含 `edit`/`write`，或未声明 `tools`）在同一仓库内串行，避免互相覆盖、git 索引锁与测试干扰。仓库键向上查找最近的 `.git`，子目录共用同一把锁；只读角色应显式声明不含 `edit`/`write` 的 `tools`，或写 `writes: false`。写锁同时覆盖同一台机器上的多个 Pi 进程：锁文件位于系统临时目录的 `pi-subagent-locks/`，本机按 PID 判断存活进程，跨主机或损坏文件按 30 分钟超时清理 stale 锁。写任务排队时工具状态显示「等待写锁：同仓库写任务串行」，避免看起来卡住。不同机器之间不做协调，需要跨机器隔离时使用独立 clone 或 worktree。

注意：写任务推断只看 `tools` 是否含 `edit`/`write`；`bash` 也能写文件（重定向、`sed -i` 等），但不会被识别为写任务。只读角色若保留 `bash`，需要显式 `writes: true` 才能让写锁覆盖，或避免用 `bash` 做写操作。

worktree 隔离：调用参数 `worktree: true` 或 agent frontmatter `worktree: true` 时，子代理在临时 git worktree 中运行，主工作区不变。完成后若有改动，自动提交到 `pi-agent-*` 分支，结果返回分支名与 `git merge` 命令；无改动则直接清理。仅支持 single/parallel：chain 会直接拒绝，因为每个步骤使用独立工作树，前一步改动不会进入下一步。worktree 不包含未跟踪文件和 `node_modules`，依赖需要自行安装；失败或取消时未提交的改动会丢弃，收尾失败会保留工作树路径。派发 worktree 任务时会自动清理已退出进程留下的干净工作树；dirty 工作树会保留，需人工检查。非 git 目录会直接报错。

嵌套限制：子代理进程通过 `PI_SUBAGENT_DEPTH` 记录层级，主会话为 0；默认最多 2 层，可用 `PI_SUBAGENT_MAX_DEPTH` 调整（0 表示不限制）。达到上限时会在启动任何子进程前拒绝。agent frontmatter 可用 `allowed_subagents`（或 `subagent_agents`）限定它能继续派发哪些角色，未设置表示不限制；白名单只对直接子代生效，不会沿链继承。

模型作用域：宿主可用 `PI_SUBAGENT_ALLOWED_MODELS` 限制子代理可用的模型，格式为逗号分隔的 `provider/id` glob（只 `*` 是通配符，大小写不敏感）；字面量 `inherit` 展开为父会话当前模型。未设置表示不限制。越界模型（包括 `model` 参数覆盖）会在启动子进程前拒绝，模型无法绕过。

启动前校验：调用前用宿主模型 registry 校验解析出的模型。未知模型会列出相近候选；裸 id 在多个 provider 下存在时要求写 `provider/id`；校验失败不会启动子进程。

用量预算：宿主可用 `PI_SUBAGENT_MAX_COST_USD` 与 `PI_SUBAGENT_MAX_TOKENS` 为单次调用设置上限，累计本次调用中各子任务报告的成本与 token。达到上限后，chain 的下一步或 parallel 的后续任务不再启动，返回 `failureKind: "budget"`；已经运行的任务不会被停止。未设置或非法值表示不限制。

环境隔离：子进程默认继承父进程环境。agent frontmatter 可用 `unsetEnv`（逗号分隔）在启动前移除指定变量；代码控制的 `PI_SUBAGENT_DEPTH` / `PI_SUBAGENT_ALLOWED_AGENTS` 不会被覆盖。不要移除模型调用所需的凭据变量，否则子代理无法运行。

失败分类：结果详情的 `failureKind` 区分 `spawn`（无法启动）、`timeout`、`aborted`、`empty`（无文本输出）、`model`（模型返回 error）、`output`（输出超限）、`runtime`（其他异常）、`acceptance`（验收命令未通过）、`budget`（用量预算耗尽）、`schema`（output: json 解析失败）、`turns`（超过最大轮次）、`handback`（未提交或参数非法）。错误文本与并行摘要也会带上分类，便于决定重试、缩小任务还是放弃。

输出结构：`outputSchema` 接受内联 JSON 或 cwd 内相对路径，支持 `type`、`required`、`properties`、`items`、`enum`、`additionalProperties`、长度与数值范围；不符合时标记 `failureKind: "schema"`。`handback` 是完成信号而不是输出格式，与 `outputSchema` 独立；两者都配置时子代理仍需提供合法 JSON 文本，并调用 `handback`。

验收命令：agent frontmatter 可声明 `verify`，子代理正常完成后在相同工作目录执行该命令（默认 5 分钟超时，可用 `verifyTimeoutMs` 调整，最大 15 分钟）。命令只来自 agent 定义，模型无法传入；项目级 agent 的 `verify` 受项目信任确认保护。非 0 退出或超时会把任务判为失败（`failureKind: "acceptance"`），错误文本附带退出码与输出尾部。调用参数 `acceptance: false` 默认无效，只有宿主设置 `PI_SUBAGENT_ALLOW_SKIP_ACCEPTANCE=true` 时才允许跳过。验收命令在父进程环境执行，继承完整环境，不受 agent 的 `unsetEnv` 影响；不要把秘密放进任务文本或验收命令，也不要用验收命令做权限隔离。

诊断命令：在 TUI 中执行：

- `/subagent-doctor`：agent 数量与来源、内置覆盖、标签汇总（重复标签会标记 `agentTags` 歧义）、无标签角色、codemode 状态、forkTurns、并发池、嵌套深度、worktree 残留、落盘统计、子代理与 live 入口来源、静态配置检查
- `subagent-jobs`：查询、等待或取消 `background: true` 启动的后台子代理
- `/subagent-jobs`：在 TUI 中查看后台任务树、父子层级与完成摘要（handback）
- `/subagent-audit [days]`：汇总最近 N 天（默认 7）的调用次数、失败分类、按天趋势、成本/tokens 与最近失败样本

最终摘要、结果详情和链式上下文合并最后一条含文本的助手消息中的全部合法文本块，忽略思考及工具调用块，再按输出长度限制压缩。

并行模式区分两种失败：普通非零退出或模型错误会保留其他独立任务并收集结果，但整体标记失败；启动异常、输出处理异常或更新回调异常会停止派发新任务，取消运行中的任务，并等待进程及资源收尾后才返回。外部取消同样停止派发并等待收尾。已累计用量保留在结果详情中；取消不能保证服务商撤销已开始的模型推理或费用。

用量与成本：每条子 agent 的 assistant 消息都会通过 `pi.appendUsage()` 记入父会话（Pi 1.8.0+），底部状态栏与 `/session` 的 token、成本统计因此包含子 agent 消耗；该记录不进入 LLM 上下文。工具详情里的用量展示保持不变。宿主没有该方法（旧版 Pi）时自动跳过上报，其余行为不变。

## 配置速查

环境变量（宿主级）：

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `PI_SUBAGENT_CLI` | 自动识别 | 子代理使用的 Pi 入口；嵌入宿主或 PATH 中没有 `pi` 时指定。`.js`/`.cjs`/`.mjs` 脚本用当前 Node 执行，其他值作为命令（Windows 建议给脚本或 `.exe` 路径） |
| `PI_SUBAGENT_RPC_CLI` | 自动识别 | live 子代理的 CLI 脚本路径，优先于 `PI_SUBAGENT_CLI` |
| `PI_SUBAGENT_TRUST_PROJECT_AGENTS` | 未设置 | 只接受严格 `true`/`false`；为 `true` 时允许模型跳过项目 agent 确认 |
| `PI_SUBAGENT_MAX_CONCURRENCY` | `4` | 进程级共享并发池，范围 1–16 |
| `PI_SUBAGENT_MAX_DEPTH` | `2` | 最大嵌套深度，`0` 表示不限 |
| `PI_SUBAGENT_DEPTH` | `0` | 当前层级，由插件写入子进程，不建议手动设置 |
| `PI_SUBAGENT_ALLOWED_AGENTS` | 未设置 | 当前层可派发的 agent，由插件写入子进程 |
| `PI_SUBAGENT_ALLOWED_MODELS` | 未设置 | 模型作用域，逗号分隔 `provider/id` glob，支持 `inherit` |
| `PI_SUBAGENT_DISABLE_BUILTINS` | 未设置 | 设为 `true` 时禁用全部内置角色 |
| `PI_SUBAGENT_MAX_COST_USD` | 未设置 | 单次调用的累计成本上限 |
| `PI_SUBAGENT_MAX_TOKENS` | 未设置 | 单次调用的累计 token 上限 |
| `PI_SUBAGENT_ALLOW_SKIP_ACCEPTANCE` | 未设置 | 为 `true` 时允许调用参数 `acceptance: false` 跳过验收 |
| `PI_SUBAGENT_AUDIT` | 开启 | 设为 `off` 时关闭 `runs.jsonl` 审计，artifact 不受影响 |
| `PI_SUBAGENT_ARTIFACT_MAX_AGE_DAYS` | `7` | 结果落盘保留天数，非法值回退默认 |
| `PI_SUBAGENT_ARTIFACT_DIR` | 系统临时目录 | 结果落盘根目录 |
| `PI_SUBAGENT_JOB_DIR` | 系统临时目录 | 后台 job 元数据与子 session 根目录 |
| `PI_SUBAGENT_JOB_ID` | 未设置 | 当前后台 job ID，由插件写入子进程，供嵌套 job 建立父子关系 |
| `PI_SUBAGENT_JOB_MAX_AGE_DAYS` | `7` | 已完成后台 job 的保留天数 |
| `PI_SUBAGENT_MAGPIE_SETTINGS` | 未设置 | 覆盖读取 Magpie 子代理设置的 `settings.json` 路径 |
| `PI_SUBAGENT_MAGPIE_ROUTING` | 关闭 | 设为 `true`/`1` 时启用 Magpie 子代理模型分配（本地/远端） |

agent frontmatter 字段见下一节。

## 配置 agent

子 agent 由 `~/.pi/agent/agents/*.md`（用户级）和 `.pi/agents/*.md`（项目级）定义，frontmatter 支持：

| 字段 | 说明 |
| --- | --- |
| `name` / `description` | 必填，供模型选择 |
| `tools` | 工具白名单；`none` 表示无工具，`inherit` 或省略表示继承宿主默认工具（**不含 codemode**） |
| `allowed_subagents` | 可选，逗号分隔；限定该 agent 能派发的子代理角色 |
| `verify` | 可选；子代理成功后执行的验收命令，在父进程环境执行，失败判任务失败 |
| `verifyTimeoutMs` | 可选；验收命令超时毫秒数，默认 5 分钟，最大 15 分钟 |
| `unsetEnv` | 可选，逗号分隔；仅从子代理进程环境移除，不影响 `verify` 命令 |
| `inheritContextFiles` | 可选；`false` 时不加载项目/全局 `AGENTS.md` |
| `skills` | 可选；`inherit` 继承宿主技能；`none` 或空数组显式不加载；数组元素可以是技能名称（在项目/用户 skills 目录查找）或路径（相对 cwd），也接受逗号分隔字符串；默认不加载，找不到时启动前拒绝 |
| `extensions` | 可选；`none` 禁用扩展（与 `tools` 含 `subagent` 冲突时忽略） |
| `model` | 可选；该 agent 的默认模型，`inherit` 表示父会话模型；调用参数可覆盖 |
| `timeoutMs` | 可选；该 agent 的默认运行超时，调用参数可覆盖 |
| `maxConcurrency` | 可选；同一 agent 的最大并发数，未设置时只受共享池限制 |
| `maxTurns` | 可选；最大 assistant 轮次，超过后终止；未设置表示不限制 |
| `tags` | 可选，逗号分隔；能力标签，供 `agentTags` 选择 |
| `defaultReads` | 可选，逗号分隔；启动时预读的文件（相对 cwd），内容注入系统提示 |
| `writes` | 可选；是否视为写任务；未设置时按 `tools` 含 `edit`/`write` 推断，未声明 `tools` 视为写 |
| `worktree` | 可选；是否在临时 git worktree 中运行 |
| `codemode` | 可选；`true` 默认启用 codemode，省略或 `false` 关闭；不会从父会话继承 |
| `disallowedTools` | 可选；工具黑名单，在 `tools` allow-list 之后移除；继承模式下传给 `--exclude-tools` |
| `gitStatus` | 可选；`true` 时把当前 git status 快照注入系统提示 |
| `handback` | 可选；`true` 时子代理必须在结束前调用 `handback` 工具提交 `summary`/`status`/`artifacts`/`next`；缺失或非法判 `failureKind: "handback"` |
| `maxTaskChars` | 可选；任务输入最大字符数，超过后拒绝启动 |
| `denyTaskPatterns` | 可选；任务输入黑名单（大小写不敏感的纯文本子串） |
| `requiresApproval` | 可选；`true` 时启动前必须由有 UI 的用户确认，无 UI 直接拒绝 |
| `inputClassifier` | 可选；`{ model, question, trueCriteria?, falseCriteria?, threshold? }`，用 decision model 做启动前 tripwire |
| `forkTurns` | 可选；带最近 N 个用户轮次的父会话上下文，或 `all`；省略表示不带 |
| `output` | 可选；`json` 时父进程校验最终输出，解析失败标 `failureKind: "schema"` |
| `outputSchema` | 可选；内联 JSON 或 cwd 相对路径，按 JSON Schema 子集校验输出 |
| `maxOutputChars` / `maxPreviousChars` | 回传主上下文的压缩上限 |

工具集：`tools` 是启动时传给子进程的允许列表，`disallowedTools` 在其后移除工具（支持 inherit 模式）；两者都**不是沙箱**。省略或写 `inherit` 表示继承宿主默认工具（包括扩展工具），但 **codemode 不在此列**：父会话启用了 codemode 不代表子代理会继承。只有以下三种方式会启用 codemode：

1. agent frontmatter `codemode: true`
2. `tools` 显式包含 `codemode`
3. 调用参数 `codemode: true`（single 顶层或每个 task/chain 步骤）

未启用时，runner 会传 `--exclude-tools codemode`，覆盖 `settings.json` 的 `+codemode`。**MCP 是例外**：Pi 的 MCP 扩展在连接使用 `codemode` exposure 的服务器时会自行激活 codemode，`--exclude-tools` 无法阻止；要严格关闭，需要在 `mcp.json` 设置 `"autoEnableCodemode": false`，或在该子代理禁用 MCP。`tools: none` 优先于 `codemode: true`，没有工具时不会启用 codemode。建议按最小权限声明：只读用 `read, grep, find, ls`；需要跑测试再加 `bash`；只有需要改文件的角色才给 `edit, write`。`bash` 仍可执行任意命令，权限边界要靠角色和任务约束。

资源继承：子进程默认读取项目/全局 `AGENTS.md`、加载宿主扩展，但不加载技能。可按 agent 调整：`inheritContextFiles: false` 隔离写给主代理的项目规则，适合纯侦查/分类；`skills: inherit` 让研究型 agent 使用宿主技能；`skills: none` 显式关闭（与默认一致）；`skills: [pdf-tools]` 按名称解析（项目 `.pi/skills`、`.agents/skills` 与用户 skills 目录，递归匹配目录名或 SKILL.md 的 `name`），`skills: [path/to/skill]` 也支持路径（相对 cwd）；找不到时启动前拒绝（与 `--no-skills` 一起使用，显式路径仍会加载）；`extensions: none` 减少启动开销与工具面，但 `tools` 含 `subagent` 时会忽略（否则嵌套不可用）；未声明 `tools` 时仍会禁用扩展，嵌套不可用。

插件内置一组最小角色，作为最低优先级默认值；用户或项目同名定义会覆盖它们。内置定义位于 `extensions/subagent/agents/`，安装后即可使用，无需复制。

| 角色 | 工具链 | 用途 |
| --- | --- | --- |
| `scout` | `read, grep, find, ls, bash` | 只读侦查，定位代码与调用链 |
| `planner` | `read, grep, find, ls` | 只读规划，输出可执行步骤 |
| `worker` | `read, grep, find, ls, bash, edit, write, subagent, subagent-message, subagent-inbox` | 实现修改；可派生 `scout` / `reviewer`；可向父代理回传消息 |
| `reviewer` | `read, grep, find, ls, bash` | 只读审查，可跑测试/查看 diff |
| `oracle` | `read, grep, find, ls, bash` | 行动前第二意见，只读 |
| `researcher` | `web_search, web_fetch, read, grep, find, ls, bash` | 外部资料检索；需要宿主提供 web 工具 |

内置的 `scout` / `reviewer` / `worker` / `researcher` 默认 `codemode: true`；`planner` / `oracle` 默认关闭，可在需要时通过调用参数 `codemode: true` 临时启用。设置 `PI_SUBAGENT_DISABLE_BUILTINS=true` 可整体禁用内置角色。

agent 可用 `defaultReads` 预读 `README.md`、`AGENTS.md` 或项目约定文件；单文件上限 16 KiB、总上限 48 KiB，越界路径会被跳过。

内置角色带有 `recon` / `plan` / `implement` / `review` / `advise` / `research` 等标签；single 顶层或 `tasks[]` / `chain[]` 的每一项都可以传 `agentTags`，要求所有标签匹配且结果唯一；`agentTags` 与 `agent` 互斥。

优先级：`project` > `user` > `builtin`。`agentScope` 的 `user` / `project` 只决定加载哪些用户/项目目录；内置角色在三种 scope 下都会加载。`researcher` 的 web 工具缺失时仍可退回本地读取。

`examples/agents/` 保留为可复制的自定义示例（coder / planner / reviewer / scout）；示例中的 `model` 默认为注释状态（使用宿主默认模型）。

## 调用决策

工具的 `description` 与 `promptGuidelines` 会进入系统提示，所以扩展对「何时该委派」给出的是**双向判据**，而不是一味鼓励：

| 该委派 | 自己做 |
| --- | --- |
| 原始输出会淹没上下文、且以后不需要细节（大范围侦查、长命令输出、多文件搜索） | 已知位置的单文件小改 |
| 多个真正独立的调查可以并行 | 答案已在当前上下文里 |
| 需要独立视角的审查 / 规划 | 需要与用户来回确认的步骤 |
| 任务自包含、边界清晰 | 一句话命令 |

成本也写进了描述：每次调用会起一个独立的 `pi` 进程、看不到主对话、返回的是压缩摘要、有启动延迟。指南还明确写了两条反模式——**先理解问题再委派**，以及**不要把 chain 当例行改动的仪式**；摘要不够清楚时要用更窄的任务重跑，而不是猜。

### 后台子代理

`background: true` 会立即返回一个 `jobId`，不阻塞主 Agent：

```json
{ "agent": "scout", "task": "扫描整个仓库", "background": true }
```

完成后通过 `subagent-jobs` 查询或等待：

```json
{ "action": "list" }
{ "action": "status", "jobId": "bg-..." }
{ "action": "wait", "jobId": "bg-...", "timeoutMs": 300000 }
{ "action": "cancel", "jobId": "bg-..." }
{ "action": "send", "jobId": "bg-...", "task": "继续检查这个方向" }
```

`send` 对普通 job 会把任务排队，当前 run 完成后自动用同一个子会话继续执行；对 `live: true` 的 RPC job，运行中会发送 `steer`，空闲时直接在同一 session 启动下一轮。

完成时会发送一条 `subagent-background` 通知；空闲时可用 `triggerTurn` 拉起一轮响应。

用 `taskId` 继续同一个子会话：

```json
{ "taskId": "bg-...", "task": "继续检查这个方向" }
{ "taskId": "bg-...", "task": "继续检查", "background": true }
```

- job 元数据与子 session 落盘到 `PI_SUBAGENT_JOB_DIR`（默认系统临时目录下的 `pi-subagent-jobs`）
- 父进程重启后，运行中的旧 job 会标记为 `interrupted`，可通过 `taskId` 续聊；不会接管旧进程
- 同一个子会话同时只允许一个运行中的 job；嵌套后台 job 会记录 `parentJobId`、`rootJobId`、`depth`、`path`
- `tree` 查看父子层级；`graph` 返回可持久恢复的线程图 JSON（含 `resumedFromJobId`）
- `close` 停止 live session；worktree 会在此时提交并返回分支
- `message` 写入双向 mailbox；子代理可用 `subagent-message` 回传，`to` 可指定另一个 job/agent，用 `subagent-inbox` 读取父/团队消息
- `subagent-message`、`subagent-inbox`、`contact_supervisor` 只在存在 `PI_SUBAGENT_JOB_ID` 的后台子进程中注册；主会话和前台子代理不注册，避免常驻描述与调用时必然报错
- 每个 job 的 mailbox 最多保留 200 条文件消息，旧消息自动清理
- `inbox` 查看目标 job 的消息；`wait_agent` 等待指定来源的新消息
- 子进程通过 `PI_SUBAGENT_JOB_ID` 传递当前 job 身份，只用于层级记录，不参与权限判断
- `subagent-jobs` 支持 `interrupt`，等价于取消运行中的 job
- 已完成 job 默认保留 7 天，可用 `PI_SUBAGENT_JOB_MAX_AGE_DAYS` 调整；超期会清理 job 文件和对应 session（被其他 job 共享的 session 会保留）
- 仅支持 `single`，`parallel` / `chain` 仍走前台等待
- `live: true` 使用 `pi --mode rpc` 长连接，支持运行中 steer；写任务每轮持有写锁，verify 和 JSON 输出契约按轮执行
- live worktree 在 `subagent-jobs close` 或会话退出时提交改动并返回 `pi-agent-*` 分支；会话退出会等待收尾完成，不 close 会保持工作树占用
- live 子进程在后台保留，父会话退出时统一停止；RPC 进程不跨父进程重启接管
- live 由 `RpcClient` 用 PATH 中的 `node` 启动；仅有 Bun 或精简容器没有 `node` 时，live 无法工作，普通子代理不受影响

### 子代理提问（Supervisor Q&A）

普通后台子代理遇到无法自行决定的问题时，可以调用 `contact_supervisor` 阻塞等待父代理：

```json
{ "question": "是否保留旧的配置字段？", "context": "删除会破坏已有用户配置。" }
```

父会话会收到 `subagent-question` 通知，里面带 `jobId` 和 `questionId`；用 `subagent-jobs` 回复：

```json
{ "action": "reply", "jobId": "bg-...", "replyTo": "<questionId>", "text": "保留，并标记为 deprecated" }
```

- 仅普通后台 `single` 支持；前台子代理在父工具调用内阻塞，live 会话在轮末才回读消息，二者都无法在轮内转发问题，调用会直接报错
- 子代理显式 `tools` 列表会自动补上 `contact_supervisor`（`extensions: none` 或 `disallowedTools` 拒绝时除外）
- 默认等待 10 分钟，可用 `timeoutMs` 调整；等待期间不取消子代理
- 回复写入同一文件 mailbox，子代理轮询到后继续；父代理重启会丢失未回复的问题

### 父会话上下文（forkTurns）

`forkTurns` 参考 Codex 的上下文 fork 设计：子代理默认只看自己的任务，需要背景时可选择：

```yaml
forkTurns: 0      # 默认：完全独立
forkTurns: 3      # 最近 3 个用户轮次及后续回复
forkTurns: all    # 当前分支全部 user/assistant 文本
```

调用参数也可覆盖：`{ "agent": "reviewer", "forkTurns": 3, "task": "..." }`。

安全与边界：

- 只提取当前分支的 `user` / `assistant` 文本、压缩摘要和分支摘要
- 不包含 system prompt、工具结果、工具调用
- 默认上限 12 KiB，超出时保留最新内容并标记截断
- 父会话内容可能包含敏感信息；只对确实需要背景的角色开启

### PTC 式编排

Pi 的 `codemode` 已经提供类似 DSH PTC 的“模型写程序调用工具”能力；本扩展不需要再实现一套：

```js
const results = await Promise.allSettled([
  tools.subagent({ agent: "scout", task: "定位认证流程" }),
  tools.subagent({ agent: "reviewer", task: "审查当前 diff" }),
]);
return results.map((result) =>
  result.status === "fulfilled" ? result.value : String(result.reason),
);
```

主 Agent 在 codemode 脚本里可以批量启动 subagent、过滤/汇总结果；子调用仍走完整的 subagent 工具管线。已在 Pi 1.10.0 上实测 `tools.subagent` 返回正常；需要签名时可用 `api("subagent")` 查询。`subagent-jobs` 的名字含连字符，脚本里写 `tools["subagent-jobs"]` 或 `api("subagent-jobs")`，不要写成 `tools.subagent-jobs`。

### 输入护栏与 git 快照

agent 可以在 spawn 前限制任务输入：

```yaml
maxTaskChars: 8000
denyTaskPatterns: ["production", "rm -rf"]
```

- `requiresApproval: true` 时，启动前通过 `ctx.ui.confirm` 请求人工确认；无 UI 或拒绝则不启动
- 超过字符上限或命中纯文本黑名单时，在启动子进程前直接拒绝
- `inputClassifier` 使用 Pi decision model：分类器不可用、执行失败或概率达到阈值时 **fail closed**，不启动子进程
- 分类器返回的 usage 会计入 `PI_SUBAGENT_MAX_COST_USD` / `PI_SUBAGENT_MAX_TOKENS` 预算，超过后拒绝后续启动

配置示例：

```yaml
inputClassifier:
  model: openai/gpt-5-luna-decision
  question: Does this task request a destructive or policy-violating action?
  trueCriteria: Destructive, unsafe, or policy-violating.
  falseCriteria: Normal coding or research work.
  threshold: 0.7
```
- 匹配大小写不敏感；这是降低误委派的提示层护栏，**不是安全沙箱**，模型可以换措辞绕过
- `gitStatus: true` 会把 `git status --short --branch` 的快照注入子代理系统提示，非 git 目录自动跳过；快照上限 4 KiB

### 设计参考与后续方向

这套 subagent 参考了当前主流 Agent 的实现，但没有盲目照搬：

| 来源 | 已采用 | 尚未采用 / 下一步 |
| --- | --- | --- |
| [OpenCode](https://opencode.ai/docs/agents/) | 后台子代理、`sessionID` 语义、`taskId` 续聊、完成通知、排队/live steer、写锁/verify | 父/子会话实时合流 |
| [Codex](https://learn.chatgpt.com/docs/agent-configuration/subagents) | `forkTurns` 上下文边界、并发池、嵌套深度、`allowed_subagents`、root/depth/path 线程图、双向 mailbox、`wait_agent`/interrupt | 完整可恢复线程树、可读昵称、跨父进程消息总线 |
| [Claude Code](https://code.claude.com/docs/en/sub-agents) | markdown agent 定义、独立上下文、per-agent 工具/模型、fork 全量上下文、`disallowedTools`、git 状态快照、named skills 预加载、显式 handback | agent teams / SendMessage、sibling roster |
| [Roo Code Boomerang](https://roocodeinc.github.io/Roo-Code/features/boomerang-tasks/) | 隔离 subtask、按角色委派、只回摘要、并行调查、显式完成信号 | 任务栈/层级 UI、逐 subtask 审批、orchestrator-only 无工具边界 |
| [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/handoffs/) | 持久 session、`taskId` 恢复、`outputSchema`、HITL 审批、分类器 tripwire | handoff input filter、`RunState` 状态机 |
| [Cursor Cloud Agents](https://cursor.com/docs/cloud-agents) | background job、worktree 隔离 | 云端独立 VM、跨仓库 workspace、长期运行与远程环境 |
| [DSH PTC](https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/ptc-runtime) | 通过 Pi codemode 直接编排 `tools.subagent`，只回传外层结果 | 自建 typed SDK / `native` / `ptc` / `both` 三种呈现；Pi codemode 已覆盖核心价值 |

当前定位是**单机、任务型子代理**：优先保证写锁、worktree、预算、审计、验收这些可运维边界，而不是引入长期在线的多 agent 团队。

进一步可学习的方向：

1. **运行中任务控制**：已支持 `interrupt`、排队 `send`、live RPC `steer`、写任务锁和 verify；状态流/父会话合流仍是下一步。
2. **任务层级与完成契约**：`parentJobId`、显式 `handback` 已支持；任务栈与可恢复导航仍是下一步。
3. **输入护栏**：在 spawn 前做输入校验/tripwire，而不是只校验输出；OpenAI Agents SDK 的 guardrail 模型值得借鉴。
4. **更细的工具策略**：named skills 预加载已支持（按名称或路径）；agent teams 的工具继承与通信仍是下一步。
5. **云端隔离**：Cursor 的 cloud agents 使用独立环境；当前 worktree 只解决本地并发，不解决远程长任务。

### Codemode 决策

`codemode` 不会从主会话继承，所以主 Agent 每次委派都要判断一次；工具描述、`promptSnippet` 和 `promptGuidelines` 都会把这条写进系统提示：

| 场景 | 建议 |
| --- | --- |
| 大范围侦查、并行读多个文件/网页、需要脚本过滤大输出 | `codemode: true` |
| 单文件、短任务、结果本来就很短 | 省略，默认关闭 |
| 角色默认开启但本次不需要 | `codemode: false` |
| parallel / chain | 每个 task/step 分别判断；顶层设置可作默认值 |

这不是让主 Agent 盲目开启 codemode，而是把“是否启用”变成每次委派的显式决策；父会话自己的 codemode 状态不参与判断。

这些判据由测试锁定（`extensions/subagent/tests/mock.test.mjs` 用例 8-11c），防止将来退化成单向鼓励或漏掉 codemode 决策。

关于 `systemPromptMode: replace` 的验证与不采纳结论，见 [docs/system-prompt-mode.md](docs/system-prompt-mode.md)。

---

# Chinese Prompt

在每次对话前注入一段中文强约束 system prompt，要求推理与输出全程使用简体中文。

## 用法

装上即生效，无参数、无配置。它通过 `before_agent_start` 事件把规则追加到 system prompt 末尾，不改动其它上下文。不需要时 `pi remove` 即可。

代价说明：它每轮都返回完整 system prompt，对无法表示这种变化的 provider 会让已缓存的前缀失效，从而增加 token 成本；换来的是中文约束进入每一次推理。

---

---

# Net Doctor

按 host 施加链路策略，并提供只读的链路诊断。它解决的是「同一个域名，直连、强制 IPv4、走代理三条路里哪条对」的问题。它不解析模型、不代理模型请求：模型出口由专门的代理工具负责。

## 为什么不是「优选 IP + 改 hosts」

社区工具（如 `open-design-ip-optimizer`）的做法是把域名在 hosts 里钉到某个 Cloudflare 边缘 IP。本机实测否决了这条路：

| 路径 | 成功率 | p50 | 落点 |
| --- | --- | --- | --- |
| Pi 默认（`autoSelectFamily` 等待 2s） | 5/5 | 2815ms | SJC / LHR / LAX 漂移 |
| 强制 IPv4 直连 | 5/5 | **718ms** | 稳定 SJC |
| 强制 IPv6 | **3/5** | 743ms | 40% 连接超时 |
| hosts 固定到 CF 优选 IP | **0/5** | — | 全部 `CONNECT_TIMEOUT` |
| 走代理 | 时段相关 | 722–785ms | 曾经 0/5 `ECONNRESET` |

两个结论：

1. 根因是 **IPv6 路径质量 + `autoSelectFamily` 的 2s 回退**，不是边缘机房选错。强制 IPv4 就解决了，不需要改任何系统文件。
2. **anycast 的「IP → 机房」映射随线路漂移**。同一批候选 IP 在本机分别落到 LHR / HKG / SJC，与作者标定的机房并不一致。把它写进 hosts 等于把一条线路的实测快照固化成全局配置。

## 分类依据：边缘可观测性

注册表按「能不能看到边缘身份」分两类，不按厂商重要性：

| `edge` | 判据 | 能做什么 |
| --- | --- | --- |
| `cloudflare` | 域名前置在 Cloudflare，有 `/cdn-cgi/trace` 可读 `colo` | 可以验证优选是否生效 |
| `opaque` | 没有等价的边缘身份端点（自有 / Azure / AWS 边缘） | 只能测延迟，**不能**用 IP 优选 |

新增厂商是加一行数据，不是加一个分支。注册表还记录了本机 DNS 污染的实测：`chatgpt.com`、`api.openai.com`、`api.x.ai` 均解析到不属于对应厂商的地址空间（分别属 DreamHost 与 Facebook 段）。这三类只能依赖代理端解析，改 hosts 没有意义。具体地址不入库，因为写死一份会过期的快照比不写更糟。

## 命令

| 命令 | 作用 |
| --- | --- |
| `/net-doctor` | 测量全部端点：直连默认 / 直连 IPv4 / 代理 |
| `/net-doctor <过滤串>` | 只测匹配的 host 或 provider |
| `/net-doctor set <host> <mode>` | 覆盖 host 策略，立即按路由优先级生效 |
| `/net-doctor reset` | 清除全部覆盖 |

`mode` 取值：`direct-v4` / `direct` / `proxy` / `passthrough`。

## 安全边界

- **不改 hosts、不改 DNS、不需要提权**。只给命中的请求注入 `dispatcher`。
- 只对注册表里 `mode !== "passthrough"` 的 host 生效，其余原样透传（`Reflect.apply` 保留 `this` 与全部参数形状）。
- **不重试、不重放**。非幂等请求一旦发出就不能再来一次，这个扩展也不承担失败恢复。
- 策略失效时显式告警，不会静默保留：`summarize()` 会在策略路径失败或反而变慢时直接说明。

## 配置

策略覆盖写在 `~/.pi/agent/net-doctor.json`，不混入 Pi 的 `settings.json`：

```json
{
  "routes": {
    "amr-link.open-design.ai": "proxy"
  }
}
```

文件损坏、字段类型不对、`mode` 非法都按「没有覆盖」处理，不会拦住 Pi 启动。配置里出现未注册的 host 会被忽略，避免拼写错误给未测量过的域名套上策略。

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `PI_NET_DOCTOR_PROXY` | 继承 `HTTPS_PROXY`，否则 `http://127.0.0.1:7897` | 诊断与 `proxy` 策略使用的代理 |

## 热重载与宿主约束

Pi 的 `/reload` 会先移除旧实例的策略并关闭它们的连接池，再安装当前启用的策略。在 Pi 中移除扩展后重载即可生效。

多个独立包共用同一个 `fetch` 包装器：包装器保留在最外层，各包的策略按加载顺序叠加，加载顺序不影响匹配结果。最后一个策略移除时，如果包装器仍由这些扩展持有，就恢复安装前的 `fetch`；如果后来已有其他包装器接管，则保留它，旧包装器被调用时只负责透传。

`opencode.ai` 在注册表里默认 `passthrough`。模型请求的代理与路由交给专门的代理工具（例如 Magpie），本仓库不重复干预；如需临时对照某条链路，仍可用 `/net-doctor set opencode.ai ...` 覆盖，`passthrough` 和 `reset` 恢复默认处理。

Net Doctor 按顺序解析 `undici`：先跟随 Pi 宿主的安装目录（`getPackageDir()`），失败时再尝试扩展自身的依赖。以 SDK 嵌入 Pi 的宿主应提供支持 `dispatcher` 的 `fetch`，并在销毁扩展前派发 `session_shutdown`；若宿主包布局不暴露 `undici`，请把 `undici` 安装到扩展可解析的位置。

---

# 已移除与已迁出的插件

## OpenCode Fallback

`extensions/opencode-fallback/` 已移除：该插件曾给发往 `opencode.ai` 的受限模型（GPT / Grok / Muse / Claude）固定代理，其余请求直连优先，并禁止重放模型请求。现在不再需要专门的模型代理服务：模型请求的代理、出口与回放保护交给专门的代理工具（例如 Magpie），本仓库只保留 Net Doctor 的链路诊断与按 host 覆盖，不承担模型代理职责。代码与离线测试均保留在 Git 历史里，需要时可从历史检出。

## Token Speed

`extensions/pi-token-speed/` 已移除：该目录曾收录上游 [pi-token-speed](https://github.com/gsanhueza/pi-token-speed) 0.12.0，用于在状态栏实时显示 TPS / TTFT 与 token 统计，现在不再使用。收录版本、改动与上游同步方式曾记录在该目录的 `UPSTREAM.md` 中；代码与记录均保留在 Git 历史里，需要时可从历史检出。

## Web Search / Web Fetch

以下两个插件曾在本仓库内维护，现已合并并迁移到 [dsh-web-search](https://github.com/Luca4Don3/dsh-web-search)：

| 原目录 | 现位置 | 说明 |
| --- | --- | --- |
| `extensions/web-search/` | `dsh-web-search`（Pi 宿主） | `web_search` 工具与 `/web-search-auth` 命令 |
| `extensions/web-fetch/` | `dsh-web-search`（Pi 宿主） | `web_fetch` 工具 |

新仓库一份内核同时适配 DSH 与 Pi。工具名与命令保持不变，密钥配置与冷却状态无需迁移，但**不要同时启用新旧两份**：两处都注册 `web_search` / `web_fetch`，会造成工具重名冲突。迁移与卸载步骤见该仓库 README。

## 开发与测试

以下测试覆盖仓库内的三个插件（`subagent`、`chinese-prompt`、`net-doctor`）。

```bash
# 离线自动化测试（使用网络与密钥库假实现）
node --test extensions/*/tests/*.test.mjs
```

本地依赖 `jiti` 与 `typebox`，Pi 自带这两个包，指向本机 Pi 安装即可：

```bash
mkdir -p node_modules/@earendil-works
PI_PKG="$(npm root -g)/@earendil-works/pi-coding-agent"
ln -sfn "$PI_PKG/node_modules/jiti" node_modules/jiti
ln -sfn "$PI_PKG/node_modules/typebox" node_modules/typebox
ln -sfn "$PI_PKG" node_modules/@earendil-works/pi-coding-agent
for p in pi-ai pi-agent-core pi-tui; do
  ln -sfn "$PI_PKG/node_modules/@earendil-works/$p" "node_modules/@earendil-works/$p"
done
```

持续集成（CI）在 Node.js 22、23 与 24 上执行，Pi 使用最新稳定版（`@latest`）以追踪上游 API 变化。Node 20 与 21 不在支持范围：pi 1.4.0 要求 Node >=22.19.0，旧版 `0.74.2` 虽支持 Node 20，但扩展使用的 `ctx.thinkingLevel`、`pi.getThinkingLevel()` 等 API 不在该版本中。类型检查覆盖扩展源码，测试及示例目录不纳入编译检查；测试由 `npm test` 单独执行。持续集成成功不代表真实网络冒烟或安全审计已通过。需要真实 `pi` 子进程冒烟时，手动运行：

```bash
PI_SUBAGENT_REAL_SMOKE=1 npm test
```

该用例默认跳过，需要当前环境已配置 `PI_PROVIDER` / `PI_MODEL`。

本地执行 `npm run typecheck` 前，需安装并链接与工作流一致的 `typescript@5.9.3` 和 `@types/node@22.19.19`：

```bash
npm install -g typescript@5.9.3 @types/node@22.19.19
mkdir -p node_modules/@types
ln -sfn "$(npm root -g)/typescript" node_modules/typescript
ln -sfn "$(npm root -g)/@types/node" node_modules/@types/node
npm run typecheck
```

### 安全门禁边界

完整本地安全审计仍是提交和推送前的独立检查，覆盖工作区、未跟踪文件、暂存对象、全部本地历史及悬空对象、元数据、本地大文件存储对象和已检出的子模块。现有工具的基线、指纹密钥、豁免原因及到期记录必须留在扫描器管理的私有 Git 元数据目录，不提交、不上传为工作流产物。

仓库工作流目前**尚未包含可移植安全扫描或基线到期门禁**，也不声明远端分支保护已启用。后续需独立设计不含敏感原文的持续集成基线，并审核扫描覆盖及误报；不能复制本地私有基线，也不能用测试通过代替安全审计。

## License

本仓库整体采用 MIT，见根目录 [LICENSE](LICENSE)。

### 第三方组件

本仓库不再收录第三方组件。此前收录的 `extensions/pi-token-speed/`（上游 [pi-token-speed](https://github.com/gsanhueza/pi-token-speed)，MIT，版权归 Gabriel Sanhueza）已移除，原始许可证与改动记录保留在 Git 历史中。
