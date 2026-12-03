# 实施计划：独立对口型（Lip-sync）节点与后配音口型同步

## Ordered Implementation Checklist

### 阶段 1：数据库迁移 `0095`、快照恢复、模型配置、协作围栏与计费打通
1. 更新 SQLAlchemy 模型：
   - [ai_external_jobs.py](backend/app/models/ai_external_jobs.py)：`ck_ai_external_jobs_kind` 扩展为 `kind IN ('video', 'lip_sync')`。
   - [ai_usage.py](backend/app/models/ai_usage.py)：`AiModelPrice.ck_ai_model_prices_rate_shape`、`AiUsageCall.{model_type, video_seconds, price_video_nano}` 纳入 `'lip_sync'`。
   - [canvas_models.py](backend/app/plugins/drama/canvas_models.py)：`DramaCanvasModelPreference` 新增 `lip_sync_config_id`（`ON DELETE SET NULL` 外键 + 索引）。
2. 新增迁移 `backend/alembic/versions/0095_ai_config_lip_sync.py`：
   - 复用 `_sqlite_fk_guard()`；
   - `downgrade()` 锁住全部 10 张关联表（含 `ai_configs` 与画布图/模板/结果/任务表）并做全覆盖有损降级拦截。
3. 同步更新快照校验与历史迁移测试：
   - [sqlite_restore.py](backend/app/services/backups/sqlite_restore.py)：对 `revision >= 95` 校验 5 个新 CHECK 约束值 `'lip_sync'` 及 `lip_sync_config_id` 列/外键(`SET NULL`)/索引，低于 95 反向校验。
   - [test_drama_canvas_models.py](backend/tests/test_drama_canvas_models.py#L145)：冻结 `0093` 外键/索引基线断言；
   - [test_ai_usage_migration.py](backend/tests/test_ai_usage_migration.py#L22)：保持 `0061–0063` 历史约束冻结辅助函数准确。
4. 更新核心 AI 配置、授权、受理与用量服务：
   - [ai_config.py](backend/app/schemas/ai_config.py) & [ai_config_service.py](backend/app/services/ai_config_service.py)：新增 `lip_sync`、`kling`/`sync`/`self_hosted_lipsync`、`MODEL_TYPE_LABELS`、端点校验、自托管空密钥创建/复制/`clear_api_key` 统一语义与无计费 `test_config`。
   - [project_ai_config.py](backend/app/services/project_ai_config.py) & [collaboration_ai_guard.py](backend/app/services/collaboration_ai_guard.py)：全部白名单纳入 `"lip_sync"` 并拦截 `prepare_provider` 直连 LLM 通道。
   - [admission.py](backend/app/services/task_engine/admission.py)：按 `model_type` 分发 `lip_sync` / `video` 端点与构造校验，避免非 LLM 厂商误调 `ctx.factory`。
   - [ai_usage_storage.py](backend/app/services/ai_usage_storage.py) & [ai_usage_query.py](backend/app/services/ai_usage_query.py)：`model_type in ("video", "lip_sync")` 复用按秒计价、分时价、预算预检与汇总。
5. 阶段验证：运行迁移、快照正反例、AI 配置/定价/用量与协作围栏测试。

### 阶段 2：后端 `LipSyncProvider` 驱动层与 `AiExternalJob` 扩展
1. 新增 `backend/app/ai/providers/lip_sync/`：
   - `base.py`（`LipSyncFaceBox`、`LipSyncOptions`、`LipSyncRequest` 含冻结 `duration_seconds`、`LipSyncCapabilities`、`LipSyncPoll`、`LipSyncTransientError`、`LipSyncProvider`、`estimate_lip_sync_duration_seconds`）
   - `kling.py`、`sync.py`（官方根级 `segments` + `audioInput.refId`，拒绝 `face_box`）、`openai_compat.py`（`auto` 传输）、`self_hosted.py`（`multipart_upload`，识别空密钥/`"none"` 省略鉴权头）、`__init__.py`（`build_lip_sync_provider`）。
2. 新增 `backend/app/ai/lip_sync_job_inputs.py`（`LipSyncInputs`、受控 `<media_temp_root>/lip_sync_staging/` 暂存拷贝限流与 `sweep_orphan_lip_sync_staging` 孤儿清理）。
3. 扩展 [external_jobs.py](backend/app/ai/external_jobs.py)：
   - 按 `kind in ("video", "lip_sync")` 分发创建、重验、准备期冻结 `deadline_at`、multipart 短事务提交 + 并行取消/撤权守卫、轮询、安全下载、单事务按秒结算与取消；
   - 实现 `created`/`submitted`/`succeeded`/`submitting`/终态明确状态矩阵。
4. 新增 `backend/tests/test_lip_sync_adapters_contract.py` 与 `external_jobs` 对口型续等、慢上传阻塞取消/撤权、孤儿临时目录回收、Sync 完整 HTTP 载荷、SSRF 与计费测试并跑通。

### 阶段 3：画布连线、指纹、任务处理器、全链路防删、单书备份与智能体
1. 更新 [connectionCases.json](frontend/src/plugins/drama/canvas/connectionCases.json) 与 [canvas.py](backend/app/plugins/drama/services/canvas.py)：
   - 放开普通 `video -> video (default)`（单目标至多 1 条源视频边）及显式单目标 `audio` 唯一性；
   - `_active_node_task` 纳入 `"drama.canvas_lip_sync"` 并保护 `target_node_id`、`source_video_node_id`、`source_audio_node_id` 及对应结果版本。
2. 更新 [canvas_schemas.py](backend/app/plugins/drama/canvas_schemas.py) & [canvas_models.py](backend/app/plugins/drama/services/canvas_models.py)：新增 `CanvasFaceBox`、`CanvasLipSyncSettings`、`video_mode`、`CanvasVideoLipSyncRequest`/`Out`/`CapabilitiesOut` 及画布顶栏 `lip_sync` 模型偏好。
3. 更新 [canvas_fingerprint.py](backend/app/plugins/drama/services/canvas_fingerprint.py)、[canvas_run.py](backend/app/plugins/drama/services/canvas_run.py)、[canvas_handler.py](backend/app/plugins/drama/canvas_handler.py) 与 [canvas_timeline.py](backend/app/plugins/drama/services/canvas_timeline.py)：
   - 上游 `video` 校验与 `/inputs` 预览；入口+写锁+重试三处拦截 `video_mode="lip_sync"` 或带源视频入边的普通视频生成；
   - 基于当前实际入边的 `fp_kind="lip_sync"` 改边/重配/参数判脏（保持普通 `generated` 历史回切不误标过期）；
   - `collect_ready_video_clips` 末端优先收集（排除已被就绪下游对口型消费的中间源视频）。
4. 实现 `backend/app/plugins/drama/services/canvas_lip_sync.py` 与 `backend/app/plugins/drama/canvas_lip_sync_handler.py`：
   - 声明 `admission_preflight_aware=True`、`admission_model_type="lip_sync"`、`resume_after_interrupt=True`、`atomic_finalization=True`、`collaboration_execution_ready=True`、`execution_identity_aware=True`；
   - 实现 `validate_and_claim`（就地自动建立/更新实 `audio` 边防环、参数回写、变更即递增 `revision` 并返回 `canvas`）、`validate_retry`（状态矩阵 + 源版本存在校验）、`on_abort`、`stream_guard`、`verify_event`、`verify_finalization`、`finalize_failure`、`scope_out`；
   - 防套娃失败关闭（`409 lip_sync_source_missing`）；
   - 共享 `shot` 真实源视频防删守卫接入 `videos.py`、`shots.py`、`episodes.py`、`media_lifecycle.py`、`canvas_writeback.py`；
   - 注册到 [manifest.py](backend/app/plugins/drama/manifest.py) 与 [api/canvas.py](backend/app/plugins/drama/api/canvas.py)。
5. 更新单书备份（[exporter.py](backend/app/services/project_transfer/exporter.py) `VERSION=26, APP_SCHEMA="0095"`、[importer.py](backend/app/services/project_transfer/importer.py) `_migrate_v25_to_v26`、[canvas_transfer.py](backend/app/plugins/drama/canvas_transfer.py)）与 [agent_tools.py](backend/app/plugins/drama/agent_tools.py)（`AgentNodeSettings` 开放 `video_mode` + 受限 `lip_sync` 参数）。
6. 更新全部既有 `version`/`app_schema` 断言测试，新增 `backend/tests/test_drama_canvas_lip_sync.py` 覆盖全契约并跑通。

### 阶段 4：前端配置页、共享用量视图、画布弹窗与任务追踪
1. 更新全局 AI 配置与用量前端：
   - `api/aiConfigs.ts`、`api/aiUsage.ts`、`utils/aiConfigs.ts`、`pages/AIConfigPage.tsx`（含自托管无认证空密钥/清空支持）；
   - `components/aiUsage/{UsagePriceModal.tsx, usagePresentation.ts, UsageLedgerViews.tsx}`（桌面/移动/抽屉正确展示对口型秒数）及三个用量页。
2. 更新短剧画布纯逻辑与状态：
   - `plugins/drama/index.tsx`（注册 `drama.canvas_lip_sync`）、`plugins/drama/mediaState.ts`（`!task.kind.startsWith('drama.canvas')`）；
   - `canvas/types.ts`、`canvas/api.ts`、`canvas/model.ts`（`video -> video` 校验、`cloneLipSyncSettings` 6 处深拷贝、自动时间线末端收集同步）；
   - `canvas/layout.ts`（工作流提取视频分支保留 `video_mode` + 深拷贝 `lip_sync`）；
   - `canvas/history.ts`、`canvas/controller.ts`（`reconcileServerCanvas` 三方合并）、`canvas/taskState.ts`、`canvas/canvasModels.ts`（按操作解析模型类型，防 `ai_config_id` 串模）、`canvas/useCanvasModelSettings.ts`。
3. 新增/更新画布组件：
   - `canvas/CanvasModelBar.tsx`（新增第 5 项「对口型」偏好选择器）；
   - `canvas/CanvasVideoLipSyncModal.tsx` & CSS（抽帧预览、人脸单框拖拽、起止毫秒与音视频时长对照、音频选择、输出方式、模型选择、双层快捷键屏蔽、`palette.ts` + CSS 变量零硬编码色）；
   - `canvas/CanvasNodes.tsx`、`canvas/NodeDetails.tsx`、`canvas/CanvasPage.tsx`（拖连 `video -> video` 同批切换 `video_mode="lip_sync"`、入口按钮、模式切换、过期一键重跑、整组运行调度）。
4. 补齐前端单测（`UsageLedgerViews.test.ts`、`model.test.ts`、`layout.test.ts`、`taskState.test.ts`、`canvasModels.test.ts`、`CanvasModelBar.test.ts`、`mediaState.test.ts`、`drama.test.ts`、新增 `lipSync.test.ts` 与 `noHardcodedColors.test.ts`）。

### 阶段 5：全量质量检查、规范同步与文档更新
1. 运行完整前后端 lint / type-check / build / 关联测试与 chunk 懒加载审计。
2. 更新 `.trellis/spec/backend/{drama,ai-media-models,ai-usage}.md` 及 `TODOS.md`。

## Validation Commands

- Backend lint: `cd backend && .venv/bin/ruff check .`
- Backend targeted + regression tests:
  - `cd backend && .venv/bin/pytest tests/test_lip_sync_adapters_contract.py tests/test_drama_canvas_lip_sync.py tests/test_external_jobs.py tests/test_ai_external_jobs_migration.py tests/test_ai_usage_migration.py tests/test_ai_usage_api.py tests/test_ai_usage_storage.py tests/test_drama_canvas_ops.py tests/test_drama_canvas_m1.py tests/test_drama_canvas_m4.py tests/test_drama_canvas_m6_agent.py tests/test_drama_canvas_ai_director.py tests/test_drama_canvas_transfer.py tests/test_drama_canvas_models.py tests/test_drama_canvas_migration.py tests/test_drama_canvas_subtitles_and_erase.py tests/test_drama_videos.py tests/test_project_transfer.py tests/test_c7_migration_connection_contract.py`
  - 以及全部更新了 `app_schema`/`version` 断言的测试文件
- Frontend lint / build / tests:
  - `cd frontend && npm run lint && npm run build && npm test -- --run`

## Risky Files & Rollback Points

- **高风险文件**：
  - `backend/alembic/versions/0095_ai_config_lip_sync.py`（SQLite `_sqlite_fk_guard` + 10 表降级锁）
  - `backend/app/services/task_engine/admission.py`（全站 AI 任务受理入口）
  - `backend/app/ai/external_jobs.py`（影响 `ai.video_probe`、`drama.video`、`drama.canvas`）
  - `backend/app/plugins/drama/services/{videos,shots,episodes,media_lifecycle}.py`（新增 `shot` 真实源视频防删检查）
  - `backend/app/services/project_transfer/{exporter.py, importer.py}`（v26 / `0095` 跨版本契约）
- **回滚点**：严格按阶段 1 → 2 → 3 → 4 → 5 顺序推进，每阶段全绿后再进入下一阶段。

## Follow-up Checks Before `task.py start`

- 等待用户审阅并明确批准经 Codex 二审修订后的最终规划摘要，再运行 `python3 ./.trellis/scripts/task.py start 12-03-drama-canvas-lip-sync` 进入 Phase 2 实施。
