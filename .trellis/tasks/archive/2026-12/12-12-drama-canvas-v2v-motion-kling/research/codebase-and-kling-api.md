# 代码库现状与可灵原生视频 API 调研

## 1. 现有代码库视频与画布基线（已实证）

### 1.1 视频模型配置与适配器层
- `backend/app/schemas/ai_config.py:7-65`
  - `ProviderName` 已包含 `"kling"`，但目前归在 `LIP_SYNC_ONLY_PROVIDERS = frozenset({"kling", "sync", "self_hosted_lipsync"})`，`VIDEO_PROVIDERS = frozenset({"volcengine", "minimax", "aliyun_wan", "openai_compat"})`。
  - `ai_configs` 表（`backend/app/models/entities.py:165-191`）无数据库层 `provider`/`model_type` CHECK 约束，仅应用层与用量/外部任务表有约束。
  - 前端 `frontend/src/api/aiConfigs.ts:31,56` 与 `frontend/src/utils/aiConfigs.ts:151,185`、`frontend/src/pages/AIConfigPage.tsx:110,126,531` 已有 `kling: '可灵 Kling'` 的显示标签、AK:SK 提示与默认地址文案，目前仅开放 `lip_sync`。
- `backend/app/ai/providers/lip_sync/kling.py:23-61`
  - 已有可灵认证基础：`default_base = "https://api.klingai.com"`、`version_path = "/v1"`、支持 `AccessKey:SecretKey` 生成 1800s HS256 JWT 或直接传入 Bearer Token（`eyJ...`）；该鉴权工具可抽为公共 helper 供 `video/kling.py` 与 `lip_sync/kling.py` 复用。
- `backend/app/ai/providers/video/base.py:28-55,140-221`
  - `VideoRequest` 已包含 `images`、`first_frame`、`last_frame`、`generate_audio`、`video_urls`、`audio_urls`。
  - `VideoCapabilities` 已包含 `max_images`、`durations`、`resolutions`、`aspect_ratios`、`can_cancel`、`max_videos`、`max_audios`、`supports_first_frame`、`supports_last_frame`。
  - `VolcengineVideo`（`max_videos=3/5/10`）、`MiniMaxVideo`（`max_videos=3`）、`WanVideo`（`max_videos=5`）均已在 `media_entries()` 中将 `video_urls` 映射为 `reference_video`；`OpenAIVideo`（`max_videos=0`）仅支持 1 张首帧图。
- `backend/app/ai/video_job_inputs.py:19-102`
  - `VideoInputs` 已支持 `video_ids`（通过 `signing.external_url` 签发公网外链，缺失 `PUBLIC_BASE_URL`/S3 时报 400），并对 `aliyun_wan` 校验参考视频 + 输出总时长 `<= 30s`。
- `backend/app/ai/external_jobs.py:1-250`
  - 统一驱动 `kind IN ('video', 'lip_sync')` 外部异步任务，含 `created -> submitting -> submitted -> succeeded/failed` 幂等台账、中断续等、协作者授权围栏、按秒预算预检与用量结算。

### 1.2 画布 DAG、连线角色与视频运行链路
- `backend/app/plugins/drama/canvas_models.py:30,119-139`
  - `DramaCanvasEdge.role` 当前数据库 CHECK 约束仅允许 `('default','first_frame','last_frame','reference','audio')`。新增 `motion_ref` / `style_ref` 需要 Alembic 迁移（`0098`）及 `sqlite_restore.py` 约束校验更新。
- `backend/app/plugins/drama/services/canvas.py:116-239` 与 `frontend/src/plugins/drama/canvas/model.ts:246-280`、`frontend/src/plugins/drama/canvas/connectionCases.json:69-136`
  - 前后端共享 `connectionCases.json`。目前普通 `video -> video`（`ref_type is None`）仅允许 `role == "default"`（对口型源视频）且单目标至多 1 条普通源视频边。
- `backend/app/plugins/drama/services/canvas_run.py:669-694`
  - `require_video_not_lip_sync_mode` 当前拦截所有带有上游普通视频入边的节点发起普通视频生成；接入 `motion_ref` / `style_ref` 后须区分 `default`（对口型源视频）与 `motion_ref`/`style_ref`（V2V 参考视频）。
- `backend/app/plugins/drama/services/canvas_timeline.py:121-157`
  - `collect_ready_video_clips` 对下游存在就绪普通视频节点消费的源视频执行末端去重（同样适用于 V2V 下游成片避免把动作参考视频误入时间线）。
- `backend/app/plugins/drama/canvas_handler.py:844-936`
  - 当前 `video` 节点提交 `VideoInputs` 时仅注入 `image_ids`/`first_frame_id`/`last_frame_id`/`audio_ids`，未注入 `assembled.video_nodes`。
