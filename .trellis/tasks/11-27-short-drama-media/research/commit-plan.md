# 提交计划

目标分支：`codex/short-drama-media-finish`。功能、跨层接口和配套测试相互依赖，作为一个完整功能提交。

## 验证结果

后端 Ruff 与完整 pytest 退出码 0：7,991 passed、155 条件跳过、19 既有预期失败、0 failed。前端 lint、2,043 项测试和生产构建通过；另有 PG25 项、完整 Docker 镜像和浏览器验收。详情见 `verification.md`。

## 1. 功能提交

`feat(drama): 补齐素材图片、分镜视频和成片导出`

包含三类素材图、参考图预览、视频版本与批量进度、成片拼接和下载、权限与恢复、0086 迁移、部署配置、测试、README、规范和验收记录。

### 后端、迁移与测试（80 项）

- `backend/alembic/versions/0086_drama_videos_exports.py`
- `backend/app/core/config.py`
- `backend/app/main.py`
- `backend/app/media/ffmpeg.py`
- `backend/app/plugins/drama/api/episodes.py`
- `backend/app/plugins/drama/api/images.py`
- `backend/app/plugins/drama/api/media_exports.py`
- `backend/app/plugins/drama/api/references.py`
- `backend/app/plugins/drama/api/tasks.py`
- `backend/app/plugins/drama/api/videos.py`
- `backend/app/plugins/drama/asset_schemas.py`
- `backend/app/plugins/drama/episode_schemas.py`
- `backend/app/plugins/drama/export_models.py`
- `backend/app/plugins/drama/export_schemas.py`
- `backend/app/plugins/drama/handlers.py`
- `backend/app/plugins/drama/image_handler.py`
- `backend/app/plugins/drama/manifest.py`
- `backend/app/plugins/drama/merge_handler.py`
- `backend/app/plugins/drama/models.py`
- `backend/app/plugins/drama/services/assets.py`
- `backend/app/plugins/drama/services/episode_models.py`
- `backend/app/plugins/drama/services/episodes.py`
- `backend/app/plugins/drama/services/exports.py`
- `backend/app/plugins/drama/services/images.py`
- `backend/app/plugins/drama/services/media_lifecycle.py`
- `backend/app/plugins/drama/services/references.py`
- `backend/app/plugins/drama/services/shots.py`
- `backend/app/plugins/drama/services/task_material.py`
- `backend/app/plugins/drama/services/task_scope.py`
- `backend/app/plugins/drama/services/task_start.py`
- `backend/app/plugins/drama/services/video_tasks.py`
- `backend/app/plugins/drama/services/videos.py`
- `backend/app/plugins/drama/transfer.py`
- `backend/app/plugins/drama/video_handler.py`
- `backend/app/plugins/drama/video_models.py`
- `backend/app/plugins/drama/video_schemas.py`
- `backend/app/plugins/manifest.py`
- `backend/app/plugins/registry.py`
- `backend/app/schemas/ai_config.py`
- `backend/app/schemas/task.py`
- `backend/app/services/ai_config_service.py`
- `backend/app/services/ai_media_billing.py`
- `backend/app/services/backups/sqlite_restore.py`
- `backend/app/services/collaboration_ai_guard.py`
- `backend/app/services/personal_projection.py`
- `backend/app/services/project_transfer/exporter.py`
- `backend/app/services/task_engine/execution_identity.py`
- `backend/app/services/task_engine/registry.py`
- `backend/app/services/task_service.py`
- `backend/tests/test_agent_api.py`
- `backend/tests/test_ai_config_instance_migration.py`
- `backend/tests/test_batch_revision_transfer.py`
- `backend/tests/test_category_transfer.py`
- `backend/tests/test_chapter_claim_migration.py`
- `backend/tests/test_consistency_impact_transfer.py`
- `backend/tests/test_consistency_transfer.py`
- `backend/tests/test_drama_asset_media.py`
- `backend/tests/test_drama_backup_notice.py`
- `backend/tests/test_drama_episode_models.py`
- `backend/tests/test_drama_media_exports.py`
- `backend/tests/test_drama_media_integration.py`
- `backend/tests/test_drama_media_review.py`
- `backend/tests/test_drama_registration.py`
- `backend/tests/test_drama_videos.py`
- `backend/tests/test_feature_plugins_registry.py`
- `backend/tests/test_kb_index_claims.py`
- `backend/tests/test_media_ffmpeg.py`
- `backend/tests/test_mention_compat.py`
- `backend/tests/test_notes.py`
- `backend/tests/test_pen_names.py`
- `backend/tests/test_plugin_upload_limits.py`
- `backend/tests/test_project_cover.py`
- `backend/tests/test_project_transfer.py`
- `backend/tests/test_reader.py`
- `backend/tests/test_rich_document_transfer.py`
- `backend/tests/test_scene_transfer.py`
- `backend/tests/test_serialization_transfer.py`
- `backend/tests/test_series_transfer.py`
- `backend/tests/test_setting_ai_visibility_formats.py`
- `backend/tests/test_setting_fields_categories_roundtrip.py`

