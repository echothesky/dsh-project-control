# dsh-project-control

[![check](https://github.com/echothesky/dsh-project-control/actions/workflows/check.yml/badge.svg)](https://github.com/echothesky/dsh-project-control/actions/workflows/check.yml)
[![npm](https://img.shields.io/npm/v/dsh-project-control.svg)](https://www.npmjs.com/package/dsh-project-control)
[![license](https://img.shields.io/github/license/echothesky/dsh-project-control.svg)](https://github.com/echothesky/dsh-project-control/blob/main/LICENSE)

[English](https://github.com/echothesky/dsh-project-control/blob/main/README.md) | **简体中文**

**面向 [DeepSeek Harness](https://www.deepseek.com/harness/) 的持久项目记忆与模块化开发工作流。**

`dsh-project-control` 是一个 Harness 插件：把长项目会话中最容易丢失的状态——决策及其理由、约束、契约、模块归属、下一步——以纯 Markdown/JSON 存在 `.dsh/` 下，**放在模型上下文之外**。每次请求前只注入一段精简简报；压缩结束时写交接，并在下一次请求注入 resume 简报。不做 embedding、不建向量库、不联网。

### 它解决的痛点

- **压缩会丢掉「为什么」**：自动摘要保留了大意，却丢掉推动工作的决策、约束和未决问题，模型只能重新推导，甚至自相矛盾。记忆库不受压缩影响。
- **新会话从零开始**：新会话、队友或子代理要重新读仓库、重复问同样的问题。一段简报 + 关键词检索，几百 token 就能接上。
- **多个模块抢一个窗口**：一个会话试图装下整个项目。模块卡 + 按 cwd 绑定，让每个会话只聚焦自己的模块，依赖契约只在相关模块出现。
- **项目知识要么看不见，要么全量灌入**：把一切塞进 `AGENTS.md` 每轮都要付费，为几百条精选条目上完整 RAG 又不划算。这里用「小简报常驻 + 细节按需加载」：工具、关键词检索和生成的技能。

![dsh-project-control 架构图](https://github.com/echothesky/dsh-project-control/raw/main/docs/assets/overview.svg)

## 功能

- **分层简报注入**：项目层（目标、全局约束、模块地图）+ 模块层（模块目标、下一步、模块决策），预算按**字符数**计算（中文不会被低估）。每一步之前以带 source 的 `user/message` 注入；不改写 system prompt，前缀 KV cache 得以保留。
- **持久化记忆库**：决策、约束、术语、未决问题、契约，一条一个 Markdown 文件。模型通过一个工具写入，按精确关键词检索——不做向量检索、不联网。
- **本地 BM25F 检索索引**：标题、标签、模块、正文字段加权；中文 unigram/bigram、ASCII 词元；按文件 mtime+size 增量更新。索引是派生缓存 `.dsh/project/cache/search-index-v1.json`，可随时删除重建/损坏自动重建，`searchIndex: false` 或索引不可用时回退原始 Markdown 扫描；整词门控保留原有短语命中语义。
- **自动召回**：每步执行前，按当前用户消息以及条目的 `scope`（模块 id、路径前缀、路径 glob 或 `tag:<模块标签>`）匹配活跃记忆，并注入一小段独立预算的提醒。默认开启，可用 `autoRecall`、`autoRecallMaxHits`、`autoRecallChars`、`autoRecallMinScore` 调整或关闭；`autoRecallLog` 可输出命中条目/score 来源，可选统计记录检查、注入、零命中、去重跳过、压缩后恢复及逐条 score 来源。
- **子代理/团队继承**：subagent 与 AgentTeams 成员会继承父会话的模块绑定（父会话不在线时也读取其持久化的显式绑定），获得较小预算的只读简报，并可只读检索记忆；所有记忆写入和模块修改都会被拒绝，发现的新事实正常回报父会话/团队。
- **可编辑 Web 看板与受保护写 API**：面板支持新增、编辑、取代、否决、恢复 rejected/proposed、标记过时、保存前预览逐行 diff、手动重新导出；`POST /dsh-project/api/mutate` 强制已认证 owner peer、严格 JSON Content-Type、有界请求体，并复用工具层相同的 `assertWritable`（只读与子代理写操作 403，预览可用）、项目写队列/租约与原子替换、字段校验。
- **按钮反馈与可访问状态**：面板内每个按钮、筛选 chip 与条目行都有悬停、按下、键盘 `focus-visible`、禁用和加载态（支持减少动态效果）。异步操作会在被点击的控件上立即显示 spinner 与对应文案、阻止重复提交，并以固定在视口内的可关闭提示报告成功或失败。打开编辑器会滚动到可见位置并聚焦标题；预览与保存会展示 diff。
- **压缩交接**：`compaction/end` 时写会话级交接快照，下一次请求注入 resume 简报；绑定模块的会话还会镜像到模块级文件，供同模块的新会话续作。摘要可能遗忘，文件不会。
- **模块化**：模块卡、按工作目录自动绑定会话、模块级检索，一条命令打开隔离的模块会话。
- **契约**：`proposed` / `active` / `breaking` 三种状态；依赖模块的破坏性契约会出现在简报和交接里。契约可带结构化字段 `key` / `version` / `breaking` 摘要 / `migration` 迁移步骤，同时保留自由正文；`project-contracts` 技能按模块依赖拓扑稳定输出。模块 `deps` 必须指向已有模块，自依赖与环依赖会被拒绝并给出完整路径。
- **记忆生命周期与治理**：条目可带 `reviewAfter`、`expiresAt`、`confidence`。过期条目默认不进入简报、普通召回与自动召回，但文件保留在磁盘并可用显式 `status` 检索/审计。`project_audit` / `/project doctor` 只读报告过期、待复查、陈旧、重复/近重复正文、断裂的 supersedes 链接、空正文、孤立/未知模块及非法依赖图；可选 `project_review` / `/project prune` 按明确规则归档并保留完整备份与 manifest，可回滚，归档/恢复默认关闭（需 `reviewEnabled: true`）。
- **按需技能**：把记忆库导出为 `.dsh/skills/*/SKILL.md`，常驻只有名称与描述，正文通过 `skill` 工具按需加载；写入后自动去抖重导出。显式项目技能 provider 会向上查找 `.dsh/project`，无 `.git` 的子目录会话仍能发现导出技能。
- **Web 看板**：会话内「项目记忆」标签页，支持条目编辑、搜索过滤、正文展开、生命周期/访问统计元数据、当前会话/模块交接、自动召回统计与隐私安全的最近简报变化摘要，以及 SVG 模块依赖图（破坏性契约提供方标红、受影响的依赖链高亮，环依赖/悬空依赖显示为明确错误）。
- **工程与平台加固**：有 `ctx.fs` 时项目文件读取/列目录/原子写/删除经该服务并携带解析后的 sandbox 策略（最小组合/测试回退 Node `fs/promises`）；git worktree 命令在有 `ctx.subprocess` 时以字面 argv 经 `ctx.subprocess` + `ctx.sandbox.confine` 执行。每次项目写操作还获取跨进程 `.write.lock` 租约（超时、陈旧租约清理、持有者诊断）。Host 内部实现拆为 `lib/` 下带 JSDoc 的模块，`index.js` 仍是唯一 npm 入口，根目录提供 `index.d.ts`。
- **Worktree 生命周期、直接编辑与迁移**：打开的 worktree 记录在 `worktrees.json`，可列出/关闭/可选按天数清理陈旧项；脏或仍活跃的 checkout 默认拒绝，分支只用非强制 `git branch -d`（未合并历史保留）。递归项目文件监听器在直接编辑后失效缓存并触发自动导出（若开启）；`project_migrate` 只读报告旧/过时 `schemaVersion` 文件，先备份再规范化。

## 安装

```sh
# npm
dsh plugin --profile web add dsh-project-control

# Git
dsh plugin --profile web add git+https://github.com/echothesky/dsh-project-control.git

# 本地目录
dsh plugin --profile web add /绝对路径/dsh-project
```

也可以在 Harness UI 里打开 **Settings → Plugins → Add plugin**，搜索 `dsh-project-control`。

> **首次加载客户端后需要重启一次应用。** Harness 会在 Host 生命周期内缓存插件 manifest，「项目记忆」标签页要重启后才进入 boot graph。之后宿主侧改代码可热重载；客户端 bundle 改动刷新页面即可。

## 快速上手

```text
# 让模型记住一条长期事实
"记住：本项目一律用 pnpm，不用 npm"
  → project_remember(type: "constraint", ...)

# 之后的任意会话
"上次为什么选了这个方案？"
  → project_recall(query: "方案")
```

人类命令：

```text
/project                       查看记忆库状态与当前模块绑定
/project export all            重新生成 .dsh/skills
/project doctor                只读审计（也可 /project audit）
/project prune                 预览可归档条目（不写文件）
/project prune --apply         归档并保留备份（需 reviewEnabled: true）
/project restore <backupId>    回滚一次归档备份
/handoff <下一步>               写交接快照
/module list                   列出模块与绑定
/module use docs               把当前会话绑定到某个模块
/module open docs --worktree   在隔离的 Git worktree 里打开新会话
/module worktrees              列出追踪的 worktree、脏/活跃/陈旧状态
/module close <模块|会话> [--force] 关闭干净且非活跃的追踪 worktree
```

## 工作原理

**简报注入。** 每一步之前，插件生成简报并通过 `agent/pre-step` 追加为带 source 的 `user/message`（`source.kind = "dsh-project"`）。每次注入携带 digest；恢复的会话如果已经能看到相同 digest，就不会重复注入。注入失败时降级为不注入。

**自动召回。** `autoRecall: true` 时，每步还会用最新用户消息中的关键词，以及当前绑定模块、最近文件活动、工作目录对应的 `scope` 上下文给活跃条目评分；`scope` 额外支持 glob 与 `tag:<模块标签>`。只有达到 `autoRecallMinScore`（默认 4）的命中才作为独立的 sourced `auto-recall` 消息追加；非活跃、已过期条目和无关模块不会进入，已可见的同一批自动召回不会重复注入。`autoRecallStats` 默认开启，派生统计写入 `cache/auto-recall-stats.json`，在 `/project` 与 Web 面板显示；`autoRecallLog: true` 额外记录命中 id 与 score 来源。`usage.json` 单独保存 `accessCount` / `lastUsedAt`，召回不会改写条目正文或 frontmatter。

**子代理继承。** header 带 `origin: "subagent"`（或委托深度大于 0）的会话会解析父会话的模块绑定；父会话已不在线时，回退读取 `sessions.json` 里父会话的显式绑定。它收到受 `subagentBriefChars` 限制的只读 `inherited` 简报，并在继承的模块范围内启用自动召回。`project_remember`、交接、模块修改/打开会话、技能导出写入都会被拒绝；读取、检索与 `project_export` dryRun 仍可用。侧对话和 rewind 子会话保持原来的不注入行为。

**模块与绑定。** 会话按以下优先级绑定模块：显式覆盖（`/module use <id>`，写入 `sessions.json`）→ 会话 cwd 所在的最长模块路径 → 项目级（集成会话）。未绑定的会话看到项目层、模块地图和全部破坏性契约，但不会混入各模块自己的决策/约束；需要时绑定模块或给检索传 `module: "*"`。

**生命周期与归档。** 普通 `project_recall` 和自动召回默认隐藏 `expiresAt` 已到期的条目；显式传 `status` 时仍可查看历史。`reviewAfter` 只标记需要复查，不使条目过期。`project_audit` 只报告不改文件；`project_review` / `/project prune --apply` 把选中文件移动到 `reviews/<backupId>/entries/...` 并写 `manifest.json`，恢复时校验冲突后写回原条目目录。`reviewEnabled` 默认 `false`，归档/恢复 fail-closed；预览/报告在只读与子代理会话中仍可用。

**压缩交接。** `compaction/end` 时写 `handoff/sessions/<session>.md`（目标、模块、下一步、契约、未决问题、最近决策、活跃文件、最近指令），并标记下一次请求注入 resume 简报；绑定模块的会话还会镜像到 `handoff/modules/<module>.md`。周期性交接每 `handoffEveryTurns` 轮刷新一次，计数按会话持久化，插件重启后继续累计。旧版 `handoff/latest.md` 只会被同一会话读取，不再写入，也不会被其他会话认领。

**技能导出。** `project_export` 在 `<projectRoot>/.dsh/skills/` 下生成确定性的 `SKILL.md`。插件还注册显式项目技能 provider（`dsh-project-control-skills`），从查询 cwd 向上查找最近的 `.git` 或 `.dsh/project`，因此无 `.git` 的子目录会话也能发现；结果为非缓存，导出后下一次技能查询即刷新。

**Worktree 隔离与生命周期。** `worktree: true` 在全新的 Git worktree 中打开模块会话（分支 `dsh-<module>-<stamp>`）；项目记忆通过 `.dsh` 目录 junction 共享，junction 不可用时退化为快照复制。记录保存在 `.dsh/project/worktrees.json`。`project_module action:"worktrees"` / `/module worktrees` 列出状态，`action:"close"` / `/module close` 关闭；存在未提交改动或会话仍活跃时默认拒绝（需显式 `force: true`/`--force`），关闭时只尝试非强制删除已合并分支。`worktreeAutoCleanupDays > 0` 时按小时间隔自动关闭超过该天数且非活跃、干净的记录，默认 `0` 关闭。

**Web 编辑与安全。** 面板的新增/编辑/取代/否决/恢复/标记过时/手动导出都经同一 `/dsh-project/api/mutate`：`auth: 'required'` 由 DSH 连接层完成 HttpOnly Cookie 鉴权与 Host/Origin/Sec-Fetch-Site 校验，handler 额外检查 owner principal、JSON Content-Type、64 KiB 上限与同源自定义头；写入仍调用 `assertWritable`、项目队列/跨进程锁、原子写并重新校验契约/生命周期/模块/状态转换。`preview` 只读返回逐行 diff，不落盘。简报历史旁路只存时间、form/digest、字数、计数、id 与截断标题，不保存正文或 `brief.notes.md` 内容。

**锁定与平台服务。** `.dsh/project/.write.lock` 记录 pid/host/token/createdAt，持有者定时刷新 mtime 作为租约；等待超时默认 30 秒，超过 120 秒未刷新的租约会被改名回收并清理。存在 `ctx.fs` 时项目内容读写/删除经 `ctx.fs` 并使用 `ctx.sandboxPolicy.resolve()` 策略；存在 `ctx.subprocess` 时 git 命令走字面 argv `spawn`，受限策略再经 `ctx.sandbox.confine`。

## 存储结构

所有内容都在 `<projectRoot>/.dsh/` 下，纯 Markdown/JSON，方便审查、diff、版本管理和手工编辑：

```text
.dsh/project/
├── brief.notes.md          # 可选：人工置顶的目标与铁律
├── entries/<type>/<id>.md  # decision | constraint | glossary | question | contract | note
├── modules/<id>.md         # 模块卡：path/owner/status/deps/goal/contract/nextStep
├── sessions.json           # 会话 → 模块的显式绑定
├── worktrees.json          # 追踪的隔离 worktree：session/模块/分支/路径
├── .write.lock             # 瞬态跨进程写锁租约（释放后移除）
├── handoff/
│   ├── sessions/<id>.md    # 会话级交接（权威来源）
│   ├── sessions/<id>.turns.json  # 周期性交接的持久化轮次计数
│   └── modules/<id>.md     # 模块最新交接镜像
├── cache/
│   ├── search-index-v1.json     # BM25F 派生索引（可随时删除重建）
│   ├── auto-recall-stats.json   # 自动召回观测统计（派生）
│   └── brief-history.json       # 隐私安全的简报变化摘要（不含正文/notes）
├── usage.json               # accessCount / lastUsedAt 旁路统计（派生）
├── reviews/<backupId>/      # 可选归档备份与 manifest（用于回滚）
├── catalog.json            # 派生索引，可删可重建
└── brief.md                # 当前简报的人类可读镜像

.dsh/skills/                # 按需生成
├── module-<id>/SKILL.md
├── project-contracts/SKILL.md
└── project-memory/SKILL.md
```

`projectRoot` 是最近的、包含 `.git`（或已存在 `.dsh/project`）的祖先目录；都不存在时使用会话工作目录。

## 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `maxBriefChars` | `1200` | 简报预算（字符数，不是 token） |
| `maxRecallHits` | `5` | `project_recall` 默认条数（1–10） |
| `resumeBriefChars` | `300` | 压缩后 resume 简报预算 |
| `autoHandoff` | `true` | 每 `handoffEveryTurns` 轮刷新交接 |
| `handoffEveryTurns` | `10` | 周期性交接的轮次间隔 |
| `autoExport` | `true` | 写入后自动重导出技能 |
| `autoExportDelayMs` | `1500` | 去抖窗口（200–10000 毫秒） |
| `autoRecall` | `true` | 按当前消息/文件范围自动注入相关记忆 |
| `autoRecallMaxHits` | `2` | 每次自动召回最多条目数（1–5） |
| `autoRecallChars` | `360` | 自动召回正文的字符预算 |
| `autoRecallMinScore` | `4` | 自动召回最低分数（1–50；标题命中 6、标签 4、正文 2 / 每 token，scope 加 8） |
| `autoRecallLog` | `false` | 输出包含命中 id 与 score 来源字段的 info 日志 |
| `autoRecallStats` | `true` | 在 `cache/` 持久化自动召回派生统计 |
| `briefHistory` | `true` | 持久化隐私安全简报变化摘要（只有计数/标题，无正文或置顶 notes） |
| `subagentBriefChars` | `600` | 只读继承简报的字符预算（不超过 `maxBriefChars`） |
| `searchIndex` | `true` | 使用本地 BM25F 缓存；`false` 强制回退 Markdown 扫描 |
| `usageTracking` | `true` | 为可写会话维护 `usage.json` 访问统计旁路文件 |
| `reviewEnabled` | `false` | 允许 `project_review` 归档/恢复与 `/project prune --apply` |
| `reviewConfidenceThreshold` | `0.4` | 低置信度规则阈值（0–1），低于它的活跃条目可归档 |
| `auditStaleDays` | `180` | `stale-active` 审计的天数阈值 |
| `auditNoteAgeDays` | `30` | `unarchived-note` 审计与 `stale-note` 归档规则的天数阈值 |
| `worktreeAutoCleanupDays` | `0` | 自动关闭超过该天数且非活跃、干净的追踪 worktree（0 关闭） |
| `watchProjectFiles` | `true` | 递归监听项目状态直接编辑，失效缓存并按需触发自动导出 |
| `readOnly` | `false` | 只注入/检索，禁止所有工具、命令和自动写入 |

## 文档

- [使用指南](https://github.com/echothesky/dsh-project-control/blob/main/docs/USAGE.zh-CN.md) · [English guide](https://github.com/echothesky/dsh-project-control/blob/main/docs/USAGE.md)
- [设计定稿——v0.2 历史稿](https://github.com/echothesky/dsh-project-control/blob/main/docs/dsh-project-design.md)（当前行为以 README 和使用指南为准）
- 验证记录：[P0](https://github.com/echothesky/dsh-project-control/blob/main/docs/P0-verification.md)、
  [P1](https://github.com/echothesky/dsh-project-control/blob/main/docs/P1-verification.md)、
  [P2](https://github.com/echothesky/dsh-project-control/blob/main/docs/P2-verification.md)、
  [P0.5](https://github.com/echothesky/dsh-project-control/blob/main/docs/P0.5-verification.md)、
  [P3](https://github.com/echothesky/dsh-project-control/blob/main/docs/P3-verification.md)、
  [P4 worktree](https://github.com/echothesky/dsh-project-control/blob/main/docs/P4-worktree-verification.md)
- [0.5.1 发布说明](https://github.com/echothesky/dsh-project-control/blob/main/docs/RELEASE-0.5.1.md)、
  [0.5.0 发布说明](https://github.com/echothesky/dsh-project-control/blob/main/docs/RELEASE-0.5.0.md)、
  [0.4.0 发布说明](https://github.com/echothesky/dsh-project-control/blob/main/docs/RELEASE-0.4.0.md)、
  [0.3.0 发布说明](https://github.com/echothesky/dsh-project-control/blob/main/docs/RELEASE-0.3.0.md)、
  [0.2.0 发布说明](https://github.com/echothesky/dsh-project-control/blob/main/docs/RELEASE-0.2.0.md)、
  [变更日志](https://github.com/echothesky/dsh-project-control/blob/main/CHANGELOG.md)

## 开发

需要 Node `^22.19.0 || >=24.0.0`。回归测试使用 Node 内置测试运行器，只对两个 Host peer 模块做轻量替身，全新 checkout 无需安装依赖即可运行。

```sh
npm test
node --check index.js
node --check client.js
for f in lib/*.js; do node --check "$f"; done
npm pack --dry-run
```

内部模块位于 `lib/`（`store`、`search`、`brief`、`handoff`、`governance`、`skills`、`worktrees`、`subagent-binding`、`tools`、`web-api`、`io`、`lock`、`plugin`）；`index.js` 是稳定单入口，只重导出 `name`、`inject`、`apply`，公共类型在 `index.d.ts`。

用 Harness 插件管理器安装本地目录（`install_bundle` 指向绝对路径），然后关闭/开启 bundle 以重载 Host 代码。相同检查会在 GitHub Actions 的 Node 22、Node 24 上运行。

## 已知限制

- 契约正文仍是自由文本，破坏性影响传播依赖模块 `deps` 声明而非 import 图；结构化字段是可选元数据，旧条目无需迁移。
- BM25F 缓存是进程内派生状态；直接编辑 Markdown 会由监听器或下次召回按 mtime/size 对账发现。多进程同时写由进程内队列 + `.write.lock` 租约串行化；默认等待 30 秒超时，超过 120 秒未刷新租约按陈旧回收（JSON 记录 pid/host/token）。
- 归档默认关闭（`reviewEnabled: false`）且永不自动执行；审计报告只作提示，不会删除记忆。
- worktree 列表/关闭/清理是显式命令（可选按天自动清理默认关闭），脏或活跃 checkout 默认拒绝（需 `force: true`/`--force`）；分支只走非强制 `git branch -d`，未合并历史保留。实验性 `worktrees` 服务可选，否则 git 走 `ctx.subprocess`（最小组合回退 execFile）。
- 有 `ctx.fs` 时项目读取、列目录、stat、原子写与文件删除经其及解析后的 sandbox 策略；Node `fs` 仅保留为最小/测试宿主回退，以及该服务未暴露的操作（建空目录、symlink、worktree 记忆递归复制、锁文件 `open(wx)` 互斥）。
- `.dsh/project/` 直接编辑在 OS/Node 支持递归监听时由 watcher 触发缓存失效与自动导出；不支持时仍靠 TTL + mtime/size 对账在下次简报/召回发现，但不会立即自动导出。
- 无 `.git` 标记时，显式 `dsh-project-control-skills` provider 会向上查找到 `.dsh/project`，嵌套子目录会话仍可发现导出技能；其结果刻意不缓存。

## 许可

MIT — 见 [LICENSE](https://github.com/echothesky/dsh-project-control/blob/main/LICENSE)。
