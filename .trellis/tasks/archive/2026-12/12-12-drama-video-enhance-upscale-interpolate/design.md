# 子任务 3 技术设计：视频后期增强（AI 超分、插帧提帧率与 `video_tool` 接入）

## 1. 数据模型与迁移 `0099_ai_config_video_tool.py`

### 1.1 CHECK 约束与 `sqlite_restore.py` 兼容设计
- `ai_external_jobs.ck_ai_external_jobs_kind`：`kind IN ('video', 'lip_sync', 'video_tool')`
- `ai_model_prices.ck_ai_model_prices_rate_shape`：
  - 沿用 `0097` 的 `((model_type = 'image' OR model_type = 'image_tool') ...)` 写法；
  - 将视频按秒计价分支更新为 `model_type IN ('video', 'lip_sync', 'video_tool') AND video_price_nano IS NOT NULL ...`。
  - 关键验证：`sqlite_restore.py` 解析第一个 `model_type IN (...)` 时可同时命中 `'lip_sync'`（`>=95`）与 `'video_tool'`（`>=99`），与 `0097` 的 `_check_has_image_tool_rate_shape` 零冲突！
- `ai_usage_calls`：
  - `ck_ai_usage_calls_model_type`：`model_type IN ('text', 'embedding', 'image', 'video', 'audio', 'lip_sync', 'image_tool', 'video_tool')`
  - `ck_ai_usage_calls_video_seconds`：`video_seconds IS NULL OR (model_type IN ('video', 'lip_sync', 'video_tool') AND video_seconds BETWEEN 0 AND 1000)`
  - `ck_ai_usage_calls_price_video_nano`：`price_video_nano IS NULL OR (model_type IN ('video', 'lip_sync', 'video_tool') AND price_video_nano BETWEEN 0 AND ...)`
- `drama_canvas_model_preferences`：
  - 新增 `video_upscale_config_id`、`video_interpolate_config_id`（`Integer, nullable=True, ForeignKey("ai_configs.id", ondelete="SET NULL")`，各自建索引）。
  - `canvas_models.py` 扩展 `SLOT_MODEL_TYPE` 新增 `"video_upscale": "video_tool"`, `"video_interpolate": "video_tool"`，并新增 `VIDEO_TOOL_SLOTS = {"upscale": "video_upscale", "interpolate": "video_interpolate"}`；解析 `video_tool` 时只读对应子槽位，严禁回退 `video` 主槽位。

### 1.2 有损降级保护（`downgrade()`）
- PostgreSQL 锁表（`ai_configs`, `ai_external_jobs`, `ai_model_prices`, `ai_usage_calls`, `drama_canvas_model_preferences`, `tasks`）`IN ACCESS EXCLUSIVE MODE`；SQLite 获取写事务锁；
- 扫描以上 6 表是否存在 `model_type='video_tool'` / `provider='self_hosted_video'` / `kind='video_tool'` / 两新偏好列非空 / 活跃 `drama.canvas_video_enhance`（`video_tool` 引擎）任务；任一存在即抛 `RuntimeError` 拒绝降级。

## 2. 通用视频后处理协议 v1（`backend/app/ai/providers/video_tool/`）

### 2.1 接口协议
- Base URL 规整复用 `app/ai/providers/private_http.py:versioned_base_url(base, version="/v1")`。
- 鉴权：`Authorization: Bearer <api_key>`（`self_hosted_video` / `openai_compat` Key 为空或 `none` 时不发送）。
- **零成本能力声明**：`GET {base}/videos/capabilities` → 可选返回 `{"upscale": {"resolutions": ["1080p", "4k"], "fidelity": true}, "interpolate": {"fps": [60]}, "input_transport": "multipart_upload" | "signed_url"}`（404/405/501 按默认静态能力处理）。
- **提交端点**：
  - 超分：`POST {base}/videos/upscale`
  - 插帧：`POST {base}/videos/interpolate`
  - 传输形态：
    - `self_hosted_video` 默认 `multipart_upload`（流式上传受控暂存视频文件 + 表单字段 `model`, `target_resolution`/`target_fps`, `fidelity`），无需 `PUBLIC_BASE_URL`；
    - `openai_compat` 默认 `auto`（有公网签名外链时发送 JSON `{model, video_url, ...}`，无公网外链且支持本地直传时自动回退流式 multipart，与 `lip_sync/openai_compat.py` 保持一致）。
- **异步轮询与下载**：
  - 提交返回 `task_id` / `id`（若服务直接同步返回最终 `video_url` 或成功收据也兼容为立即完成态）；
  - 轮询 `GET {base}/videos/tasks/{id}`，解析统一 `RUNNING/SUCCESS/FAILURE` 状态；结果地址优先取 `video_url`/`url`，无外部 URL 时读同源 `GET {base}/videos/tasks/{id}/content`（仅同源附带鉴权头）；
  - 远端取消：`DELETE {base}/videos/tasks/{id}`（404/405/501 静默容忍）。

