# 执行计划：社区插件与 GitHub 源安装卸载

本任务跨数据库迁移、后端核心服务、GitHub 拉取安全、Host Bridge、前端沙箱运行时、后台市场 UI 及开发者文档，拆分为 **6 个可独立验证的增量切片** 依次落地。

---

## Slice 1：数据库迁移 `0092`、模型、审计枚举、备份校验与单书导出注册

- [x] 新增 ORM 模型 `backend/app/models/community_plugins.py`（`CommunityPluginSource`、`CommunityPlugin`、`CommunityPluginKv`），并在 `backend/app/models/__init__.py` 导出。
- [x] 新增 Alembic 迁移 `backend/alembic/versions/0092_community_plugins.py`（`down_revision = "0091"`），覆盖 SQLite 与 PostgreSQL 的表、部分唯一索引、CheckConstraint 与带写锁检查的安全 `downgrade()`。
- [x] 更新 `backend/app/services/backups/sqlite_restore.py`：新增 `revision >= 92` 表与列完整性校验。
- [x] 更新 `backend/app/services/project_transfer/registry.py`、`exporter.py`（`VERSION = 24`, `APP_SCHEMA = "0092"`）与相关测试，登记 `CommunityPluginKv` 的作品级导入/导出规则。
- [x] 更新 `backend/app/schemas/audit.py`、`backend/app/services/audit_writer.py`、`backend/app/core/permissions.py`（更新 `plugins.update` 描述文案）及 `frontend/src/api/auditLogs.ts`，补充 `community_plugin.*` 审计动作与目标类型。
- **验证命令**：
  - `cd backend && pytest tests/test_project_transfer.py tests/test_feature_plugins_migration.py`
  - 新增 `backend/tests/test_community_plugins_migration.py` 验证 `0092` 升级/降级、部分唯一索引与 `sqlite_restore` 校验。

## Slice 2：清单校验、安全解包、GitHub 拉取器与管理端安装/更新/卸载 API

- [x] 新增 `backend/app/community_plugins/manifest.py`：`plugin.json` 与 `registry.json` 严格校验、`settings_schema` JSON 解析复用 `validate_settings_schema`。
- [x] 新增 `backend/app/community_plugins/archive.py`：防路径穿越/防符号链接/防 zip 炸弹校验、SHA-256 计算、原子发布至 `{MEDIA_DIR}/community_plugins/{id}/{version}-{hash}/` 与安全清理。
- [x] 新增 `backend/app/community_plugins/github_client.py`：GitHub 官方域名白名单 + 手动重定向逐跳 SSRF 校验 + 跨主机剥离 `Authorization` + Token 脱敏 + 可注入测试 Fake Connector。
- [x] 新增 `backend/app/community_plugins/sources_service.py` 与 `installer_service.py`：源 CRUD/同步、从市场源或单仓库直装、版本更新、启停、卸载（默认保留 KV 与设置，`purge_data=True` 一并清除）、禁止与内置插件 ID 冲突。
- [x] 扩展 `backend/app/plugins/settings.py` 支持为社区插件读写 `feature_plugin_settings`。
- [x] 新增路由 `backend/app/api/v1/admin_community_plugins.py` 并在 `app/api/v1/__init__.py`、`app/main.py` 挂载。
- **验证命令**：
  - 新增 `backend/tests/test_community_plugins_admin.py` 覆盖权限门禁、GitHub 源同步/直装/更新/启停/卸载（保留与清空）、SSRF/重定向/路径穿越/冲突 ID/Token 脱敏、动态设置读写与审计日志。
- **切片验证记录**：见 `research/verification-slice-2.md`。本轮仅运行用户指定的 ruff 与四文件 pytest 专项门禁；未执行 Git 提交。

## Slice 3：运行时 Bundle 托管、公开配置扩展、KV 与 Host Bridge（读/写/AI）

- [x] 扩展 `backend/app/schemas/auth.py`（`AuthConfigOut.community_plugins`）与 `backend/app/api/v1/auth.py::auth_config`。
- [x] 新增 `backend/app/community_plugins/bundle_service.py`：域分离 HMAC 短期签名令牌、实时 DB 启用校验、静态文件安全读取与严格 CSP/ACAO 响应头。
- [x] 新增 `backend/app/community_plugins/kv_service.py`：`project`/`user` 双作用域 KV 读写删列举与容量配额校验。
- [x] 新增 `backend/app/community_plugins/host_service.py`：
  - 领域只读（复用项目访问校验与干净投影）；
  - 领域写入（复用 `chapter_service` 自动版本快照与 `story_service` 设定读写，严格校验 `content.edit` 与清单权限）；
  - AI 文本代调用（复用 `project_ai_config` / `ai_config_service` + `quota_service` + `ai_usage_recording` 记账 `kind="community_plugin.ai"`）。
