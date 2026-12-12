# 子任务 3 执行计划：视频后期增强（AI 超分、插帧提帧率与 `video_tool` 接入）

> 前置条件：子任务 1 已合并且数据库处于 `0098`；启动 `python3 ./.trellis/scripts/task.py start 12-12-drama-video-enhance-upscale-interpolate` 并加载 `trellis-before-dev`。

## 1. 顺序实施清单

### 第一步：迁移 `0099`、`video_tool` 配置、计价与外部任务基础设施（后端）
- [ ] 新增 Alembic 迁移 `backend/alembic/versions/0099_ai_config_video_tool.py`（扩展 `ai_external_jobs.kind`、`ai_model_prices.rate_shape`、`ai_usage_calls` 3 约束及 `drama_canvas_model_preferences` 2 列 + 完整有损降级守卫）。
- [ ] 更新 `backend/app/models/ai_external_jobs.py`、`backend/app/models/ai_usage.py`、`backend/app/plugins/drama/canvas_models.py` 同步 ORM 约束与偏好列。
- [ ] 更新 `backend/app/services/backups/sqlite_restore.py` 补齐 `revision >= 99` 双向校验，并确认 `>= 95`/`>= 97` 检验不受影响。
- [ ] 更新 `backend/app/services/project_transfer/exporter.py` 将 `APP_SCHEMA` 升至 `"0099"`（单书备份格式保持 `v28`），同步相关测试的 `APP_SCHEMA` 断言。
- [ ] 更新 `backend/app/schemas/ai_config.py`（新增 `video_tool` 与 `self_hosted_video`）、`ai_config_service.py`（`MODEL_TYPE_LABELS`、`_test_video_tool_config` 零成本探测）、`collaboration_ai_guard.py`、`task_engine/admission.py`。
- [ ] 更新 `backend/app/services/ai_usage_storage.py`、`ai_usage_query.py`、`ai_media_billing.py`、`schemas/ai_usage.py`（`video_tool` 按秒计价、预算预检与 `video_tool_seconds` 汇总）。

### 第二步：`video_tool` 适配器、FFmpeg `minterpolate` 与外部台账接入
- [ ] 新增 `backend/app/ai/providers/video_tool/{__init__.py,base.py,capabilities.py,generic.py,self_hosted.py}`（通用协议 v1、SSRF/无重定向/流式限额/错误脱敏、零成本 `/capabilities`）。
- [ ] 新增 `backend/app/ai/video_tool_job_inputs.py`（受控 `.tmp/video_tool_staging/` 暂存 + `media/cleanup.py` `sweep()` 孤儿回收 + 外链/流式直传选择）。
- [ ] 扩展 `backend/app/ai/external_jobs.py` 支持 `kind == "video_tool"`（建台账、驱动轮询、远端取消、按秒计量）。
- [ ] 扩展 `backend/app/media/ffmpeg.py` 新增 `probe_video_metadata` 与 `interpolate_video_frames`（`minterpolate` 60fps、时长/帧率预检、取消终止与临时目录清理）。

### 第三步：短剧画布视频增强服务、处理器与路由
- [ ] 更新 `backend/app/plugins/drama/canvas_schemas.py`（`CanvasModels`/`CanvasModelsPatch`/`CanvasModelsOut` 新增 `video_upscale`/`video_interpolate`；新增 `CanvasVideoEnhanceRequest`/`CapabilitiesOut`/`Out`）与 `services/canvas_models.py`（`VIDEO_TOOL_SLOTS` 隔离解析）。
- [ ] 新增 `backend/app/plugins/drama/services/canvas_video_enhance.py` 与 `backend/app/plugins/drama/canvas_video_enhance_handler.py`（`drama.canvas_video_enhance` 双引擎处理、输出分辨率/帧率 FFprobe 真实性复核、历史版本与派生新节点、忙碌互斥与取消清理）。
- [ ] 注册处理器到 `backend/app/plugins/drama/manifest.py`，在 `api/canvas.py` 暴露 `/video-enhance/capabilities` 与 `/enhance-video`；在 `services/canvas.py`（`_active_node_task`）与 `services/media_lifecycle.py` 纳入运行中保护；在 `canvas_fingerprint.py` 处理增强结果与回切语义。