- `backend/app/plugins/drama/services/canvas_fingerprint.py:13-28,98-134`
  - `_STALE_RELEVANT_SETTINGS` 包含视频基础设置；`upstreams` 已含 `edge_role` 与 `media_object_id`，新增 V2V 角色和节点级原生参数（运镜/运动幅度/运动笔刷等）需纳入指纹。

### 1.3 视频后处理与模型槽位先例
- **视频擦除（第 35 项）**：`backend/app/plugins/drama/canvas_video_erase_handler.py` + `backend/app/ai/providers/video_erase.py`
  - 模式：`ffmpeg_delogo`（本地 FFmpeg，仅需 `content.edit`）与 `external_api`（`openai_compat` 视频配置或部署级 `VIDEO_ERASE_API_URL`，需 `ai.use`）。
  - 独立任务 `drama.canvas_video_erase`（`non_ai_admission=True`, `atomic_finalization=True`），输出 `DramaCanvasResult(kind="video", source="edited")`，支持历史回切、分镜派生、源/目标忙碌保护。
- **图像后处理（第 42 项）**：`backend/app/ai/providers/image_tool/` + `backend/alembic/versions/0097_image_tool_model_type.py`
  - 独立 `AIConfig.model_type = "image_tool"` + 通用协议 v1 + 专有厂商适配 + 按次计价 + `drama_canvas_model_preferences` 子槽位（`image_remove_bg_config_id` / `image_upscale_config_id`）。
  - 严格原则：专有能力不静默降级为插值假 AI；受理阶段静态能力矩阵校验，禁止静默丢弃用户参数。
- **数据库与备份版本基线**：
  - 当前最新 Alembic 迁移：`0097_image_tool_model_type.py`（`APP_SCHEMA = "0097"`）。
  - 当前单书备份格式：`v27`。新增边角色（`motion_ref`/`style_ref`）或视频节点新 `settings` 字段时需评估升级单书备份至 `v28` 并拒绝旧版夹带。

---

## 2. 可灵（Kling）原生视频 API 调研摘要

- **基础端点与鉴权**：
  - 官方集群常见 `https://api-beijing.klingai.com`、`https://api-singapore.klingai.com`、`https://api.klingai.com`，路径前缀 `/v1`；鉴权支持 `AccessKey:SecretKey` 签名 HS256 JWT（`iss=ak, exp=now+1800, nbf=now-5`）或直接 Bearer Token，与现有 `lip_sync/kling.py` 一致。
  - 异步任务模式：提交返回 `{"code": 0, "data": {"task_id": "..."}}`，轮询 `GET /v1/videos/{endpoint}/{task_id}`，结果在 `data.task_result.videos[0].{url, duration}`。
- **核心视频端点与能力**：
  1. **文生视频** `POST /v1/videos/text2video`：支持 `model_name`、`prompt`、`negative_prompt`、`cfg_scale`（0–1）、`mode`（`std`/`pro`）、`duration`（`"5"`/`"10"`）、`aspect_ratio`、`camera_control`（`type`: `simple` / `down_back` / `forward_up` / `right_turn_forward` / `left_turn_forward`；`simple` 下 `config` 支持 `horizontal/vertical/pan/tilt/roll/zoom` 取值 `-10..10`）。
  2. **图生视频** `POST /v1/videos/image2video`：支持 `image`（首帧）、`image_tail`（尾帧）、`camera_control`、`static_mask`（静止笔刷蒙版）、`dynamic_masks`（最多 6 组，每组 `{mask, trajectories: [{x, y}, ...]}`，运动笔刷）。注：部分字段存在官方互斥约束（如首尾帧与运镜/动态笔刷的组合限制，具体依型号版本在 `validate()` 显式校验）。
  3. **动作控制 / 动作迁移（Motion Control）** `POST /v1/videos/motion-control`：将参考视频中的动作/手势节奏迁移到目标静态角色首帧图（含 `character_orientation` 控制空间朝向对齐 `video` 或 `image`，以及音轨保留选项）。
  4. **全能视频 / 多主体与视频重绘（Omni Video / Multi-Image2Video）** `POST /v1/videos/omni-video`（及 `multi-image2video`）：支持 `image_list` / `video_list`（`refer_type` 区分参考/编辑基源）与多参考图主体一致性绑定。
- **关键工程约束**：
  - 可灵不同端点的轮询路径随提交端点而异（如 `text2video/{id}` vs `image2video/{id}` vs `motion-control/{id}` vs `omni-video/{id}`）。现有 `VideoProvider.poll(external_id)` 只接收一个 `external_id` 字符串，因此在 `KlingVideo` 中可通过编码前缀（如 `i2v:<task_id>` / `t2v:<task_id>` / `mc:<task_id>` / `omni:<task_id>`，或统一合规的 `task_id` 字符集 `i2v_<id>`/`t2v_<id>`）在不破坏 `ai_external_jobs` 单字符串 `external_id` 契约的前提下精确路由轮询！
