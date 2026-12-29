# dsh-project-control 使用指南

版本：0.5.1 · 适用于 DeepSeek Harness 0.3.0-rc.3+（桌面版与 Web 版）
相关文档：[README](../README.md) · [English guide](USAGE.md) · [设计说明](dsh-project-design.md) · [变更日志](../CHANGELOG.md)

---

## 目录

1. [它是什么、解决什么问题](#1-它是什么解决什么问题)
2. [安装、升级与卸载](#2-安装升级与卸载)
3. [五分钟上手](#3-五分钟上手)
4. [核心概念](#4-核心概念)
5. [工具参考](#5-工具参考)
6. [命令参考](#6-命令参考)
7. [Web 面板](#7-web-面板)
8. [手工编辑与文件格式](#8-手工编辑与文件格式)
9. [配置与调优](#9-配置与调优)
10. [场景实战](#10-场景实战)
11. [故障排查](#11-故障排查)
12. [最佳实践](#12-最佳实践)
13. [数据、备份与迁移](#13-数据备份与迁移)
14. [附录：目录、API 与兼容性](#14-附录目录api-与兼容性)

---

## 1. 它是什么、解决什么问题

`dsh-project-control` 是一个 DeepSeek Harness 插件：把项目中最容易在长会话里丢失的状态——**决策及理由、约束、契约、模块归属、下一步**——以纯 Markdown/JSON 保存在 `<项目根>/.dsh/` 下，位于模型上下文之外。每一步请求前只把一段**精简简报**注入回去。

| 你遇到的痛点 | 插件做的事 |
|---|---|
| 压缩后只留通用摘要，决策的"为什么"丢了 | 状态存在文件里，压缩不影响；压缩结束写交接并在下一次请求注入 resume 简报 |
| 新会话从零开始，重复问同样的问题 | 首次请求自动注入项目/模块简报；需要细节时用 `project_recall` 检索 |
| 多个模块争抢一个上下文窗口 | 模块卡 + 按 cwd 绑定，会话只带自己模块的上下文 |
| 项目知识要么看不见，要么全量塞进 AGENTS.md | 小简报常驻 + 工具/关键词/技能按需加载 |
| 接口改动没人知道，集成时才发现 | `breaking` 契约会在依赖模块的简报里提示 |

**不做什么**：不做 embedding / 向量检索、不联网、不改写 system prompt、不写自定义 session 事件、不替代 `AGENTS.md` 的静态规范。

---

## 2. 安装、升级与卸载

### 2.1 前置条件

- DeepSeek Harness（桌面版或 `dsh web`），已加载插件管理器；
- Node.js 22.19+ 或 24+（与 Harness 一致）；
- 项目是普通目录即可；若想用 worktree 隔离，需要 Git 仓库和 `git` 命令。

### 2.2 安装

**方式 A：npm（推荐）**

```bash
dsh plugin --profile web add dsh-project-control
```

**方式 B：Git**

```bash
dsh plugin --profile web add git+https://github.com/echothesky/dsh-project-control.git
```

**方式 C：本地目录**（开发/试用）

```bash
dsh plugin --profile web add /absolute/path/to/dsh-project
```

也可以在 Harness UI 里：**Settings → Plugins → Add plugin**，搜索 `dsh-project-control`。

### 2.3 首次启动

安装后**重启一次应用**。原因：Harness 会在 Host 生命周期内缓存插件 manifest，「项目记忆」客户端标签要重启后才进入 boot graph。

验证：

1. Settings → Plugins 中出现 **项目记忆 / Project Memory**，状态为启用；
2. 打开任一会话，视图标签栏出现 **项目记忆**（位于 Chat、Trajectory、Context、Fleet 之后）；
3. 对模型说"记住：本项目用 pnpm"，确认它调用了 `project_remember`。

### 2.4 升级

```bash
# npm
dsh plugin --profile web update dsh-project-control@latest

# Git
dsh plugin --profile web add git+https://github.com/echothesky/dsh-project-control.git
```

- 仅 Host 代码变化：热重载即可（或关闭/开启 bundle）；
- `dsh.client` 声明变化：需要重启应用一次；
- 客户端 bundle 内容变化：刷新页面即可。

本地开发时重载插件（不重启）：

```text
Settings → Plugins → dsh-project-control 关闭 → 再开启
```

### 2.5 卸载与数据

```bash
dsh plugin --profile web remove dsh-project-control
```

卸载**不会删除** `<项目根>/.dsh/project/`，数据始终在文件里；重新安装后立即可用。

---

## 3. 五分钟上手

### 第 1 步：写入三条记忆

在聊天里分别说（或让模型自行判断调用）：

```text
记住：这个项目一律用 pnpm，不用 npm。
   → project_remember(type="constraint", title="包管理器统一用 pnpm", body="...")

记下这个决定：不用向量检索，几百条用关键词就够。
   → project_remember(type="decision", title="不引入向量检索", body="理由/替代方案/影响")
```

写入后，条目会出现在 `<项目根>/.dsh/project/entries/` 下，一条一个文件。

### 第 2 步：观察简报

下一次请求会收到一段注入（在日志里表现为一条带 `data-dsh-project="brief"` 的 `user/message`）：

```text
项目简报（自动生成；细节用 project_recall 查询）
目标：…
硬约束：
- 包管理器统一用 pnpm
最近决策：
- dec-… 不引入向量检索
索引：2 条（决策 1 / 约束 1 / …）· 用法：project_recall(query, type?, module?, limit?)
```

之后内容变化时会收到 `brief-update`；压缩后会收到 `resume`。

### 第 3 步：检索

```text
上次为什么不用向量检索？
   → project_recall(query="向量检索")
```

工具返回条目的 id、标题、摘要、路径，模型按需再 `read` 正文。

### 第 4 步：查看状态

```text
/project
```

输出条目计数、当前模块绑定、简报字节数、最近 5 条。

### 第 5 步：写一次交接

```text
/handoff 下一步：把 project_recall 接进面板
```

或让模型调用 `project_handoff`。文件写到 `.dsh/project/handoff/sessions/<session>.md`；绑定模块的会话还会镜像到 `.dsh/project/handoff/modules/<module>.md`，供同模块的新会话续作。

---

## 4. 核心概念

### 4.1 简报（brief）

- **分层**：项目层（目标、全局约束、模块地图）+ 模块层（模块目标、下一步、模块决策/约束/未决）。
- **预算**：按**字符数**（默认 1200），不是 token——中文不会被 4 字符/token 的启发式低估。
- **注入方式**：`agent/pre-step` 中作为带 source 的 `user/message` 追加；**不改写 system prompt**，因此前缀 KV cache 保留。
- **幂等**：每条注入带 digest；恢复的会话若历史里已有同 digest，不重复注入。
- **可压缩**：简报会随历史被压缩吞掉，这是预期行为；真相始终在文件里，压缩后由 resume 简报接上。
- **自动召回**：开启 `autoRecall` 时，用户消息关键词和 `scope`（当前模块/最近读写文件）匹配的活跃记忆会另外追加一条 `auto-recall` 提醒，最多 `autoRecallMaxHits` 条。

### 4.2 条目（entries）

一条一个 Markdown 文件，frontmatter + 正文。六种类型：

| type | 用途 | 常见 status |
|---|---|---|
| `decision` | 定论及理由、替代方案、影响 | `active` / `rejected` / `superseded` |
| `constraint` | 硬约束（技术、流程、合规） | `active` |
| `glossary` | 术语、缩写、领域概念 | `active` |
| `question` | 未决问题、待确认项 | `active` / `resolved`（写在标题里） |
| `contract` | 模块对外接口与变更 | `proposed` / `active` / `breaking` |
| `note` | 过程记录、验证结果、临时上下文 | `active` |

frontmatter 字段：`id`、`type`、`title`、`status`、`tags`、`created`、`updated`、`supersedes`、`superseded_by`、`scope`、`module`，以及可选的 `reviewAfter`、`expiresAt`、`confidence` 和仅契约使用的 `key`、`version`、`breaking`、`migration`。缺少新字段的旧条目无需迁移。

### 4.3 模块（modules）

模块卡 `.dsh/project/modules/<id>.md` 描述项目的一块：

- `path`：该模块占用的项目内目录，用于按 cwd 绑定；
- `owner`、`status`、`deps`、`goal`、`contract`（文本）、`nextStep`。

`project_module update` 会校验 `deps`：依赖必须指向已存在模块，自依赖会被拒绝，环依赖会在写盘前报出完整有向路径（例如 `module dependency cycle: beta → gamma → beta`）。

**会话绑定优先级**：

1. 显式绑定（`/module use <id>` 或 `project_module action=bind`，写入 `sessions.json`）；
2. 会话 cwd 所在的最长模块 `path`；
3. 项目级（未绑定 = 集成会话）。

**模块层简报**只包含本模块的目标/下一步/决策/约束/未决，以及依赖模块的 breaking 契约。未绑定的会话只看到项目级条目和模块地图；要检索模块自己的记忆，请绑定模块，或给 `project_recall` 传 `module: "*"`。

**子代理与团队。** `origin: "subagent"` 或委托深度大于 0 的子会话会继承父会话模块绑定（父会话不在线时读取它持久化的显式绑定）。它收到受 `subagentBriefChars` 限制的只读 `inherited` 简报，并在继承范围内启用自动召回。这些会话不能写记忆、写交接、修改/打开模块或执行非 dryRun 的导出；读取、检索与导出 dryRun 仍可用。侧对话和 rewind 子会话保持原来的不注入行为。

### 4.4 契约（contracts）

契约是 `type: contract` 的条目，状态三选一：

- `proposed`：提案中；
- `active`：当前生效；
- `breaking`：破坏性变更（不兼容）。

契约可在保留自由 Markdown 正文的同时携带结构化元数据：

| 字段 | 含义 |
|---|---|
| `key` | 稳定接口键，例如 `billing-api` |
| `version` | 可选版本标签，例如 `2.0.0` |
| `breaking` | 破坏性变更摘要 |
| `migration` | 迁移步骤 |

`project-contracts` 按模块依赖拓扑顺序输出（被依赖模块在前，项目级最前），同组按 key/id 排序，因此只更新时间戳或仅重写模块卡不会打乱技能内容。

`breaking` 契约会出现在**本模块**和**所有 `deps` 声明了它的模块**的简报里，形如：

```text
依赖契约变更：
- docs 条目默认归属模块（破坏性变更）
```

未绑定的集成会话会看到全部 breaking 契约（`契约告警`）。

### 4.5 交接（handoff）

每个会话写入 `handoff/sessions/<session>.md`，记录：目标、模块、下一步、契约、未决问题、最近决策、活跃文件（项目内相对路径，最近 5 个）、最近用户指令。绑定模块的会话还会把最新快照镜像到 `handoff/modules/<module>.md`，同模块的新会话可以接续，而未绑定的无关会话不会看到。周期性交接计数保存在 `handoff/sessions/<session>.turns.json`，插件重启后继续累计。

**触发**：

- `compaction/end`（自动，推荐）；
- 每 `handoffEveryTurns` 轮（默认 10）；
- 手动 `/handoff` 或 `project_handoff`。

压缩后下一次请求会注入 `resume` 简报（默认 ≤300 字）：目标、模块、下一步、活跃文件、最近决策、契约变更。

### 4.6 技能（skills）

`project_export` 在 `<项目根>/.dsh/skills/` 生成：

```
module-<id>/SKILL.md        每个模块一份：目标、结构化契约、下一步、近期决策/约束/未决
project-contracts/SKILL.md  按模块依赖顺序稳定输出的结构化契约总览
project-memory/SKILL.md     工具/命令/目录使用说明
```

只有名称+描述常驻技能目录；正文在模型调用 `skill` 工具时加载。写入条目或模块后会自动去抖重导出（默认 1.5s）。
插件还注册显式 `dsh-project-control-skills` provider：从查询 cwd 向上找最近的 `.git` 或 `.dsh/project`，扫描该根下 `.dsh/skills`，因此无 `.git` 标记的嵌套会话仍能发现导出技能；结果为故意非缓存，直接重导出后立即生效。

### 4.7 数据即文件

| 路径 | 作用 |
|---|---|
| `.dsh/project/brief.notes.md` | 人工置顶的目标/铁律（建议 ≤300 字） |
| `.dsh/project/entries/<type>/<id>.md` | 条目 |
| `.dsh/project/modules/<id>.md` | 模块卡 |
| `.dsh/project/sessions.json` | 会话→模块的显式绑定 |
| `.dsh/project/worktrees.json` | 追踪的隔离 worktree：会话、模块、分支、路径、基准提交 |
| `.dsh/project/.write.lock` | 跨进程写锁租约（释放后移除的瞬态文件） |
| `.dsh/project/handoff/sessions/<session>.md` | 会话级交接（权威来源） |
| `.dsh/project/handoff/sessions/<session>.turns.json` | 周期性交接的持久化计数 |
| `.dsh/project/handoff/modules/<module>.md` | 模块最新交接镜像 |
| `.dsh/project/catalog.json` | 派生索引，可删可重建 |
| `.dsh/project/brief.md` | 当前简报的人类可读镜像 |
| `.dsh/project/cache/search-index-v1.json` | 派生 BM25F 索引，删除即重建 |
| `.dsh/project/cache/auto-recall-stats.json` | 自动召回观测统计（派生） |
| `.dsh/project/cache/brief-history.json` | 隐私安全简报变化摘要（只有计数/id/截断标题） |
| `.dsh/project/usage.json` | `accessCount` / `lastUsedAt` 旁路统计，不改写条目 |
| `.dsh/project/reviews/<backupId>/` | 可选归档备份与恢复 manifest |
| `.dsh/backups/project-control-migrate-*/` | `project_migrate` apply 创建的迁移前备份与 manifest |
| `.dsh/skills/` | 导出的技能 |

项目根 = 最近的、包含 `.git` 或已存在 `.dsh/project` 的祖先目录；都没有时用会话 cwd。

---

## 5. 工具参考

模型可通过以下工具操作记忆库。你通常不需要手写参数，直接说"记住……""查一下……"即可。

### 5.1 `project_remember`

写入一条记忆。

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `type` | enum | ✅ | `decision`/`constraint`/`glossary`/`question`/`contract`/`note` |
| `title` | string | ✅ | 一句话结论，≤80 字符 |
| `body` | string | ✅ | Markdown 正文，≤4000 字符 |
| `tags` | string[] | | ≤8 个检索标签 |
| `status` | enum | | `active`（默认）/`rejected`/`proposed`/`breaking` |
| `supersedes` | string[] | | 被本条目取代的 id，旧条目自动标记 `superseded` |
| `scope` | string[] | | 路径前缀、路径 glob（`*`、`?`、`**`）、模块 id 或 `tag:<模块标签>`；命中最近读写文件或绑定模块时提升召回排序，并触发自动召回 |
| `module` | string | | 所属模块 id；默认会话绑定模块，`"none"` 表示项目级 |
| `reviewAfter` | ISO 字符串 | | 应复查时间；到期只进入审计报告，不会让条目过期 |
| `expiresAt` | ISO 字符串 | | 到期后退出简报、普通召回与自动召回；显式 `status` 仍可检索 |
| `confidence` | number | | 可选 0–1 置信度；低置信度活跃条目可被 review/prune 规则选中 |
| `key`、`version`、`breaking`、`migration` | string | | 仅 `type: "contract"` 可用的结构化接口元数据；其他类型传非空值会报错 |

返回：`{ id, path, type, entries, briefChars, module }`。

示例：

```json
{
  "type": "decision",
  "title": "简报预算按字符数，不按 token",
  "body": "## 决策\n简报预算以字符数为准（默认 1200 字）。\n\n## 理由\n4 字符/token 的启发式会低估中文。\n\n## 替代方案\n按 token 预算 → 中文场景易超窗，否决。\n\n## 影响\nCJK 项目的默认配置。",
  "tags": ["context", "budget"],
  "module": "host-core"
}
```

### 5.2 `project_recall`

按关键词检索条目摘要。

| 参数 | 类型 | 说明 |
|---|---|---|
| `query` | string | 关键词；由本地 BM25F 排序（中文字/二元组索引、ASCII 词元、字段权重），整词门控保持原有短语精度 |
| `type` | enum | 限定类型 |
| `tags` | string[] | 任一标签命中 |
| `status` | enum | 默认只查 `active`；可传 `rejected`、`superseded` 或 `any`；未显式传 `status` 时隐藏过期活跃条目，显式传 `status` 时包含它们 |
| `limit` | number | 1–10，默认 5 |
| `includeBody` | boolean | 返回单条 ≤800 字正文 |
| `module` | string | 模块 id / `"*"` 跨模块 / `"none"` 仅项目级；默认当前绑定模块 |

返回：`{ hits: [{id,type,title,status,tags,summary,path,module,updated}], total, hint }`。

> 检索只返回摘要和路径，不返回全文——模型需要细节时会 `read` 对应文件。

本地索引是派生缓存：按 mtime+size 对账增量更新，缓存缺失/损坏会自动从 Markdown 重建；`searchIndex: false` 或索引不可用时自动回退原始扫描实现。可写会话会在 `usage.json` 旁路文件更新 `accessCount` / `lastUsedAt`，只读与子代理会话不会写缓存、访问统计或自动召回统计。过期条目留在磁盘供历史检索与审计，但默认不进入简报、普通召回和自动召回。

### 5.3 `project_handoff`

写交接快照。

| 参数 | 类型 | 说明 |
|---|---|---|
| `nextStep` | string | 下一步（≤200 字符） |
| `note` | string | 作为下一步的补充文本（`nextStep` 缺省时使用） |
| `injectResume` | boolean | 强制下一次请求注入 resume 简报 |

返回：`{ path, generated, reason, nextStep, activeFiles, openQuestions }`。

### 5.4 `project_module`

管理模块卡与会话绑定。

| `action` | 额外参数 | 说明 |
|---|---|---|
| `list` | — | 列出模块、条目数与契约 |
| `get` | `id` | 查看单张模块卡 |
| `update` | `id` + 任意字段 | 新建或更新模块卡 |
| `bind` | `id` 或 `"none"` | 显式绑定/解绑当前会话 |
| `open` | `id`、`worktree?` | 新建模块会话（可选 Git worktree 隔离） |
| `worktrees` | — | 列出追踪的 worktree 及 exists/dirty/live/stale/age 标记 |
| `close` | `id`（模块 id）或 `sessionId`，可选 `force` | 关闭一个追踪 worktree；脏/活跃默认拒绝 |

`update` 可写字段：`title`、`path`、`owner`、`status`（planned/active/paused/done）、`deps`、`goal`、`contract`、`nextStep`、`tags`。`deps` 必须指向已有模块；自依赖与环依赖会带完整路径报错且不改写模块卡；`list` 会附带手工编辑造成的依赖错误。
`worktrees` 在 `.dsh/project/worktrees.json` 记录 sessionId、模块、分支、checkout 路径、基准提交与创建时间。`close` 先检查 `git status`（忽略插件自有的 `.dsh` 记忆挂载），发现未提交改动或会话仍活跃时默认拒绝（需显式 `force: true`）；随后执行 `git worktree remove`（仅 force 时强制）和非强制 `git branch -d`，所以未合并的分支历史会保留。若路径已消失则清理陈旧 worktree 管理元数据；同一模块有多个追踪项时必须传 `sessionId`。

示例：

```json
{ "action": "update", "id": "host-core", "title": "插件宿主核心",
  "path": "packages/dsh-project", "owner": "lead", "deps": ["docs"],
  "goal": "Host 半实现", "nextStep": "补集成测试" }
```

### 5.5 `project_export`

导出技能。

| 参数 | 说明 |
|---|---|
| `target` | `all`（默认）/`modules`/`contracts`/`project` |
| `module` | 只导出某个模块 |
| `dryRun` | 只返回文件清单，不写盘 |

返回：`{ written: [{name,path}], hint }`。

### 5.6 `project_audit`

只读健康报告，不写盘、不删除。可选 `maxIssues`（1–500，默认 100）只限制渲染条数。返回 `{ok, checkedAt, entries, modules, summary:{total,errors,warnings,infos}, issues:[{code,severity,message,entryId,module,path}]}`。

覆盖代码：

- 生命周期：`expired-active`、`review-due`、`stale-active`、`unarchived-note`、`invalid-date`、`invalid-confidence`、`empty-body`；
- 重复：`duplicate-id`、`duplicate-title`、`duplicate-body`、`near-duplicate`（字符三元组 Jaccard ≥ 0.82）；
- 链接/模块：`broken-supersedes`、`broken-superseded-by`、`superseded-without-link`、`unknown-module`、`orphan-module`；
- 依赖：`unknown-dependency`、`self-dependency`、`dependency-cycle`。

### 5.7 `project_review`

| 参数 | 说明 |
|---|---|
| `action` | `report`（默认，只读预览）/ `apply` / `restore` |
| `rules` | report/apply 的规则：`expired`、`low-confidence`、`stale-note`；默认 `expired` + `low-confidence` |
| `backupId` | restore 必填，来自 apply 的返回值 |

预览始终可用，列出候选 id 与命中规则。`apply` / `restore` 需要 `reviewEnabled: true` 且为可写会话，只读/子代理会被拒绝。`apply` 先把选中文件完整复制到 `.dsh/project/reviews/<backupId>/entries/...` 并写 `manifest.json`，再从权威 `entries/` 移除；`restore` 遇到同名但内容不同的文件会拒绝，成功后写回原条目并保留备份/manifest 供审计。

### 5.8 `project_migrate`

| 参数 | 说明 |
|---|---|
| `action` | `report`（默认，只读）/ `apply` |

检查 `sessions.json`、`catalog.json`、`usage.json`、`cache/auto-recall-stats.json`、`cache/brief-history.json` 与派生检索索引是否缺失/旧版/过时 `schemaVersion`。`report` 返回文件列表与变更但不写盘。`apply` 需要可写会话，先把每个受影响文件复制到 `.dsh/backups/project-control-migrate-*/` 并写 manifest，再原子写入当前 `schemaVersion: 1` 文件（旧版派生检索索引删除重建）。过程幂等，已最新的状态报告无需迁移。

---

## 6. 命令参考

| 命令 | 作用 |
|---|---|
| `/project` | 查看状态：条目计数、模块绑定、简报字数、最近条目 |
| `/project export [all\|modules\|contracts\|project]` | 重新导出技能 |
| `/project doctor` 或 `/project audit` | 只读审计报告；只读/子代理会话也可用 |
| `/project prune [规则]` | 预览可归档条目，不写盘 |
| `/project prune --apply [规则]` | 按规则归档并保留备份；需要 `reviewEnabled: true` |
| `/project restore <backupId>` | 恢复一批归档；需要 `reviewEnabled: true` |
| `/handoff [下一步说明]` | 写交接快照 |
| `/module` 或 `/module list` | 列出模块与当前绑定 |
| `/module use <id>` | 把当前会话绑定到模块 |
| `/module use none` | 清除显式绑定（回到 cwd 规则） |
| `/module open <id>` | 新开一个绑定到该模块的会话 |
| `/module open <id> --worktree` | 在独立 Git worktree 中打开模块会话 |
| `/module worktrees` | 列出追踪的 worktree、live/dirty/stale 状态与年龄 |
| `/module close <模块\|sessionId> [--force]` | 关闭追踪 worktree；执行脏/活跃保护 |

命令只作用于当前会话，不创建模型消息。

---

## 7. Web 面板

位置：会话标签栏 → **项目记忆 / Project**（order 40，排在 Context/Fleet 之后）。

内容：

- **统计条**：条目数、模块数、简报字数、当前绑定（模块 + 来源）；
- **最近交接卡**：生成时间、reason、下一步、活跃文件；
- **模块依赖图**：按模块 `deps` 绘制 SVG 节点/箭头；breaking 契约提供方红色、位于破坏性依赖链上的模块高亮，并列出受影响的链路与契约；环依赖、自依赖、悬空依赖显示在红色错误框；
- **自动召回面板**：显示开关、max hits/chars/min score/log 标记，以及检查、含关键词、注入提醒、条目数、零命中、去重跳过、压缩后恢复统计；列出最近注入条目 id、score 与来源字段名（不展示原始提示词）；
- **最近简报变化**：显示时间、form（`brief`/`brief-update`/`resume`）、字数、活跃计数，以及决策/问题/契约标题的增删；旁路文件永不保存正文或置顶 `brief.notes.md` 文本；
- **编辑表单**：新增条目、编辑、取代、否决、恢复、标记过时、预览 diff、保存/取消、重新导出技能。表单可编辑类型/状态/模块、标题/正文 Markdown、标签/scope 列表、置信度、复查/过期时间及契约结构化字段。取代会创建新条目指向旧 id 并把旧条目标记 superseded；
- **交互反馈**：按钮、筛选 chip 与条目行都有悬停、按下、键盘 `focus-visible`、禁用和加载态；chip 使用 `aria-pressed` 并带勾选标记，条目行使用 `aria-expanded`/`aria-busy`。异步按钮在被点击的控件上显示 spinner 与对应文案、阻止重复点击，并以固定在视口内可关闭的提示报告完成（成功 `role=status` 约 5 秒后自动消失，错误 `role=alert` 保留到关闭）。打开编辑器会滚动到可见位置并聚焦标题；预览/保存会展示 diff 面板。`prefers-reduced-motion` 下减少动效；
- **搜索框**：匹配 id/标题/摘要/标签/模块/key/scope；
- **类型筛选**：全部、决策、约束、术语、问题、契约、笔记；
- **模块筛选**：全部模块 / 单个模块；
- **条目行**：类型/状态/模块徽章、id、更新时间、标签、`scope`、置信度、复查/过期时间（到期/已过期高亮）、召回次数与最近使用时间、摘要；点击展开结构化契约字段与完整正文；
- **刷新按钮**：重新拉取。

读取路由保持只读；写入经 `POST /dsh-project/api/mutate`，JSON 形如 `{sessionId, action, id?, entry?, target?, ...}`，action 支持 `preview`、`create`、`update`、`reject`、`restore`、`mark-stale`、`supersede`、`export`。预览返回逐行 diff 不落盘。DSH WebServer 已用 HttpOnly Cookie + Host/Origin/Sec-Fetch-Site 保护全部路由（显式 `auth: 'required'`）；写 handler 额外要求 owner peer、精确 JSON Content-Type、64 KiB 请求体上限及同源 `x-dsh-project-api: mutate` 请求头，并复用 `assertWritable`（只读/子代理写操作 403）、项目内队列+跨进程锁与原子写。浏览器不能提交项目根或文件路径。数据来自 Host `/dsh-project/api/*`。

首次安装后标签不出现 → 重启一次应用；之后 bundle 内容更新 → 刷新页面。

---

## 8. 手工编辑与文件格式

所有文件都可以手工编辑。`watchProjectFiles: true`（默认）时递归监听器会在条目、模块、`brief.notes.md`、`sessions.json` 或交接文件直接变化后失效简报/模块/检索缓存，并在 `autoExport` 开启时安排自动导出。若运行时/平台不支持递归监听，TTL 与 mtime/size 对账仍会在下次查询看到修改，但不会立即自动导出，可执行 `/project export` 或调用 `project_export`。

### 8.1 brief.notes.md

```markdown
目标：为团队提供一个可检索的项目记忆库。
铁律：只用本地文件，不引入向量检索；不写自定义 session 事件。
当前阶段：v0.2.0 已发布。
```

建议 ≤300 字；这段会原样进入简报的目标段。

### 8.2 条目模板

```markdown
---
id: dec-20261022-101500-a1b2
type: decision
title: 简报预算按字符数，不按 token
status: active
tags: [context, budget]
created: 2026-10-22T10:15:00.000Z
updated: 2026-10-22T10:15:00.000Z
supersedes: []
superseded_by: null
scope: []
module: host-core
key: null
version: null
breaking: null
migration: null
reviewAfter: null
expiresAt: null
confidence: null
---

## 决策
…

## 理由
…

## 替代方案
…

## 影响
…
```

**取代旧条目**：新条目的 `supersedes` 填旧 id，写入后旧条目自动变成 `status: superseded` + `superseded_by: <新id>`。

### 8.3 模块卡模板

```markdown
---
id: host-core
title: 插件宿主核心
path: packages/dsh-project
owner: lead
status: active
deps: [docs]
tags: [host]
updated: 2026-10-22T10:00:00.000Z
---

## 模块目标
…

## 对外提供
…

## 当前下一步
…
```

`path` 用于 cwd 绑定：会话工作目录位于该路径下时自动绑定。可以没有 `path`，此时只能显式绑定。

### 8.4 契约条目示例

```markdown
---
id: ctr-20261022-110000-c3d4
type: contract
title: 模块卡格式与固定小节契约
status: active
tags: [contract, modules]
module: docs
key: docs-card-format
version: 1.0.0
breaking: null
migration: null
reviewAfter: null
expiresAt: null
confidence: 0.9
---

## 接口
- 模块卡路径：`.dsh/project/modules/<id>.md`
- 固定小节：模块目标、对外提供、当前下一步

## 约束
字段名与顺序保持稳定；新增字段必须向后兼容。
```

破坏性变更把 `status` 改成 `breaking`，填写结构化 `breaking` 摘要与 `migration` 迁移步骤（会进入 `project-contracts` 技能），同时保留自由正文描述接口语义。旧条目无需补字段。

### 8.5 sessions.json

一般通过命令/工具写入，不建议手改：

```json
{
  "schemaVersion": 1,
  "sessions": {
    "session-xxxx": { "module": "host-core", "updated": "2026-10-22T10:00:00.000Z" }
  }
}
```

### 8.6 handoff/

交接按会话生成在 `handoff/sessions/<session>.md`；绑定模块的会话还会镜像到 `handoff/modules/<module>.md`。两者可读、可参考，但手工改会在该会话下一次交接时被覆盖。`handoff/latest.md` 是旧版位置，仅当其中 `session` 与当前会话一致时兼容读取。

### 8.7 要不要提交进 Git

- `.dsh/project/` 建议提交：团队共享记忆、可 review、可回溯；
- `.dsh/skills/` 是派生产物，提交或 gitignore 都可以（建议提交，便于 code review 看到技能内容）；
- `catalog.json`、`cache/`、`usage.json` 是派生状态，可提交也可忽略（可重建）；
- `reviews/<backupId>/` 是归档备份与 manifest，回滚前请保留本地；
- 不要把敏感信息写进记忆库——它会进 Git。

---

## 9. 配置与调优

配置在 bundle patch 的 `dsh-project` 行：

```yaml
- id: dsh-project
  name: dsh-project-control
  config:
    maxBriefChars: 1200
    maxRecallHits: 5
    resumeBriefChars: 300
    autoHandoff: true
    handoffEveryTurns: 10
    autoExport: true
    autoExportDelayMs: 1500
    autoRecall: true
    autoRecallMaxHits: 2
    autoRecallChars: 360
    autoRecallMinScore: 4
    autoRecallLog: false
    autoRecallStats: true
    briefHistory: true
    subagentBriefChars: 600
    searchIndex: true
    usageTracking: true
    reviewEnabled: false
    reviewConfidenceThreshold: 0.4
    auditStaleDays: 180
    auditNoteAgeDays: 30
    worktreeAutoCleanupDays: 0
    watchProjectFiles: true
    readOnly: false
```

| 字段 | 默认 | 调优建议 |
|---|---|---|
| `maxBriefChars` | 1200 | 短会话/小项目可降到 600–800；大型多模块项目可升到 1600，但注意每轮都付费 |
| `maxRecallHits` | 5 | 条目多、查询宽泛时可保持 5；召回差时让模型加 `includeBody` 或换关键词 |
| `resumeBriefChars` | 300 | 压缩频繁时可适当加大到 400，仍建议 ≤500 |
| `autoHandoff` | true | 轮次很高但很少压缩的项目可关掉，改成手动 `/handoff` |
| `handoffEveryTurns` | 10 | 长任务可降到 5；短任务可保持 10 |
| `autoExport` | true | 不想让写操作触发磁盘写入时可关掉，改手动导出 |
| `autoExportDelayMs` | 1500 | 批量写入多时可加大到 3000，减少重复导出 |
| `autoRecall` | true | 关掉后只靠显式 `project_recall` |
| `autoRecallMaxHits` | 2 | 上下文很小的会话可降到 1；需要更宽召回可升到 3–5 |
| `autoRecallChars` | 360 | 自动召回正文的字符预算，建议不超过 `maxBriefChars` |
| `autoRecallMinScore` | 4 | 想压掉仅正文命中噪声可升到 6–8；过稀才降到 2–3；scope 命中加 8 |
| `autoRecallLog` | false | 开启后每次检查输出 info 日志：tokens 数、命中 id、score 来源字段 |
| `autoRecallStats` | true | 将派生统计写入 `cache/auto-recall-stats.json`；设 false 关闭写入 |
| `briefHistory` | true | 将隐私安全简报摘要写入 `cache/brief-history.json`；设 false 关闭 |
| `subagentBriefChars` | 600 | 子代理/团队继承只读简报的字符预算（不超过 `maxBriefChars`） |
| `searchIndex` | true | 本地 BM25F 索引；设 false 可强制回退 Markdown 扫描用于排障 |
| `usageTracking` | true | 维护 `usage.json` 的 `accessCount` / `lastUsedAt`，不会改写条目内容 |
| `reviewEnabled` | false | 必须为 true 才允许 `project_review` 归档/恢复和 `/project prune --apply`；预览不受影响 |
| `reviewConfidenceThreshold` | 0.4 | 活跃条目置信度低于该值时成为 `low-confidence` 归档候选 |
| `auditStaleDays` | 180 | `stale-active` 审计天数阈值 |
| `auditNoteAgeDays` | 30 | 活跃笔记 `unarchived-note` 审计及 `stale-note` 归档规则天数阈值 |
| `worktreeAutoCleanupDays` | 0 | >0 时按小时间隔自动关闭超过该天数的非活跃、干净追踪 worktree；脏项保留 |
| `watchProjectFiles` | true | 递归监听直接编辑并失效缓存/触发自动导出 |
| `readOnly` | false | 设为 true 后只注入/检索：所有工具、命令和自动写入都被禁止（`project_export` 的 dryRun 仍可用） |

---

## 10. 场景实战

### 10.1 日常长任务：什么时候记

建议记录：

- **定论**：选了哪个方案、为什么、否决了什么（`decision`）；
- **硬约束**：技术栈、目录规范、合规要求（`constraint`）；
- **接口约定**：模块对外提供什么、怎么变（`contract`）；
- **悬而未决**：需要人拍板的问题（`question`）；
- **术语**：容易歧义的缩写/领域词（`glossary`）。

不建议记录：临时命令输出、能从代码直接看出来的一次性事实、会频繁变化的进度数字。

对模型说：

```text
把刚才这个决定记下来，带上理由和否决的替代方案。
```

### 10.2 压缩之后续作

1. 执行 `/compact`（或等自动压缩）；
2. 压缩结束后下一次请求会出现 `resume` 简报，当前会话的 `handoff/sessions/<session>.md` 中 `reason` 为 `compaction`；
3. 若 resume 信息不够，让模型 `read .dsh/project/handoff/sessions/<session>.md` 或 `project_recall`。

### 10.3 手动交接 / 换会话

```text
/handoff 下一步：实现 project_recall 的分页
```

同模块的新会话开场可以直接说：

```text
读一下 .dsh/project/handoff/modules/<module>.md，按里面的下一步继续。
```

或者让模型调用 `project_handoff(injectResume=true)`，下一次请求自动带 resume 简报。

### 10.4 模块化开发

1. **拆分模块**：让模型根据目录/职责提出 3–12 个模块，`project_module action=update` 建卡（`path` 必填）；
2. **绑定会话**：在模块目录下开会话（自动按 cwd 绑定），或 `/module use <id>`；
3. **并行开发**：
   - 多个会话分别绑定不同模块；
   - 高冲突风险的模块用 `/module open <id> --worktree` 开隔离 checkout；
   - Agent Teams 场景下把模块简报告诉 teammate，并让任务 `write_scopes` 对齐模块路径；
4. **契约变更**：改接口时写 `type=contract, status=breaking` 的条目，依赖模块的会话下一次请求就能看到提示；
5. **集成会话**：`/module use none` 回到项目级，查看全部 breaking 契约、跑测试、合并。

### 10.5 让 agent 养成记录习惯

在 `brief.notes.md` 写行为约定，例如：

```text
每次确认一个技术决策后，调用 project_remember(type="decision") 记录理由与替代方案。
改接口前先写 contract 条目；跨模块改动前检查依赖契约。
```

因为这段每轮都在简报里，模型会持续遵守。

### 10.6 与 AGENTS.md 的分工

| 内容 | 放在 |
|---|---|
| 代码风格、目录规范、提交约定（静态） | `AGENTS.md` |
| 决策、理由、契约、进度、未决问题（动态） | `.dsh/project/` |

不要把动态状态塞进 `AGENTS.md`：它每轮都全文付费，而且不会随工作更新。

### 10.7 与 dsh-context 配合

装了 `dsh-context` 时，可以在 Context 面板看到简报占用了多少 token、压缩前后构成变化，用来判断 `maxBriefChars` 是否合适。

---

## 11. 故障排查

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 完全没看到简报注入 | 没有 `.dsh/project`；或没有条目；或侧对话/rewind 子会话（按设计跳过）；或插件未启用 | 先写一条记忆；检查 Settings→Plugins；在根会话、模块会话或子代理会话里观察 |
| 首次请求没有简报 | 首步没有用户消息（不会凭空开步） | 先发一条消息，下一步就会注入 |
| 简报里没有某条记忆 | 条目 `status` 不是 `active`；属于其他模块；被优先级截断 | 检查 status/module；临时调大 `maxBriefChars` |
| 简报太长/太短 | 预算或截断顺序 | 调 `maxBriefChars`；目标/铁律放 `brief.notes.md` |
| 模块绑定不对 | cwd 不在模块 `path` 下；显式绑定残留 | `/module list` 查看；`/module use <id>` 或 `use none` |
| breaking 契约没提示 | 当前模块未绑定；`deps` 未声明提供方模块；契约 `module` 写错；status 不是 breaking | 检查模块卡 `deps` 与契约 frontmatter |
| 技能没出现 | 未导出；导出目标不对；skill watcher 未刷新；项目根无 `.git` 且 cwd 是子目录 | `project_export`；刷新页面；从项目根部开会话 |
| 面板不显示 | 首次安装未重启；客户端 bundle 变更未刷新；Settings→Plugins 有加载错误 | 重启一次；刷新页面；看错误并重试 |
| 写入失败 | `readOnly: true`；文件权限；路径不存在 | 检查配置与目录权限 |
| `/module open --worktree` 失败 | 不是 Git 仓库；没有 `git`；路径不存在 | 确认仓库与模块 `path`；非 Git 项目改用普通 `open` |
| 交接没触发 | 没发生压缩且轮次未到；`autoHandoff: false` | 手动 `/handoff`；检查配置 |
| resume 没出现 | 压缩未结束；插件刚重载（内存态丢失）；首步无消息 | 再等一轮；手动 `project_handoff(injectResume=true)` |
| 同名条目重复 | 模型重试写入 | 用 `supersedes` 合并；检索后手工清理旧条目 |
| 某条记忆突然召回不到 | `expiresAt` 已到期（退出简报/普通召回/自动召回）；或状态非 active；或属于其他模块 | `project_recall(status:"active"/"any")` 显式查看；需要保留就续期，或 `project_review` 归档/回滚 |
| 自动召回太吵或太少 | 阈值/停用词/预算不合适 | 打开 `autoRecallLog` 和面板统计看 score 来源；调 `autoRecallMinScore`、`autoRecallMaxHits`、`autoRecallChars`，或 `autoRecall:false` |
| `project_review`/`/project prune --apply` 被拒 | `reviewEnabled` 默认 false；或会话只读/子代理；或 `backupId` 错误 | 配置 `reviewEnabled: true`；在可写根会话执行；先用预览确认候选 |
| 依赖校验报环/未知模块 | `deps` 指向自己、不存在模块或形成环 | 按错误中的完整路径调整 `deps`；`/project doctor` 可检查手工改出的非法图 |

---

## 12. 最佳实践

1. **一条一事**：一个条目只表达一个决策/约束/契约。
2. **标题就是结论**：例如"简报按字符数预算"，而不是"关于预算的讨论"。
3. **决策四段式**：决策 / 理由 / 替代方案 / 影响——这是压缩后最需要保留的信息。
4. **契约写迁移**：`breaking` 条目必须写清"怎么改"。
5. **标签 3–5 个**：用稳定的领域词，不用句子。
6. **用 supersede 而不是改写历史**：保留演进轨迹。
7. **常驻信息精简**：只有目标/铁律/硬约束进 `brief.notes.md`，其余交给模块卡和条目。
8. **模块不超过 12 个**：单模块 <1000 行时，协调成本会超过收益。
9. **定期导出技能**：自动导出默认开启；改完大量条目后可手动 `project_export`。
10. **敏感信息不入库**：记忆库通常会提交进 Git。

---

## 13. 数据、备份与迁移

- **备份**：复制 `<项目根>/.dsh/project/` 即可（或随仓库提交）。
- **迁移**：把整个 `.dsh/` 目录带到新机器/新克隆即可，无需数据库。
- **多项目**：每个项目各自维护 `.dsh/project/`，互不影响。
- **卸载插件**：数据保留。
- **重建索引**：删除 `catalog.json`、`.dsh/project/cache/`、`.dsh/project/usage.json` 与 `.dsh/skills/` 后重新导出即可；召回会按需从 Markdown 重建 BM25F 索引，面板统计也会重新累计，权威条目文件不受影响。
- **归档回滚**：归档批次及其 manifest 在 `.dsh/project/reviews/`；在 `reviewEnabled: true` 时用 `project_review` 或 `/project restore <backupId>` 恢复。确认无需回滚前不要删除 `reviews/`。
- **Schema 迁移**：先 `project_migrate({action:"report"})` 查看；`apply` 先把每个旧/过时状态或缓存文件备份到 `.dsh/backups/project-control-migrate-*/`，再写入 `schemaVersion: 1`。`catalog.json`、`usage.json`、召回统计、简报历史与检索索引都是派生状态；权威 Markdown 条目无需补字段。
- **跨进程锁**：`.write.lock` JSON 租约记录 pid/host/token，持有者定时刷新 mtime；默认等待最多 30 秒，超过 120 秒未刷新的租约按陈旧改名回收。存在 `ctx.fs` 时项目内容读取/列目录/原子写/删除走其解析后的 `sandboxPolicy`；Node `fs` 仅保留回退，并仍负责 fs 接口没有的锁 `open(wx)`、建目录、symlink/copy 原语。

---

## 14. 附录：目录、API 与兼容性

### 14.1 目录速查

```
<projectRoot>/.dsh/
├── project/
│   ├── brief.notes.md
│   ├── entries/{decision,constraint,glossary,question,contract,note}/
│   ├── modules/
│   ├── sessions.json
│   ├── worktrees.json
│   ├── .write.lock（瞬态）
│   ├── handoff/sessions/<session>.md
│   ├── handoff/sessions/<session>.turns.json
│   ├── handoff/modules/<module>.md
│   ├── cache/search-index-v1.json
│   ├── cache/auto-recall-stats.json
│   ├── cache/brief-history.json
│   ├── usage.json
│   ├── reviews/<backupId>/manifest.json + entries/...
│   ├── catalog.json
│   └── brief.md
└── skills/
    ├── module-<id>/SKILL.md
    ├── project-contracts/SKILL.md
    └── project-memory/SKILL.md
```

### 14.2 HTTP API（面板使用）

| 路由 | 参数 | 返回 |
|---|---|---|
| `GET /dsh-project/api/state` | `sessionId` | 项目目录、条目计数、条目列表（含生命周期/契约/访问统计字段）、模块（含 deps/tags）、绑定、简报、交接、`graph`（节点/边/breakingChains/errors）与 `autoRecall` 统计/配置 |
| `GET /dsh-project/api/entry` | `sessionId`、`path=entries/<type>/<id>.md` | 条目正文 |
| `POST /dsh-project/api/mutate` | JSON 请求体 `{sessionId, action, ...}`；请求头 `content-type: application/json`、`x-dsh-project-api: mutate`；owner 登录 Cookie | `{ok:true, action, applied, id?, entry?, diff?, summary?, written?, ...}` 或 JSON 错误 |

仅在组合挂载了 `webServer` 时注册；路径经过白名单与项目内相对路径校验。`mutate` 要求 owner peer、请求体不超过 64 KiB，只把校验后的字段交给共享 mutation service。

### 14.3 兼容性

- Harness `^0.3.0-rc.3 || ^0.4.0-rc.1`（声明于 `engines.dsh`，已在 `0.3.0-rc.3`、`0.3.0-rc.4` 与 `0.4.0-rc.1` 验证）；
- Node `^22.19.0 || >=24`；
- 依赖 Host 提供的 `@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-tools`（peerDependencies）。

### 14.4 相关文档

- [README](../README.md) / [中文 README](../README.zh-CN.md)
- [设计说明](dsh-project-design.md)
- 验证记录：P0 / P1 / P2 / P0.5 / P3 / P4（同目录）
- [发布说明](RELEASE-0.2.0.md) · [变更日志](../CHANGELOG.md)
