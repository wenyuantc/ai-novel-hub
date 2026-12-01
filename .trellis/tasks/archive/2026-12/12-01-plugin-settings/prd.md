# 功能插件动态设置与短剧参数配置化

> 任务目录：`.trellis/tasks/12-01-plugin-settings`  
> 技术设计见 [design.md](./design.md)，实施计划见 [implement.md](./implement.md)，代码核查见 [research/codebase-audit.md](./research/codebase-audit.md)。

## Goal

为功能插件框架建立统一的「插件设置」能力：让每个内置功能插件均可声明可配置参数、在管理后台拥有设置界面、并通过开放的读写接口供管理员在线修改及前后端业务实时读取；同时将短剧插件中原本硬编码的 18 项核心业务配额与批量上限迁移至该设置体系，实现无需改代码、无需重启即可动态调整。

## Confirmed Facts（代码现状基线）

- 后端插件框架由 `PluginManifest`（`backend/app/plugins/manifest.py`）、`PluginRegistry`（`backend/app/plugins/registry.py`）、`FeaturePluginState`（`backend/app/models/feature_plugins.py`，迁移 `0080`）与 `admin_plugins.py`（`backend/app/api/v1/admin_plugins.py`）组成，目前仅支持全站启停与乐观锁 `revision`，无插件参数设置机制。
- 管理后台插件页 `frontend/src/pages/AdminPluginsPage.tsx` 仅展示插件卡片与启停 `Switch`，未提供设置入口；系统设置页 `frontend/src/pages/AdminSystemSettingsPage.tsx` 已确立分组表单、单条恢复默认、底部保存栏、只读态与乐观锁冲突处理范式。
- 短剧插件的业务配额与批量上限当前分散写死在后端多处 service/schema/transfer 及前端 `canvas/model.ts`、`assetBatch.ts` 和多个组件中（完整清单见 [research/codebase-audit.md](./research/codebase-audit.md)）。
- 关联门禁：`backend/tests/test_plugin_docs_consistency.py` 强制校验 `PluginManifest` / `FeaturePlugin` 与 `/developers` 插件开发文档一致；`backend/app/services/backups/sqlite_restore.py:146-151` 校验插件表结构与迁移版本；`backend/app/services/project_transfer/importer.py:1422,1509` 以无 DB 纯函数方式运行插件单书备份校验器。

## Key Decisions（已确认）

- **D1（短剧参数范围）**：迁移核心业务配额 + 批量操作上限，共 3 组 18 项参数；媒体上传/导出体积上限与底层协议/安全硬护栏保持代码硬上限，不改动 `UploadLimitMiddleware`。
- **D2（设置界面与扩展方式）**：采用「后端声明式 Schema + 管理后台独立设置子页 `/admin/plugins/:pluginId/settings`」，卡片入口置于 `/admin/plugins` 启停开关下方（未声明设置项的插件不显示）；同时在前端 `FeaturePlugin` 预留可选自定义设置组件覆写口。
- **D3（调小限额与单书备份兼容）**：运行中调小限额时，已有超额数据保留可读写、仅阻止继续新增；单书备份导入按每个配置项的「安全封顶上限（hard ceiling）」校验，不以目标实例当前较低的日常配额拦截合法跨实例迁移。

## Requirements

### R1：功能插件框架 — 声明式设置协议与持久存储

- 后端 `PluginManifest` 支持可选的声明式设置 Schema（定义分组、参数 key、中文标题、说明、类型、单位、默认值、允许上下限/枚举、是否向普通用户公开 `public`、以及可选的跨字段校验器）。
- 数据库新增独立的插件设置持久化存储（`feature_plugin_settings`），仅保存相对默认值的覆盖项，维护独立于启停状态的乐观锁 `revision`、`updated_at` 与 `last_operation_id`。
- 停用插件保留已保存的设置；未启用插件也允许管理员预先查看和修改设置。
- 整库备份/恢复（`sqlite_restore.py`）纳入新表结构与迁移版本校验；迁移支持安全降级。