### 2.2 输出真实性复核（严防假超分 / 假插帧）
- 下载落地后先校验魔数（`video/mp4` 或 `video/webm`）与文件大小上限（与画布视频存储上限一致，或针对 4K 放宽至独立上限如 `500MB` 并在前端/后端统一明确）；
- 运行 `ffprobe` 读取输出真实 `(width, height, fps, duration_ms)`：
  - **超分复核**：目标 `1080p` 要求输出长边 `>= 1800` 或短边 `>= 1000` 且严格大于源视频对应边（若源已是 1080p 选 4K 则要求输出长边 `>= 3600` 或短边 `>= 2000`），且不得低于目标 90% 阈值；受理前若源视频长短边已满足目标档位直接 400 拒绝（如源已是 1080p 拒收 1080p 超分，请改选 4K）；
  - **插帧复核**：目标 `60fps` 要求输出平均帧率 `>= 55fps` 且高于源帧率；
  - 不满足复核条件时直接判任务失败（不回退、不发布到节点）。

## 3. 本地 FFmpeg `minterpolate` 轻量插帧（`backend/app/media/ffmpeg.py`）

- 新增 `probe_video_metadata(path, *, settings=None) -> VideoMetadata(width, height, fps, duration_ms, has_audio)`（从 `ffprobe` 解析 `avg_frame_rate` / `r_frame_rate`）。
- 新增 `interpolate_video_frames(source, out, *, target_fps=60, settings=None) -> int`：
  - 前置核查：时长 `<= 60_000ms`（避免 10 分钟大视频把 CPU 跑爆），源帧率 `< 58fps`（已接近或达到 60fps 直接拒收）；
  - 参数：`-vf "minterpolate=fps=60:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1,format=yuv420p" -c:v libx264 -preset medium -crf 20 -pix_fmt yuv420p -movflags +faststart`；有音轨时 `-c:a aac -b:a 192k`，无音轨时 `-an`；
  - 有界超时（如 `600s`），任务取消时经 `_stop(process)` 立即杀子进程并在 `temporary_directory` 清理临时文件。

## 4. 任务处理器 `CanvasVideoEnhanceHandler`（双引擎统一调度）

- **单任务 KIND**：`drama.canvas_video_enhance`，统一支持双引擎（与 `CanvasVideoEraseHandler` + `CanvasLipSyncHandler` 融合的最佳实践）：
  - `execution_identity_aware = True`、`collaboration_execution_ready = True`、`non_ai_admission = True`（当 `engine == "video_tool"` 时在入口与锁内走完整的 `preflight_project_model(..., "video_tool")`、`prepare_task_admission` 与 `external_jobs.create_job(..., kind="video_tool")`；当 `engine == "local_ffmpeg"` 时零模型绑定、仅校验 `content.edit`）、`atomic_finalization = True`、`resume_after_interrupt = True`、`abort_status_aware = True`、`retryable = False`。
- **互斥与忙碌保护**：
  - `canvas.py:_active_node_task` 纳入 `"drama.canvas_video_enhance"`（覆盖 `source_node_id` 与 `target_node_id`）；
  - `media_lifecycle` 同样拦截运行中的 `drama.canvas_video_enhance` 引用的分镜/集/结果删除（返回 409）。
- **版本回切与过期追踪**：
  - 产出 `DramaCanvasResult(kind="video", source="edited")`，在 `params` 记录 `fingerprint_kind="video_enhance"`、`enhance_operation`、`enhance_engine`、`source_resolution`、`target_resolution`、`source_fps`、`target_fps`、`from_node_id`、`from_result_id`、`from_object_id`；
  - 历史中保留原 720p / 24fps 视频随时可一键回切；回切至原视频后按原视频指纹计算不误标过期。

## 5. 前端设计要点

- `CanvasModelBar.tsx`：沿用图像槽位 `IMAGE_TOOL_SUB_SLOTS` 模式，在视频槽位旁新增 `VIDEO_TOOL_SUB_SLOTS` Popover（`video_upscale`「超分模型」与 `video_interpolate`「插帧模型」），保持 5 主槽位不拥挤。
- `CanvasVideoEnhanceModal.tsx`：独立 `React.lazy` 懒加载分包，打开时查询 `/video-enhance/capabilities` 与源视频元数据（若有），在「AI 视频超分」页展示仅专有引擎选项（无配置时直接引导跳转 `/settings/ai` 新增「视频后处理」配置），在「插帧提帧率」页展示「本地 FFmpeg（免费轻量）」与「专有云端模型」双引擎单选，零硬编码颜色。
