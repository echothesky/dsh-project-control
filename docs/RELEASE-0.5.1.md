# dsh-project-control 0.5.1 · 发布说明

日期：2026-12-29

0.5.1 是 DeepSeek Harness `0.4.0-rc.1` 的兼容性修复版本，解决 0.5.0 在新版 DSH 下被 `incompatible-version` 拒绝加载的问题。此次不包含运行时业务逻辑变更，已有 0.5.0 的项目记忆数据无需迁移。

## 修复

- **恢复在 DSH 0.4.0-rc.1 下的加载。** 0.5.0 的 `engines.dsh` 为 `^0.3.0-rc.3`，其 0.3 线范围不包含 0.4 版本；DSH 因此在挂载前拒绝整个 bundle，Host 行与 Client 标签页均不加载。
- 将 `engines.dsh` 以及 `@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-tools` peer 依赖范围更新为 `^0.3.0-rc.3 || ^0.4.0-rc.1`，同时保留已验证的 0.3 线并接受 0.4.0-rc.1。
- `dsh.compatibility.dshReleases` 新增 `0.4.0-rc.1: compatible`；包版本升级为 `0.5.1`。
- 新增 `test/compatibility.test.mjs`，锁定支持的 DSH 版本、peer 范围与已验证版本表。
- 核对 0.3 → 0.4.0-rc.1 的适用升级指南：LLM 映射声明变更只影响 TypeScript 类型，`createUserMessage` 运行时导出不变；`conversation.view` 未使用已移除的滚动/浮层标记；未使用 timer 服务迁移；当前使用的 Host 服务与 Client locale/slots API 均保持兼容，无需运行时业务代码迁移。

## 兼容性

- DSH：`^0.3.0-rc.3 || ^0.4.0-rc.1`（已验证 `0.3.0-rc.3`、`0.3.0-rc.4`、`0.4.0-rc.1`）。
- Node：`^22.19.0 || >=24.0.0`。
- 无新增依赖、无配置变更、无数据格式变更；已有条目、模块卡、交接、索引与 Web 面板写 API 保持兼容。

## 验证

- `npm test`：**56/56 通过**（Node `24.21.0` 与 Node `22.23.4` 实测），包含原有 51 项 Host 回归、4 项 Web 交互反馈测试与 1 项 DSH 兼容性回归。
- `node --check index.js`、`client.js` 与全部 `lib/*.js` 通过；`git diff --check` 通过；`npm pack --dry-run` 通过（`dsh-project-control@0.5.1`，25 个文件）。
- GitHub Actions `check` 在 Node 22/24 矩阵通过（发布提交）。
- 在运行中的 DSH `0.4.0-rc.1` 上通过 `plugin_manager` 热重载实测：
  - bundle `dsh-project-control@0.5.1` 为启用状态且无兼容性错误，插件行 `include:dsh-project` 为 `active`；
  - Client `conversation.view` 重新注册 `project` 标签（order 40）；
  - `project_remember`、`project_recall`、`project_handoff`、`project_module`、`project_export`、`project_audit`、`project_review`、`project_migrate` 均恢复注册；
  - 实际执行 `project_audit`、`project_module list`、`project_export dryRun` 与 `project_handoff` 写入成功，自动简报与导出技能重新出现。

## 升级

- 在 DSH 设置 → 插件中更新到 `0.5.1`，或更新本地 checkout 后重载/重新启用 bundle。升级后无需迁移记忆文件或修改配置。
- 本次发布范围为 GitHub `v0.5.1` tag 与 GitHub Release；**未执行 npm publish**。npm 上的 0.5.x 版本仍需另行发布，本地/Git 安装不受影响。

完整变化见 [CHANGELOG](../CHANGELOG.md)，使用方式见 [README](../README.zh-CN.md) 和 [使用指南](USAGE.zh-CN.md)。
