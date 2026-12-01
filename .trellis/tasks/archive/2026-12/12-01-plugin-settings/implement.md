# 功能插件动态设置与短剧参数配置化：实施计划

> 需求文档：[prd.md](./prd.md)  
> 技术设计：[design.md](./design.md)

## 执行阶段划分（按依赖顺序）

### Phase A：后端插件设置核心框架与数据库迁移

1. **数据模型与迁移**
   - [x] `backend/app/models/feature_plugins.py`、`backend/app/models/__init__.py`：新增 `FeaturePluginSetting` ORM 模型。
   - [x] `backend/alembic/versions/0091_feature_plugin_settings.py`：新建 `feature_plugin_settings` 表及带写锁与残留数据/审计检查的安全 `downgrade`。
   - [x] `backend/app/services/backups/sqlite_restore.py`：补充 `revision >= 91` 对 `feature_plugin_settings` 表与列完整性的校验。
2. **声明式 Schema、注册表校验与核心服务**
   - [x] `backend/app/plugins/settings_schema.py`：定义 `PluginSettingOption`、`PluginSettingGroup`、`PluginSettingField`、`PluginSettingsSchema` 及启动期完整性校验函数。
   - [x] `backend/app/plugins/manifest.py`：`PluginManifest` 增加 `settings_schema: PluginSettingsSchema | None = None`。
   - [x] `backend/app/plugins/registry.py`：装配时校验 `settings_schema`；禁止插件私自注册 `/plugins/{id}/settings` 路径避免与框架开放接口冲突。
   - [x] `backend/app/schemas/audit.py`：新增 `"feature_plugin.settings_update"` 审计动作。
   - [x] `backend/app/schemas/feature_plugins.py`：`PluginStateOut` 新增 `has_settings: bool`；新增 `PluginSettingGroupOut`、`PluginSettingItemOut`、`PluginSettingsOut`、`PluginSettingsUpdate`、`PluginPublicSettingsOut`。
   - [x] `backend/app/plugins/settings.py`：实现 `get_values`、`get_admin_settings`、`update_admin_settings`（授权写屏障 + 行锁 + 乐观锁 `409` + 审计）、`get_public_settings`（登录 + 启用态检查 + `public=True` 过滤）。
   - [x] `backend/app/plugins/state.py`：`_project()` 填充 `has_settings=manifest.settings_schema is not None`。
3. **开放 HTTP 接口**
   - [x] `backend/app/api/v1/admin_plugins.py`：新增 `GET /{plugin_id}/settings`、`PATCH /{plugin_id}/settings`（均带 `Cache-Control: no-store`）。
   - [x] `backend/app/api/v1/plugin_settings.py` + `backend/app/api/v1/__init__.py`（或主路由挂载处）：新增 `GET /api/v1/plugins/{plugin_id}/settings`（`Cache-Control: no-store`）。
4. **框架测试（第一道验证门）**
   - [x] 新增 `backend/tests/test_feature_plugin_settings.py`：覆盖 Schema 启动非法校验、管理读写、只读权限 403、乐观锁 409、单条恢复默认、空变更不推进 revision、审计记录、跨字段校验、`public=False` 隔离、运行时接口启停 403/200、多进程/跨实例立即可见。
   - [x] 更新/扩展 `backend/tests/test_feature_plugins_migration.py`（验证 `0091` 升级/降级及有数据/日志时拒绝降级）与 `test_feature_plugins_api.py`、`test_feature_plugins_registry.py`。

---

### Phase B：短剧插件后端全面接入动态设置

5. **短剧设置定义与静态护栏放宽**
   - [x] `backend/app/plugins/drama/settings.py`：声明 3 组 18 项 `DRAMA_SETTINGS_SCHEMA`、`DramaSettings`、`DRAMA_HARD_LIMITS`、`get_drama_settings(db)` 及 `min <= max` 跨字段校验。
   - [x] `backend/app/plugins/drama/manifest.py`：挂载 `settings_schema=DRAMA_SETTINGS_SCHEMA`。
   - [x] `backend/app/plugins/drama/episode_schemas.py`、`image_handler.py`、`video_schemas.py`、`services/task_material.py`：将静态 Pydantic 上下限放宽到 `DRAMA_HARD_LIMITS`，移除写死业务上限的静态 validator。