### R2：开放插件设置接口（管理端 + 运行时 + 插件内部）

- **管理端列表增强**：`GET /api/v1/admin/plugins` 返回的每条插件状态包含 `has_settings: bool`，标识该插件是否支持设置。
- **管理端设置读写**：
  - `GET /api/v1/admin/plugins/{plugin_id}/settings`（需 `plugins.read`，`Cache-Control: no-store`）：返回插件元数据、当前配置版本号、分组及各设置项（含默认值、当前有效值、是否已自定义覆盖、范围约束）。
  - `PATCH /api/v1/admin/plugins/{plugin_id}/settings`（需 `plugins.update`，`Cache-Control: no-store`）：携带 `{ revision, changes }`（`null` 表示恢复默认），在授权写屏障与行锁内校验 `revision`（过期返回 `409 stale_revision`）、单字段及跨字段约束；仅在实际变更时递增版本号并同事务写入 `feature_plugin.settings_update` 审计日志。
- **运行时开放只读接口**：
  - `GET /api/v1/plugins/{plugin_id}/settings`（需已登录且目标插件已启用，`Cache-Control: no-store`）：返回该插件所有 `public=True` 字段的当前生效值映射及 `revision`，供前端插件页面及客户端实时读取；未启用插件返回 `403 plugin_disabled`，未登记插件返回 `404`。
- **后端插件内部 API**：提供统一辅助服务供任意插件后端代码按需读取当前生效配置，多进程共享数据库下修改后下一次请求立即生效。

### R3：管理后台插件设置界面

- 在 `/admin/plugins` 页面中，对 `has_settings === true` 的插件卡片，在右侧启停开关下方展示「设置」按钮；未声明设置项的插件不展示该按钮。
- 新增路由 `/admin/plugins/:pluginId/settings`（需 `plugins.read` 权限，面包屑可返回「功能插件」）：
  - 默认由后端返回的 Schema 自动渲染通用设置界面（分组卡片、标题、说明、来源标签「代码默认 / 已自定义」、当前有效值与默认值对照、表单控件、单条「恢复默认」、批量「保存设置」「放弃修改」「全部恢复默认」及操作日志入口）。
  - 若前端 `FeaturePlugin` 清单注册了自定义设置组件，优先使用该组件渲染。
  - 只读管理员（仅 `plugins.read` 无 `plugins.update`）可完整查看，编辑与保存控件禁用。
  - 并发保存冲突（`409`）与网络不确定错误提示用户刷新核实，不静默覆盖草稿；离开页面/账号切换时过期响应不得污染当前界面。
  - 兼容桌面与 375px 移动端宽度以及浅色/深色主题。

### R4：短剧插件 18 项参数全面动态化

将以下 3 组 18 项参数注册为短剧插件的声明式设置，后端业务校验与错误提示全面改为读取动态设置，前端配额展示、按钮禁用、输入框上下限与批量截断全部改为消费运行时设置接口（加载前/异常时平滑回退到默认值）：

1. **短剧与分镜（7 项）**：每部作品最多短剧数（默认 `20`）、每部剧最多集数（默认 `200`）、每集最多关联来源章节数（默认 `20`）、单集原始内容最大字数（默认 `60000`）、每集最多分镜数（默认 `200`）、分镜最小时长秒数（默认 `2`）、分镜最大时长秒数（默认 `30`，校验 `min <= max`）。
2. **素材与批量任务（5 项）**：每素材最多保留图片数（默认 `10`）、每分镜最多保留视频版本数（默认 `10`）、单次批量生图上限（默认 `30`）、单次批量生成分镜视频上限（默认 `30`）、单次批量生成提示词上限（默认 `200`）。
3. **无限创作画布（6 项）**：每部剧最多画布数（默认 `10`）、单画布最多节点数（默认 `300`）、单画布最多分组框数（默认 `50`）、单节点最多保留历史结果数（默认 `24`）、单画布最多批注及回复数（默认 `1000`）、单账号最多个人工作流模板数（默认 `100`）。