### 第四步：前端配置/计价、画布模型子槽位与懒加载增强弹窗
- [ ] 更新 `frontend/src/api/types.ts`、`frontend/src/api/aiConfigs.ts`、`frontend/src/utils/aiConfigs.ts`、`frontend/src/pages/AIConfigPage.tsx` 及计价/用量组件（`UsagePriceModal`、`UsageLedgerViews`）支持 `video_tool` 与 `self_hosted_video`。
- [ ] 更新 `frontend/src/plugins/drama/canvas/{types.ts,api.ts,canvasModels.ts,CanvasModelBar.tsx,taskState.ts}` 新增视频槽位旁「超分 / 插帧」子槽位 Popover 与 `drama.canvas_video_enhance` 任务追踪。
- [ ] 新增懒加载 `frontend/src/plugins/drama/canvas/CanvasVideoEnhanceModal.tsx`（与 `.css`，零硬编码色值，双层快捷键屏蔽），在 `CanvasPage.tsx`、`CanvasNodes.tsx`、`NodeDetails.tsx` 接入「画质增强」入口与历史版本增强标签。

### 第五步：自动化测试与质量门禁
- [ ] 后端新增：
  - `backend/tests/test_video_tool_providers.py`（`httpx.MockTransport` 模拟通用协议 v1 超分/插帧、同步/异步/下载/取消、SSRF 重定向/非同源剥鉴权、假超分尺寸/帧率复核拒收、零成本连通测试）；
  - `backend/tests/test_video_tool_migration.py`（`0098 <-> 0099` 升降级、非空降级拦截、`sqlite_restore` 含 `0095`/`0097`/`0099` 联检）；
  - `backend/tests/test_drama_canvas_video_enhance.py`（真实 FFmpeg `minterpolate` 24fps→60fps 验证、`upscale + local_ffmpeg` 422 拒收、云端 `video_tool` 端到端 + 中断续等 + `on_abort` 取消、子槽位隔离、按秒计费与预算、协作者授权与撤权、历史回切、分镜派生、忙碌 409 与孤儿暂存回收）。
- [ ] 前端新增 `frontend/src/plugins/drama/canvas/videoEnhance.test.ts`，更新 `aiConfigs.test.ts`、`canvasModels.test.ts`、`CanvasModelBar.test.ts`、`UsageLedgerViews.test.ts`、`taskState.test.ts`，通过 `noHardcodedColors.test.ts` 与懒加载分包静态传递依赖审计。

## 2. 验证命令

```bash
cd backend && uv run ruff check .
cd backend && uv run pytest \
  tests/test_video_tool_providers.py \
  tests/test_video_tool_migration.py \
  tests/test_drama_canvas_video_enhance.py \
  tests/test_drama_canvas_models.py \
  tests/test_drama_canvas_lip_sync.py \
  tests/test_image_tool_migration.py \
  tests/test_media_ffmpeg.py \
  tests/test_project_transfer.py

cd frontend && npm run lint && npm run build && npm test
```

## 3. 风险点与回滚点

- **风险点 1**：`0099` 修改 `ck_ai_model_prices_rate_shape` 时若写错子句顺序，会导致 `sqlite_restore` 误判 `>=95` 对口型快照——必须在 `test_video_tool_migration.py` 中对 `0095`/`0097`/`0099` 三个版本快照做全覆盖校验。
- **风险点 2**：FFmpeg `minterpolate` 对高分辨率长视频 CPU 耗时较高——必须设时长上限（≤60s）、有界超时并在取消时立即终止子进程。
- **回滚点**：执行 `alembic downgrade 0098` + 回退本子任务提交即可干净还原。