### 前端与测试（31 项）

- `frontend/src/api/types.ts`
- `frontend/src/components/media/MediaVideo.test.ts`
- `frontend/src/components/media/MediaVideo.tsx`
- `frontend/src/plugins/drama/api.ts`
- `frontend/src/plugins/drama/assetApi.ts`
- `frontend/src/plugins/drama/assetTypes.ts`
- `frontend/src/plugins/drama/components/AssetPictures.tsx`
- `frontend/src/plugins/drama/components/AssetStep.tsx`
- `frontend/src/plugins/drama/components/BatchImages.tsx`
- `frontend/src/plugins/drama/components/EpisodeModelSettings.test.ts`
- `frontend/src/plugins/drama/components/ExportStep.tsx`
- `frontend/src/plugins/drama/components/LookPictures.tsx`
- `frontend/src/plugins/drama/components/MediaRefresh.review.test.ts`
- `frontend/src/plugins/drama/components/MediaWorkflow.test.ts`
- `frontend/src/plugins/drama/components/ReferencePreview.tsx`
- `frontend/src/plugins/drama/components/TaskPanel.test.ts`
- `frontend/src/plugins/drama/components/TaskPanel.tsx`
- `frontend/src/plugins/drama/components/VideoConfirm.tsx`
- `frontend/src/plugins/drama/components/VideoStep.tsx`
- `frontend/src/plugins/drama/components/VideoVersions.tsx`
- `frontend/src/plugins/drama/drama.test.ts`
- `frontend/src/plugins/drama/index.tsx`
- `frontend/src/plugins/drama/mediaApi.test.ts`
- `frontend/src/plugins/drama/mediaApi.ts`
- `frontend/src/plugins/drama/mediaState.test.ts`
- `frontend/src/plugins/drama/mediaState.ts`
- `frontend/src/plugins/drama/pages/EpisodeWorkbench.tsx`
- `frontend/src/plugins/drama/pages/SeriesDetail.tsx`
- `frontend/src/plugins/drama/pages/drama.css`
- `frontend/src/plugins/drama/useEpisodeModelSettings.ts`
- `frontend/src/plugins/drama/useMergeTask.ts`

### 部署与使用说明（5 项）

- `.env.example`
- `Dockerfile`
- `README.md`
- `docker-compose.multi.yml`
- `docker-compose.yml`

### Trellis 规范、任务与验收（18 项）

- `.trellis/spec/backend/drama.md`
- `.trellis/spec/backend/feature-plugins.md`
- `.trellis/spec/backend/index.md`
- `.trellis/spec/backend/media-storage.md`
- `.trellis/tasks/11-27-short-drama-media/check.jsonl`
- `.trellis/tasks/11-27-short-drama-media/design.md`
- `.trellis/tasks/11-27-short-drama-media/implement.jsonl`
- `.trellis/tasks/11-27-short-drama-media/implement.md`
- `.trellis/tasks/11-27-short-drama-media/prd.md`
- `.trellis/tasks/11-27-short-drama-media/research/agent-timeout-review.md`
- `.trellis/tasks/11-27-short-drama-media/research/commit-plan.md`
- `.trellis/tasks/11-27-short-drama-media/research/completion-contract.md`
- `.trellis/tasks/11-27-short-drama-media/research/media-completion-browser.md`
- `.trellis/tasks/11-27-short-drama-media/research/media-completion-docker.md`
- `.trellis/tasks/11-27-short-drama-media/research/media-completion-http.md`
- `.trellis/tasks/11-27-short-drama-media/research/media-completion-postgres.md`
- `.trellis/tasks/11-27-short-drama-media/research/verification.md`
- `.trellis/tasks/11-27-short-drama-media/task.json`

## 2. 提交后的收口

归档 `11-27-short-drama-media`，记录本轮会话。归档和日志由 Trellis 生成独立记录提交。

## 文件归属

共 134 个文件，均为本轮实施、修复、测试或文档。没有无法识别的用户改动。验收依赖链接 `backend/.venv` 已移除。

## 确认依据

仓库 `.trellis/workflow.md` 第 3.4 步要求 “Present the plan once, ask for one-shot confirmation”；本计划用于一次确认功能提交与随后归档。

2026-11-29 用户已明确确认：“提交 收尾 合并到main，不推送”。按本计划提交并归档、记录会话，随后合并到本地 `main`；不推送远端。