- [x] 新增路由 `backend/app/api/v1/community_plugin_runtime.py` 并在 `app/api/v1/__init__.py` 挂载。
- **验证命令**：
  - 新增 `backend/tests/test_community_plugins_runtime.py` 覆盖 `auth/config`、`launch`、HMAC bundle 校验与 CSP 响应头、停用/卸载即刻失效、KV 隔离与配额、Host 读/写（含章节版本快照生成与跨作品/越权拒绝）及 AI 代调用记账。

## Slice 4：前端沙箱容器、Host SDK、写确认弹窗与动态导航

- [x] 扩展 `frontend/src/api/types.ts`、`frontend/src/stores/auth.ts`、`frontend/src/plugins/registry.tsx`、`frontend/src/components/StudioNavigation.tsx`、`frontend/src/components/AppLayout.tsx`、`frontend/src/router.tsx`，接入动态社区插件导航与 `/features/ext/:pluginId/*`、`/projects/:pid/features/ext/:pluginId/*` 路由。
- [x] 新增 `frontend/src/api/communityPlugins.ts` 与 `frontend/src/plugins/communityHostSdk.ts`（`MessageChannel` RPC 调度、权限预检、主题同步、会话切换中断）。
- [x] 新增 `frontend/src/plugins/CommunityPluginFrame.tsx`（无 `allow-same-origin` 沙箱 `iframe`、强制写确认弹窗含变更摘要、AI 模型可选切换栏、未启用/卸载兜底状态）。
- **验证命令**：
  - 新增前端单元测试 `frontend/src/plugins/communityHostSdk.test.ts` 与 `frontend/src/plugins/registry.test.ts` 扩展用例。

## Slice 5：管理后台 `/admin/plugins` 社区插件与 GitHub 市场 UI

- [x] 扩展 `frontend/src/pages/AdminPluginsPage.tsx` 并拆分模块化子组件 `frontend/src/components/adminPlugins/`（`CommunityPluginsTab.tsx`、`CommunitySourcesTab.tsx`、`InstallRepoModal.tsx`、`SourceFormModal.tsx`、`UninstallPluginModal.tsx`）。
- [x] 完整支持：已安装社区插件启停/更新/设置跳转/卸载（默认不勾选清空数据）、GitHub 源增删改/同步/市场目录浏览与一键安装、直接输入 GitHub 仓库安装、外连域名安全警示、只读管理员只读态、409 冲突刷新、切账号/离页响应丢弃与 375px 响应式适配。
- [x] 核查 `AdminPluginSettingsPage`：未登记在内置清单的社区插件自然回退到后端 Schema 表单，无需修改页面逻辑；补充只读展示与通用设置接口读写测试。
- **验证命令**：
  - 新增/扩展 `frontend/src/pages/AdminPluginsPage.test.ts` 覆盖社区插件安装/更新/卸载/源管理/只读权限与冲突处理。
- **切片验证记录**：见 `research/verification-slice-5.md`。仅运行指定范围的 vitest、tsc 和 eslint；原有内置管理测试保持不变，新增独立社区管理测试；375px 完成源码适配与审查，未执行浏览器实测。未实现 Slice 6，未执行 Git 提交。

## Slice 6：参考示例插件、开发者文档更新与全量质量门禁

- [x] 新增轻量级参考社区插件示例 `docs/examples/community-plugin-sample/`（含 `plugin.json`、`index.html`、`ainovel-sdk.js`、`app.js`、`README.md` 与示例 `registry.json`），展示读章节、KV 读写、带确认的写章节和 AI 代调用。
- [x] 更新 `frontend/src/components/developerDocs/` 补充社区插件开发规范与 GitHub 发布指南，确保 `backend/tests/test_plugin_docs_consistency.py` 通过。
- [x] 运行全量质量检查（后端 `pytest` + `ruff check`；前端 `vitest` + `tsc --noEmit` + `eslint` + `vite build`），并按 Trellis Phase 3.3 更新 `.trellis/spec/backend/feature-plugins.md` 与 `.trellis/spec/frontend/feature-plugins.md`。

---

## 最终验证记录

Slice 1～6 的切片项已按现有实现逐项核对并完成。后端专项（含真实示例安装测试）、前端专项与全量回归及 Phase 3.3 规范同步结果见 `research/verification-slice-6.md`。按本轮要求未执行 Git 提交；PostgreSQL 环境跳过与浏览器端口限制在记录中单独列明。

---

## 高风险点与回滚预案

- **高风险文件**：`backend/alembic/versions/0092_community_plugins.py`、`backend/app/services/project_transfer/registry.py`、`backend/app/services/backups/sqlite_restore.py`、`backend/app/plugins/settings.py`、`frontend/src/stores/auth.ts`、`frontend/src/router.tsx`。
- **回滚策略**：
  - 数据库：迁移 `0092` 实现带数据安全检查的 `downgrade()`，空表状态可直接 `alembic downgrade 0091`；
  - 静态产物：所有社区插件均隔离在 `{MEDIA_DIR}/community_plugins/` 下，与现有媒体文件互不干扰；
  - 代码：每个 Slice 独立可测，不破坏任何内置功能插件（短剧 `drama`）现有契约。
