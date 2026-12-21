# dsh-project-control 0.5.0 · 发布说明

日期：2026-12-21

0.5.0 汇总了 0.4.0 之后完成的 P1、P2、P3 三个阶段：本地检索与记忆治理深化、可编辑 Web 面板与平台加固，以及 Web 交互反馈。项目记忆仍以 `.dsh/project/` 下的纯 Markdown/JSON 为唯一真相，不引入 embedding、向量库或联网依赖；已有 0.4.0 数据可直接使用，无需迁移。

## 新增与改进

### 1. 本地检索与自动召回

- `project_recall` 使用本地 BM25F 索引：中文 unigram/bigram、ASCII 词元，标题/标签/模块/正文分字段加权，按文件 mtime/size 增量对账。
- 索引位于 `.dsh/project/cache/search-index-v1.json`，是可删除、可重建的派生缓存；缺失或损坏会自动重建，`searchIndex: false` 可回退原始 Markdown 扫描。
- `scope` 除模块 id 与路径前缀外，支持路径 glob（`*`、`?`、`**`）以及 `tag:<模块标签>`，作用于手动召回排序、自动召回和面板筛选上下文。
- 自动召回观测性：`autoRecallStats` 默认开启，计数写入 `cache/auto-recall-stats.json`；`autoRecallLog: true` 可输出命中 id 与 score 来源。
- 新增 `usage.json` 访问统计旁路文件，记录 `accessCount` / `lastUsedAt`，不会改写条目正文；`usageTracking` 可关闭。

### 2. 生命周期、审计与治理

- 条目支持可选 `reviewAfter`、`expiresAt`、`confidence`；到期条目默认不进入简报、普通召回和自动召回，但保留在磁盘并可通过显式 `status` 查看历史。
- 新增只读 `project_audit` / `/project doctor`：报告到期、待复查、陈旧条目、未归档旧 note、重复/近重复内容、空正文、断裂的 supersede 链接、孤立/未知模块及依赖图错误，不修改任何文件。
- 新增 opt-in `project_review` / `/project prune` / `/project restore`：按 `expired`、`low-confidence`、`stale-note` 规则预览归档；apply 前完整备份到 `.dsh/project/reviews/<backupId>/` 并写 manifest，支持冲突检查后恢复。归档/恢复默认关闭，需 `reviewEnabled: true`。

### 3. 契约与模块依赖图

- 契约条目支持结构化 `key`、`version`、`breaking` 摘要与 `migration` 步骤，同时保留自由正文；`project-contracts` 与模块技能按依赖拓扑稳定输出。
- `project_module update` 校验 `deps`：未知依赖、自依赖和环依赖会在写入前拒绝，并报告完整有向路径（如 `beta → gamma → beta`）。
- Web 面板新增 SVG 模块依赖图，高亮破坏性契约、受影响的依赖链，并以错误框显示环依赖、自依赖和悬空依赖。

### 4. 可编辑 Web 面板与受保护写 API

- 面板支持新增、编辑、取代、否决、恢复 rejected/proposed、标记过时、预览逐行 diff、保存/取消和手动重新导出技能，并可编辑生命周期与契约结构化字段。
- 写入统一经 `POST /dsh-project/api/mutate`：要求已认证 owner peer、严格 JSON Content-Type、64 KiB 请求体上限和同源 `x-dsh-project-api: mutate` 请求头，并复用 `assertWritable` 守卫（只读会话与子代理写入 403，预览仍可用）、项目写队列/跨进程锁、原子替换和字段校验。
- 新增隐私安全的简报变化旁路 `cache/brief-history.json`：只记录时间、form、digest、字符预算、计数与截断的标题/id，不保存正文、原始提示词或 `brief.notes.md`。

### 5. 平台与工程加固