6. **短剧业务 Service / Handler / Agent 工具切换动态配置**
   - [x] `services/episodes.py`：`max_series_per_project`、`max_episodes_per_series`、`max_source_chapters_per_episode`、`max_episode_source_chars`。
   - [x] `services/shots.py`：`max_shots_per_episode`、`shot_duration_min_seconds`、`shot_duration_max_seconds`（同时检查 `prompts/output.py` 分镜时长处理）。
   - [x] `services/images.py`、`image_handler.py`、`services/task_start.py`：`max_images_per_asset`、`max_batch_image_targets`、`max_batch_prompt_targets`。
   - [x] `services/videos.py`、`video_handler.py`、`services/video_tasks.py`：`max_videos_per_shot`、`max_batch_video_shots`。
   - [x] `services/canvas.py`、`canvas_handler.py`、`services/canvas_media.py`、`services/canvas_image_edit.py`、`services/canvas_storyboard.py`、`services/canvas_writeback.py`、`services/canvas_comments.py`、`services/canvas_workflows.py`、`agent_tools.py`：全面切换画布 6 项上限及分镜时长/存回上限。
7. **单书备份导入校验改用安全封顶（D3）**
   - [x] `backend/app/plugins/drama/transfer.py`、`backend/app/plugins/drama/canvas_transfer.py`：上限校验改用 `DRAMA_HARD_LIMITS`。
8. **短剧后端测试（第二道验证门）**
   - [x] 新增 `backend/tests/test_drama_plugin_settings.py`：验证调大/调小画布数、节点数、剧/集/分镜/时长、素材图片/视频版本、批量上限、批注/工作流模板上限后即时生效；验证调小上限后存量保留可读可编辑、仅禁新增；验证超默认上限但未超安全封顶的单书备份导入成功，超安全封顶导入被拒。
   - [x] 核对并回归全套 `test_drama_*.py`。

---

### Phase C：前端通用插件设置页与运行时设置消费

9. **管理后台插件设置界面**
   - [x] `frontend/src/api/types.ts`、`frontend/src/api/auditLogs.ts`：补充 `feature_plugin.settings_update` 审计动作类型与文案。
   - [x] `frontend/src/api/adminPlugins.ts`：扩展 `AdminPlugin.has_settings` 与 `getSettings` / `updateSettings`。
   - [x] `frontend/src/plugins/types.ts`：`FeaturePlugin` 新增可选 `settingsComponent` 类型。
   - [x] `frontend/src/pages/AdminPluginsPage.tsx`：在卡片右侧启停开关下方新增「设置」按钮（按 `item.has_settings` 条件显示）。
   - [x] `frontend/src/components/adminPlugins/usePluginSettingsEditor.ts` + `frontend/src/pages/AdminPluginSettingsPage.tsx`（及样式）：实现通用 Schema 驱动设置页（分组、校验、单条/全部恢复默认、保存/放弃、409 冲突、只读态、自定义组件覆写、保存成功刷新运行缓存）。
   - [x] `frontend/src/router.tsx`、`frontend/src/components/AppLayout.tsx`：挂载 `/admin/plugins/:pluginId/settings` 路由与面包屑/导航高亮。
