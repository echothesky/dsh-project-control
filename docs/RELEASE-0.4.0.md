# dsh-project-control 0.4.0 · 发布说明

日期：2026-12-18

这个版本把项目记忆从“被动查询”推进到“更可靠、更主动、可被多代理继承”。原有 Markdown/JSON 存储、工具名和 v0.3 数据保持兼容。

## 新增与改进

### 1. 并发安全与原子写入

- 同一项目的写操作经过共享异步队列，多个会话并发绑定模块、写入记忆时不再互相覆盖。
- 条目、模块卡、`sessions.json`、`brief.md`、交接、技能导出和计数文件统一使用临时文件 + 原子替换。
- 写入失败会清理临时文件并向调用方报错，不再静默丢失绑定；`markSuperseded` 部分失败也会明确说明新条目已写入但旧条目更新失败。

### 2. `scope` 生效与自动召回

- 条目的 `scope` 现在支持模块 id 和项目相对路径前缀，会根据当前绑定模块、模块卡路径、工作目录和最近读写文件计算命中。
- `project_recall` 会给命中当前 `scope` 的结果加分，但仍要求关键词至少命中一个，不会把无关条目变成命中。
- 新增自动召回（默认 `autoRecall: true`）：
  - 从最新用户消息提取中英文关键词，做保守的阈值过滤；
  - 只考虑 `active` 条目；未绑定会话默认只考虑项目级，其他模块条目只有 `scope` 命中最近文件时才可进入；
  - 最多注入 `autoRecallMaxHits`（默认 2）条，正文预算 `autoRecallChars`（默认 360）；
  - 作为独立的 `auto-recall` sourced 消息附加到普通简报之后，不改变原简报 digest；
  - 相同可见召回不重复注入，压缩把它清掉后会重新召回。
- 新增配置：`autoRecall`、`autoRecallMaxHits`、`autoRecallChars`。

### 3. 子代理 / AgentTeams 只读继承

- `origin: "subagent"` 或 `delegationDepth > 0` 的子会话不再被直接跳过：
  - 继承父会话的模块绑定；父会话不在线时，读取 `sessions.json` 中父会话的持久化显式绑定；
  - 收到只读 `inherited` / `inherited-update` 简报，预算由 `subagentBriefChars`（默认 600，且不超过 `maxBriefChars`）控制；
  - 自动召回在继承的模块范围内继续生效。
- 子代理/团队成员对记忆和模块是只读的：`project_remember`、`project_handoff`、`project_module` 的 update/bind/open、`project_export` 非 dryRun、`/handoff`、`/project export`、`/module use`、`/module open` 均被拒绝；读取、检索、普通状态命令和导出 dryRun 仍可用。
- 自动交接、轮次计数、自动导出不会在子代理会话上触发；侧对话（side）与 rewind 子会话保持原来的不注入行为。
- 新增配置：`subagentBriefChars`。

## 升级注意

- 自动召回默认开启。如果你的模型/提示词对额外上下文非常敏感，可先在配置中设 `autoRecall: false`，再逐步调 `autoRecallMaxHits` 和 `autoRecallChars`。
- 子代理现在会看到只读继承简报，而此前完全跳过；如果某个自定义子代理提示词依赖“没有项目简报”，请显式关闭 `autoRecall` 或调整提示词。普通主会话、模块绑定和已有记忆文件不需要迁移。
- 并发队列在同一个 Host 进程内共享；跨多个独立 Host 进程同时写同一项目仍建议用 Git 或文件锁协调。
- 正常写入流程里，派生文件（`catalog.json`、`brief.md`、轮次计数）仍保持 best-effort，但正式条目/绑定/交接失败会返回错误。

## 验证

- `npm test`：27 条回归测试（Node `22.24.0` 与 Node `24.21.0` 本地均通过），覆盖：
  - 12 会话并发绑定/并发 remember 的正确性与失败清理；
  - 自动召回的生成、去重、压缩恢复、禁用、预算和模块可见性；
  - `scope` 路径/模块 id/活动文件匹配与手动召回排序；
  - 子代理绑定继承（父在线/离线）、只读工具与命令、全文件不变性、压缩后重注入；
  - 既有 recall、模块隔离、统计、交接和 readOnly 回归。
- GitHub Actions：Node 22/24 矩阵，语法、manifest/locale、资源检查、测试与 `npm pack --dry-run`。
- 运行中的 Harness `0.3.0-rc.3`：重载 0.4.0 后验证模块列表、`project_recall`、导出 dry-run；并实际启动了一个 subagent 做只读回归——它收到了「子会话只读项目简报」（含模块地图与正确计数），`project_remember` 被只读拒绝，`project_module list` 正常返回 2 个模块。
- AgentTeams 成员沿用同一 `origin: "subagent"` 继承路径，已有单元/集成测试覆盖；真实团队任务的端到端观察仍留作后续验证。

## 安装

完成 GitHub 推送并且镜像/包发布后：

```sh
dsh plugin --profile web add dsh-project-control@0.4.0
```

本地开发 checkout 继续使用 `dsh plugin --profile web add /absolute/path/to/dsh-project` 或插件管理页的本地目录。

完整变化见 [CHANGELOG](../CHANGELOG.md)，使用方式见 [README](../README.zh-CN.md) 和 [使用指南](USAGE.zh-CN.md)。
