# dsh-project-control 0.3.0 · 发布说明

日期：2026-12-17

这个版本集中修复了项目记忆在真实使用中暴露出的正确性与隔离问题，并把插件兼容声明对齐到当前验证过的 DeepSeek Harness `0.3.0-rc.3`。

## 修复与改进

- **检索不再返回无关条目。** `project_recall` 现在要求查询至少命中一个关键词；状态和新鲜度只在已命中的条目之间参与排序。默认只返回 `active`，历史条目可显式传 `status: "superseded"`、`status: "rejected"` 或 `status: "any"`。多词查询里的短 ASCII 片段（如 `JS`）不再误命中 `bundle.mjs` 这类文件名；未绑定会话默认只查项目级记忆并在提示里给出 `module: "*"`。
- **隔离不同模块的上下文。** 在存在模块卡的项目里，未绑定会话只读取项目级条目和模块地图；需要某模块的记忆时绑定模块，或显式传 `module: "*"` 做跨模块检索。
- **交接不再串会话。** 交接写入 `handoff/sessions/<session>.md`；绑定模块的会话额外镜像到 `handoff/modules/<module>.md`，供同模块的新会话续作。旧版全局 `handoff/latest.md` 仅当文件内 `session` 与当前会话一致时兼容读取，不再写入或跨会话认领。
- **交接触发更可靠。** 压缩后的 `resume` 会等待本次交接写完再读取；周期性交接的轮次计数持久化到 `handoff/sessions/<session>.turns.json`，插件重启后继续累计。
- **统计口径统一。** 简报、`/project` 和导出的技能统一显示总数 / 活跃 / 非活跃，并覆盖决策、约束、术语、问题、契约、笔记六类。
- **镜像与提示修正。** 更新模块或改变显式绑定后会刷新 `brief.md`；`project_export` 的 `dryRun` 明确说明没有写文件，不再显示“已导出”。
- **只读模式真正只读。** `readOnly: true` 会拦住所有工具写入、斜杠命令写入、自动交接、自动导出和轮次计数；读取、注入、检索、面板和导出 dry-run 仍可用。

## 兼容性与升级提示

- Harness：`engines.dsh = "^0.3.0-rc.3"`，当前在 `0.3.0-rc.3` 验证；Node `^22.19.0 || >=24.0.0`。
- 条目、模块卡、配置字段和工具名保持兼容，不需要重写现有 `.dsh/project` 数据。
- 交接文件位置由单一 `handoff/latest.md` 改为会话级文件。升级前保存的旧交接只在同一 `session` 下继续可读；同模块的新会话若需续作，可手动参考旧文件或由原会话重新写一次交接。
- 依赖旧行为的调用方需要显式调整：检索历史条目传 `status`；跨模块检索或需要模块私有条目的未绑定会话传 `module: "*"` 或绑定模块；依赖只读模式仍可修改绑定/导出的自动化应预期被拒绝。

## 验证

- `npm test`：17 条回归测试，覆盖关键词相关性、短 ASCII 片段、默认状态、模块隔离、会话/模块交接、旧交接兼容、周期性计数持久化、压缩交接时序、统计与导出、`dryRun`、`brief.md` 镜像和只读模式全文件不变性。
- CI：GitHub Actions 在 Node 22 与 Node 24 上执行语法检查、manifest/locale 校验、资源存在性检查、`npm test` 和 `npm pack --dry-run`；本地也在 Node `22.24.0` 与 Node `24.21.0` 上验证 17/17 通过。
- 运行中的 Harness `0.3.0-rc.3`（重载插件后实测）：简报显示模块地图与“共 5 条（活跃 4 / 非活跃 1）”；无关查询返回 0 条，`CheckJNI` 只在 `zombiefarm-re` 命中，`天气` 只在 `weather-trip` 命中；未绑定会话提示传 `module: "*"`；`project_export` 导出 4 个技能且 dry-run 明确提示未写盘；手动交接实际写到 `handoff/sessions/session-…md`。

## 安装

```sh
# npm（发布到 npm 后）
dsh plugin --profile web add dsh-project-control@0.3.0

# GitHub
dsh plugin --profile web add git+https://github.com/echothesky/dsh-project-control.git#v0.3.0
```

本地 checkout 可用 `dsh plugin --profile web add /absolute/path/to/dsh-project` 安装，或通过 Harness 的插件管理页选择本地目录。

完整变化见 [CHANGELOG](../CHANGELOG.md)，使用方式见 [README](../README.zh-CN.md) 和 [使用指南](USAGE.zh-CN.md)。