10. **前端通用运行时读取 & 短剧前端动态化**
    - [x] `frontend/src/plugins/settings.ts`：实现通用 `fetchPluginSettings`、`invalidatePluginSettingsCache`、`usePluginSettings`（含会话代次隔离与前台切回刷新）。
    - [x] `frontend/src/plugins/drama/settings.ts`：定义 `DEFAULT_DRAMA_SETTINGS` 与 `useDramaSettings()`。
    - [x] 短剧纯逻辑与组件改造：
      - `assetBatch.ts`、`components/AssetPictures.tsx`、`components/LookPictures.tsx`、`components/BatchImages.tsx`、`components/AssetStep.tsx`
      - `components/NewEpisode.tsx`、`components/EpisodeText.tsx`、`components/ShotInspector.tsx`、`components/ShotStep.tsx`、`components/VideoStep.tsx`、`components/VideoConfirm.tsx`
      - `canvas/model.ts`、`canvas/layout.ts`、`canvas/CanvasList.tsx`、`canvas/CanvasPage.tsx`、`canvas/NodeDetails.tsx`、`canvas/CanvasScriptNode.tsx`
11. **前端测试（第三道验证门）**
    - [x] 扩展 `frontend/src/api/adminPlugins.test.ts`、`frontend/src/pages/AdminPluginsPage.test.ts`。
    - [x] 新增 `frontend/src/pages/AdminPluginSettingsPage.test.ts`、`frontend/src/plugins/settings.test.ts`。
    - [x] 更新 `frontend/src/plugins/drama/assetBatch.test.ts`、`canvas/model.test.ts`、`canvas/layout.test.ts` 等，验证动态限额生效与默认值兜底。

---

### Phase D：文档一致性、规范更新与全量验证

12. **开发者文档与规范同步**
    - [x] `frontend/src/components/developerDocs/pluginContent.ts`、`PluginExtensionPoints.tsx`、`PluginLifecycle.tsx`：同步 `PluginManifest.settings_schema`、`FeaturePlugin.settingsComponent`、新增 API 与路径清单。
    - [x] `.trellis/spec/backend/feature-plugins.md`、`.trellis/spec/frontend/feature-plugins.md`、`.trellis/spec/backend/drama.md`：更新插件设置协议与短剧动态配额规范。

---

## 验证命令清单

```bash
# 1. 后端插件框架、文档一致性、备份迁移与短剧测试
cd backend && uv run pytest \
  tests/test_feature_plugins_registry.py \
  tests/test_feature_plugins_api.py \
  tests/test_feature_plugins_tasks.py \
  tests/test_feature_plugins_migration.py \
  tests/test_feature_plugin_settings.py \
  tests/test_plugin_docs_consistency.py \
  tests/test_drama_plugin_settings.py \
  tests/test_drama_*.py

# 2. 后端 lint（ruff）
cd backend && uv run ruff check app tests

# 3. 前端单测、类型检查与构建
cd frontend && npx vitest run \
  src/api/adminPlugins.test.ts \
  src/pages/AdminPluginsPage.test.ts \
  src/pages/AdminPluginSettingsPage.test.ts \
  src/plugins/settings.test.ts \
  src/plugins/registry.test.ts \
  src/plugins/drama \
  src/components/developerDocs
cd frontend && npm run build
```

## 风险文件与回滚点

| 风险点 | 说明与缓解 |
| --- | --- |
| `0091_feature_plugin_settings.py` + `sqlite_restore.py` | 迁移与整库快照版本号严格耦合；新增迁移单测与快照恢复单测，确认升降级闭环后再进入后续阶段。 |
| `test_plugin_docs_consistency.py` | 修改 `PluginManifest` 或 `FeaturePlugin` 后该测试会立刻校验文档同步；列为必跑门禁。 |
| 路由匹配冲突 | 核实 `/api/v1/plugins/{plugin_id}/settings` 不拦截 `/api/v1/plugins/drama/*` 且插件不允许私自占用 `/plugins/{id}/settings`；API 单测直接覆盖。 |
| 既有测试断言写死旧上限 | `test_drama_canvas_transfer.py` / `test_drama_canvas_*.py` / `test_drama_*.py` 可能有校验“第 11 块画布/超 20 剧报错”的断言，改造时逐一核对区分“默认运行上限测试”与“单书备份安全封顶测试”。 |
| 回滚点 | Phase A 完成后即可形成独立可回滚的框架基线（未接入具体插件前不影响短剧既有行为）；Phase B / C 按后端 → 前端分层提交。 |
