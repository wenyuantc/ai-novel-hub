# 代码库调研：功能插件框架与短剧写死参数盘点

> 调研日期：2026-12-01  
> 适用任务：`12-01-plugin-settings`

## 1. 功能插件框架现状

### 1.1 后端登记与状态持久化

- **清单定义**：`backend/app/plugins/manifest.py`（`PluginManifest` frozen dataclass）
  - 现有字段：`id`、`name`、`description`、`version`、`routers`、`task_handlers`、`transfer_rules`、`not_exported`、`transfer_snapshot`、`transfer_validator`、`transfer_notice`、`upload_limits`、`agent_tools`。
  - 尚无插件设置声明字段（如设置 schema / 默认值）。
- **注册表与启动校验**：`backend/app/plugins/registry.py`（`PluginRegistry`）
  - 启动时校验插件标识、元数据、路由前缀、上传限制模板、任务类型前缀与智能体工具前缀。
- **状态表**：`backend/app/models/feature_plugins.py`（`feature_plugin_states`，迁移 `0080`）
  - 现有列：`plugin_id`（PK）、`enabled`、`revision`（`>= 1`）、`updated_at`、`last_operation_id`。
  - 未记录任何插件配置 JSON 或独立配置表。
- **最新数据库迁移**：`backend/alembic/versions/0090_drama_canvas_notes_and_comments.py`（下一迁移编号 `0091`）。
- **状态服务与并发控制**：`backend/app/plugins/state.py`
  - 使用 `authz.require(db, actor, "plugins.update", write=True)` 授权写屏障 + `with_for_update=True` + 乐观锁 `revision`（冲突返回 409 `stale_revision`）+ `AuditOperation` 写审计日志。
- **管理接口**：`backend/app/api/v1/admin_plugins.py`
  - `GET /api/v1/admin/plugins`（权限 `plugins.read`）
  - `PATCH /api/v1/admin/plugins/{plugin_id}`（权限 `plugins.update`，当前仅支持 `{revision, enabled}`）
- **公开/运行时配置下发**：`backend/app/api/v1/auth.py`
  - `GET /api/v1/auth/config`（`Cache-Control: no-store`）仅返回 `registration_enabled`、`mcp_enabled`、`enabled_plugins`。

### 1.2 关联耦合点（实施时必须同步处理）

1. **整库备份校验**：`backend/app/services/backups/sqlite_restore.py:146-149` 检查 `feature_plugin_states` 表及列结构与 alembic 版本号，新增列或新表需同步升级备份校验。
2. **审计日志枚举**：
   - 后端：`backend/app/schemas/audit.py:59-60`（现有 `feature_plugin.enable` / `feature_plugin.disable`）。
   - 前端：`frontend/src/api/auditLogs.ts:22`、`frontend/src/api/types.ts:173`。
3. **开发者文档一致性测试**：
   - `backend/tests/test_plugin_docs_consistency.py` 强制校验 `PluginManifest` 字段与 `frontend/src/components/developerDocs/pluginContent.ts` 及 `/developers` 插件开发文档保持一致。
4. **静态上传限制中间件**：
   - `backend/app/core/upload_limit.py`（`UploadLimitMiddleware`）在 FastAPI 启动装配期把 `PluginManifest.upload_limits` 编译成只读正则规则表，拦截在 multipart 解析之前。若上传字节上限需动态调整，需考虑中间件与业务层双层配合（例如中间件保留静态硬上限或动态读取缓存）。
5. **前端管理界面**：
   - `frontend/src/pages/AdminPluginsPage.tsx`：卡片列表仅展示名称、简介、版本、最近变更时间与右侧启停 `Switch`，暂无「设置」按钮或设置面板。
   - `frontend/src/api/adminPlugins.ts`：仅封装 `list()` 和 `setEnabled()`。
   - `frontend/src/plugins/types.ts`（`FeaturePlugin`）：仅定义 `id`、`tasks`、`project`、`global`，暂无设置相关元数据或自定义组件扩展点。
6. **单书备份导入校验机制**：
   - `backend/app/services/project_transfer/importer.py:1422,1509-1510`：`parse_backup(raw)` 是无 DB 依赖的同步纯函数，内部遍历 `transfer_catalog().validators`（签名 `Callable[[dict[str, list[dict[str, Any]]]], None]`）；有 DB 的阶段在 `preview(db, ...)`（`:1651`）和 `import_backup(db, ...)`（`:2008`）。
   - `backend/app/plugins/drama/transfer.py:165-172` 与 `canvas_transfer.py:232-233,372` 目前直接写死了默认上限常量（`20`、`200`、`10`、`300`、`50`、`24` 等）。

---

## 2. 短剧插件写死参数全清单

### A 类：核心业务配额（直接影响创作容量与前后端配额提示）