- 跨进程写锁 `.write.lock`：JSON 租约记录 pid/host/token/createdAt，包含心跳、30 秒等待超时、120 秒陈旧租约回收与持有者诊断。
- 有 `ctx.fs` 时，项目文件读取、列目录、stat、原子写和删除走该服务及解析后的 sandbox 策略；有 `ctx.subprocess` 时 git worktree 操作以字面 argv 执行并按策略 confinement，Node `fs` / `execFile` 仅作最小组合回退。
- Worktree 生命周期：`worktrees.json` 追踪创建结果，新增 `worktrees` / `close` 工具动作与 `/module worktrees` / `/module close` 命令；脏或活跃 checkout 默认拒绝，分支只用非强制 `git branch -d`，可选 `worktreeAutoCleanupDays` 自动清理默认关闭。
- 显式 `dsh-project-control-skills` provider 向上查找 `.dsh/project`，无 `.git` 的子目录会话仍能发现导出技能；递归 watcher 监听直接文件编辑，失效缓存并在开启时自动导出。
- 新增 `project_migrate` report/apply：报告旧或过时的 `schemaVersion` 状态/缓存文件，apply 先备份到 `.dsh/backups/project-control-migrate-*/` 再原子规范化。
- Host 实现拆分到 `lib/` 内部模块（store、search、brief、handoff、governance、skills、worktrees、subagent-binding、tools、web-api、io、lock、plugin）；`index.js` 仍是单入口并重导出 `name` / `inject` / `apply`。

### 6. Web 交互反馈（P3）

- 所有按钮、筛选 chip、条目行与提示关闭按钮具备清晰的悬停、按下、键盘 `focus-visible` 和禁用态；支持 `prefers-reduced-motion`，沿用 DSH 主题变量。
- 异步操作在被点击控件上立即显示 spinner 与对应文案（编辑/取代加载、否决、恢复、标记过时、刷新、重新导出、预览、保存），设置 `aria-busy`，共享锁阻止重复提交。
- 成功/失败提示改为固定于视口内、可手动关闭的 Toast：成功提示本地化并约 5 秒自动消失，错误以 `role="alert"` 保留到关闭。筛选 chip 使用 `aria-pressed` 与勾选标记，条目行使用 `aria-expanded` / `aria-busy`。
- 打开/编辑/取代编辑器后滚动到可见位置并聚焦标题；预览/保存后滚动并聚焦 diff 面板。

## 升级注意

- 运行环境不变：Node `^22.19.0 || >=24.0.0`，Harness `0.3.0-rc.3` / `0.3.0-rc.4` 已验证；无新增运行时依赖。
- 现有 0.4.0 条目、模块卡与交接文件无需迁移；新字段均为可选。`reviewEnabled` 默认 `false`，`worktreeAutoCleanupDays` 默认 `0`，归档与自动清理不会自动发生。
- 自动召回仍默认开启；如上下文噪声较大，可调低 `autoRecallMaxHits` / `autoRecallChars` 或关闭 `autoRecall`。新增可调项与默认值见 README 配置表及使用指南。
- 本次发布范围为 GitHub tag 与 GitHub Release；**未执行 npm publish**。npm 上的 `0.5.0` 需在另行发布后才可安装，当前本地 checkout 可继续直接加载。

## 验证

- `npm test`：**55/55 通过**（Node `24.21.0` 与 Node `22.23.4` 实测），包含原有 51 项 Host 回归与新增 4 项 Web 面板交互反馈测试。
- `node --check index.js`、`client.js` 与全部 `lib/*.js` 通过；`git diff --check` 通过；`npm pack --dry-run` 通过（`dsh-project-control@0.5.0`，25 个文件）。
- GitHub Actions `check` 工作流在 Node 22/24 矩阵上执行语法、manifest/locale、资源、测试与打包检查；发布提交的检查结果为成功。
- Web 交互反馈另由用户在真实 Harness 面板中测试确认。

完整变化见 [CHANGELOG](../CHANGELOG.md)，使用方式见 [README](../README.zh-CN.md) 和 [使用指南](USAGE.zh-CN.md)。