### R5：存量数据、单书备份与文档规范同步

- 管理员调低某项上限后，既有超额数据正常可读、可编辑、可删除，仅阻止继续新增直至数量低于当前上限。
- 单书备份导入校验（`drama/transfer.py`、`drama/canvas_transfer.py`）使用各设置项的「安全封顶上限」而非写死的默认值，确保高配额实例导出的作品可导入默认配额实例且仍能拦住恶意超大备份包。
- 同步更新 `/developers` 插件开发文档（`frontend/src/components/developerDocs/pluginContent.ts` 及相关页面）、操作日志动作文案、以及 `.trellis/spec/` 规范，确保 `test_plugin_docs_consistency.py` 通过。

## Out of Scope

- 媒体上传体积上限（图片 10MB / 音频 50MB / 视频 200MB）与成片导出体积上限（2GB）不纳入本次动态配置，不改动 `UploadLimitMiddleware`。
- 底层协议与内存安全护栏（如 `MAX_OPS_PER_BATCH = 500`、`CANVAS_TEXT_MAX = 20000`、时间轴 1 小时与 500 字幕上限、前端撤回栈 50 步、工作流单模板节点/边/分组结构上限等）不暴露为业务设置。
- 不支持按作品、按角色或按用户单独覆盖插件参数（全站统一生效）。
- 不新增独立于 `plugins.read` / `plugins.update` 的新权限码。

## Acceptance Criteria

- [x] **框架声明与存储**：任意内置插件在 `PluginManifest` 声明 `settings_schema` 后自动具备管理端与运行时设置接口；未声明 `settings_schema` 的插件 `has_settings=false`，访问其管理设置接口返回 404，后台卡片不显示「设置」按钮。
- [x] **管理接口与并发安全**：管理员可在 `GET/PATCH /api/v1/admin/plugins/{id}/settings` 查看、修改、单条恢复默认；`plugins.read` 只读账号修改返回 `403`；旧 `revision` 提交返回 `409 stale_revision`；非法类型/越界/`min > max` 返回校验错误；变更同事务写入 `feature_plugin.settings_update` 审计日志，响应均带 `Cache-Control: no-store`。
- [x] **运行时开放接口**：已登录用户请求 `GET /api/v1/plugins/drama/settings` 返回最新生效的 18 项参数（仅含 `public=True` 项）；插件停用时返回 `403 plugin_disabled`；多进程/共享库场景下管理员保存后下一次请求立即生效。
- [x] **后台设置界面**：`/admin/plugins` 卡片右侧开关下方显示「设置」按钮，点击进入 `/admin/plugins/drama/settings`，分组渲染 18 项参数、支持单条/全部恢复默认、保存、放弃修改、只读态禁用、409 冲突刷新提示，桌面与 375px 移动端及浅/深色主题样式变量完整适配（建议在真实浏览器中目视复核 375px 与深色主题）。
- [x] **短剧动态限额端到端生效**：将「每部剧最多画布数」从 `10` 调大到 `15` 保存后，无需重启即可创建第 11 张画布且前端画布列表配额条实时显示 `/ 15 张`；将上限调回 `10` 后，已建的 11 张画布仍可正常打开编辑，但禁止继续新建第 12 张；其余 17 项参数均受动态设置控制。
- [x] **单书备份兼容**：含超过默认上限（如 12 张画布、45 秒分镜）但未超安全封顶的作品导出备份后，在默认配置（上限 10）实例可成功导入，导入后存量保留、仅禁止新增；超过安全封顶的恶意构造备份被拒绝。
- [x] **回归与文档一致性**：后端 pytest（含迁移升级/降级、整库备份校验、`test_plugin_docs_consistency.py`、插件框架与短剧全量相关测试）与前端 vitest / lint / build 全部通过。