| 分类 | 参数含义 | 当前值 | 后端位置 | 前端位置 |
| --- | --- | ---: | --- | --- |
| 短剧结构 | 每部作品最多创建短剧数 | `20` | `backend/app/plugins/drama/services/episodes.py:65-66`, `transfer.py:166` | — |
| 短剧结构 | 每部剧最多创建集数 | `200` | `backend/app/plugins/drama/services/episodes.py:161`, `transfer.py:167` | — |
| 短剧结构 | 每集最多关联来源章节数 | `20` | `backend/app/plugins/drama/services/episodes.py:129-130`, `transfer.py:168` | — |
| 短剧结构 | 单集原始内容最大字数 | `60,000` | `backend/app/plugins/drama/services/episodes.py:165`, `episode_schemas.py:18,25`, `transfer.py:170` | — |
| 短剧结构 | 每集最多分镜数 | `200` | `backend/app/plugins/drama/services/shots.py:74,129`, `transfer.py:169` | — |
| 短剧结构 | 分镜时长范围（秒） | `2 ~ 30` | `backend/app/plugins/drama/episode_schemas.py:16`, `transfer.py:147` | — |
| 素材/视频 | 每个素材最多保留图片历史数 | `10` | `backend/app/plugins/drama/services/images.py:20,91` | `frontend/src/plugins/drama/assetBatch.ts:3` (`MAX_ASSET_IMAGES`) |
| 素材/视频 | 每条分镜最多保留视频版本数 | `10` | `backend/app/plugins/drama/services/videos.py:16,36` | — |
| 无限画布 | 每部剧最多画布数 | `10` | `backend/app/plugins/drama/services/canvas.py:53,357`, `canvas_transfer.py:232` | `frontend/src/plugins/drama/canvas/model.ts:21` (`MAX_CANVASES_PER_SERIES`), `CanvasList.tsx:114` |
| 无限画布 | 单画布最多节点数 | `300` | `backend/app/plugins/drama/services/canvas.py:54,645`, `canvas_image_edit.py:437`, `canvas_media.py:550,601,676,745`, `canvas_storyboard.py:276,378,447`, `canvas_transfer.py` | `frontend/src/plugins/drama/canvas/model.ts:22` (`MAX_NODES_PER_CANVAS`), `CanvasPage.tsx`, `layout.ts` |
| 无限画布 | 单画布最多分组框数 | `50` | `backend/app/plugins/drama/services/canvas.py:55,594`, `canvas_storyboard.py:386,580`, `canvas_transfer.py` | `frontend/src/plugins/drama/canvas/model.ts:23` (`MAX_GROUPS_PER_CANVAS`), `CanvasPage.tsx`, `layout.ts` |
| 无限画布 | 单画布节点最多历史结果数 | `24` | `backend/app/plugins/drama/services/canvas.py:56`, `canvas_handler.py:272`, `canvas_media.py:50`, `canvas_transfer.py:372` | `frontend/src/plugins/drama/canvas/model.ts:24` (`MAX_RESULTS_PER_NODE`) |
| 无限画布 | 单画布最多批注及回复数 | `1000` | `backend/app/plugins/drama/services/canvas_comments.py:26,189`, `canvas_transfer.py:31` | — |
| 无限画布 | 单账号最多个人工作流模板数 | `100` | `backend/app/plugins/drama/services/canvas_workflows.py:18,100` | — |

### B 类：批量操作上限

| 参数含义 | 当前值 | 后端位置 | 前端位置 |
| --- | ---: | --- | --- |
| 单次批量生图上限 | `30` | `backend/app/plugins/drama/image_handler.py:43` (`ImageStart.targets`) | `frontend/src/plugins/drama/assetBatch.ts:4` (`MAX_BATCH_IMAGES`) |
| 单次批量生成提示词上限 | `200` | `backend/app/plugins/drama/services/task_material.py:34` | `frontend/src/plugins/drama/assetBatch.ts:5` (`MAX_BATCH_PROMPTS`) |
| 单次批量生成分镜视频上限 | `30` | `backend/app/plugins/drama/video_schemas.py:15` | — |

### C 类：媒体上传与导出体积上限（受静态 ASGI 中间件/系统磁盘影响）

| 参数含义 | 当前值 | 后端位置 | 说明 |
| --- | ---: | --- | --- |
| 画布视频上传体积上限 | `200 MB` | `backend/app/plugins/drama/services/canvas_media.py:41`, `manifest.py:50` | `manifest.py` 启动时编译进 `UploadLimitMiddleware` |
| 画布音频上传体积上限 | `50 MB` | `backend/app/plugins/drama/services/canvas_media.py:42` | 业务层流式计数校验 |
| 成片导出输入总大小上限 | `2 GB` | `backend/app/plugins/drama/services/exports.py:18,69`, `canvas_export.py:28` | FFmpeg 临时磁盘与内存保护 |
| 成片导出输出大小上限 | `2 GB` | `backend/app/plugins/drama/services/exports.py:19`, `canvas_export.py:29` | 媒体存储保护 |

### D 类：底层协议/安全硬护栏（不建议暴露为普通业务设置）

- 单次画布批量 ops 数量上限：`MAX_OPS_PER_BATCH = 500`（`canvas_schemas.py:33`）
- 画布节点文本最大长度：`CANVAS_TEXT_MAX = 20_000`（`canvas_schemas.py:32`）
- 个人工作流模板单模板规模：`MAX_WORKFLOW_NODES = 100`、`MAX_WORKFLOW_EDGES = 300`、`MAX_WORKFLOW_GROUPS = 20`（`canvas_schemas.py:34-36`）
- 剧本最大长度：`200_000`（`episode_schemas.py:19`）、标题长度 `200`（`episode_schemas.py:10`）
- 时间轴/字幕/审片时间码上限：`3,600,000 ms`（1 小时）、字幕 `500` 条、前端撤回栈 `50` 步、遮罩 `2MB`
- 图片上传上限复用核心 `MAX_COVER_BYTES`（`10MB`，核心 AI 图片协议共用）

## 3. 相关 Spec 索引

- `.trellis/spec/backend/feature-plugins.md`
- `.trellis/spec/frontend/feature-plugins.md`
- `.trellis/spec/backend/drama.md`
- `.trellis/spec/backend/admin-backups.md`
