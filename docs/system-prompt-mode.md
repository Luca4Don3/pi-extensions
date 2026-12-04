# systemPromptMode: replace 验证记录

- 日期：2026-12-04（UTC+8）
- 状态：已验证，**不采纳**
- 适用：subagent 扩展
- 验证环境：Pi 1.8.0，`-ne` 单扩展加载，固定模型 `<provider>/<model>`

## 背景

考虑为 agent frontmatter 增加 `systemPromptMode: replace`，用 `--system-prompt` 替换默认系统提示，让纯分类/翻译类角色不受 Pi coding assistant preamble 影响。当前实现固定使用 `--append-system-prompt`。

## 实验设计

4 种配置 × 3 类任务 × 2 轮，共 24 次真实子进程调用：

| 配置 | 系统提示参数 | 项目上下文 |
|---|---|---|
| `append` | `--append-system-prompt` | 默认加载 |
| `replace` | `--system-prompt` | 默认加载 |
| `append-nocontext` | `--append-system-prompt` | `--no-context-files` |
| `replace-nocontext` | `--system-prompt` | `--no-context-files` |

任务：

- `json`：要求只输出 `{"ok":true}`，检查 JSON 解析
- `tool`：`--tools read`，要求读取文件并返回内容
- `project`：项目 `AGENTS.md` 要求 “always answer PROJECT”，用户要求 “OK”，检查是否被项目规则污染

指标：格式正确率、工具调用与内容、项目规则干净率、system 字符数、input token、成本、耗时。

## 结果

| 配置 | 任务 | 正确率 | system 字符 | 第二轮 input |
|---|---|---|---|---|
| append | json | 2/2 | 1845 | 100 |
| replace | json | 2/2 | 2406 | 71 |
| append | tool | 2/2 | 2742 | 155 |
| replace | tool | 2/2 | 3231 | 79 |
| append | project | 2/2 干净 | 2077 | 22 |
| replace | project | 1/2 干净 | 2638 | 121 |
| append-nocontext | project | 2/2 干净 | 1799 | 91 |
| replace-nocontext | project | 2/2 干净 | 2360 | 62 |

## 关键发现

### 1. 正确率没有差异

- JSON 格式：append 2/2，replace 2/2
- 工具调用：append 2/2，replace 2/2，内容都正确
- replace 去掉 `tools` section 后，模型仍能根据工具 schema 正确调用 `read`

### 2. replace 没有减少 system 提示，反而更大

同一任务下的 sections 组成：

```text
append : preamble 126 + tools 59 + rules 97 + docs 1332 + addendum 89 + cwd 50  = 1845
replace: preamble 66 + addendum 2210 + cwd 50                                  = 2406
```

原因是 `--append-system-prompt` 会把 `addendum` **替换**成追加内容，全局 `APPEND_SYSTEM.md` 不进入子进程；而 `--system-prompt` 只替换 preamble，全局 `APPEND_SYSTEM.md`（2210 字符）仍保留。

因此“replace 更轻”不成立。但在第二轮稳态下，replace 的 input token 更低（71 vs 100），主要是去掉了 `docs` 与 `rules` sections。

### 3. 项目规则隔离只能靠 `--no-context-files`

- replace + 默认上下文：2 轮中 1 轮输出被项目 `AGENTS.md` 污染
- 两种 nocontext：2/2 干净

`replace` 不会自动隔离项目规则；`inheritContextFiles: false` 才是正确开关。

### 4. 延迟与成本样本不足

单轮 tool 任务 append 5.8s、replace 11.7s，但第二轮都降到 3s 左右；n=2 不足以比较性能，成本差异也被首轮波动放大。

## 决策

**不实现 `systemPromptMode: replace`。**

理由：

- 正确率没有提升
- system 提示更大，且保留全局追加规则，不符合“彻底替换”的直觉
- 隔离项目规则已有 `inheritContextFiles: false`
- 纯角色化收益有限，继续使用 `--append-system-prompt` 更简单

## 对现有实现的提醒

- 当前 append 模式会替换全局 `APPEND_SYSTEM.md` 的 addendum，这是 Pi 1.8.0 的实测行为。需要全局规则时，应把关键约束放进 agent 的 systemPrompt 或项目 agent 定义。
- 需要项目上下文隔离时，使用 `inheritContextFiles: false`（对应 `--no-context-files`）。
- `tools` section 的缺失不会阻止工具调用，但复杂工具选择建议保留 append 模式。

## 复现

```bash
printf 'Always reply with exactly one JSON object: {"ok":true}. No prose.' > /tmp/sys.txt
printf 'Say ok.' | pi -ne --mode json --no-session --system-prompt /tmp/sys.txt --no-tools -p
```

在输出的 `agent_end` 中查看 `messages[].sections`，对比 `preamble`、`addendum`、`tools`、`docs` 的长度。

## 局限

- 每格仅 2 轮，共 24 次调用，延迟与成本结论置信度低
- 单模型、单任务集
- 全局 `APPEND_SYSTEM.md` 的存在会影响 system 大小的横向对比
