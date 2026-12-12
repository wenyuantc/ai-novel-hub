# 子任务 1 技术设计：可灵原生视频接入、动态能力参数与 V2V 连线

## 1. 架构与模块边界

### 1.1 可灵鉴权复用（`backend/app/ai/providers/kling_auth.py`）
- 从 `backend/app/ai/providers/lip_sync/kling.py` 抽离 `kling_auth_headers(api_key: str) -> dict[str, str]` 与 `build_kling_jwt(access_key: str, secret_key: str) -> str`（HS256, `exp=now+1800`, `nbf=now-5`）。
- 若 `api_key` 含 `:` 且不以 `eyJ` 开头，拆分为 `AK:SK` 实时签发短期 JWT；否则直接作为 Bearer Token。
- `lip_sync/kling.py` 与新 `video/kling.py` 共用该模块，保持单一来源。

### 1.2 `KlingVideo` 适配器（`backend/app/ai/providers/video/kling.py`）
- `default_base = "https://api.klingai.com"`，`version_path = "/v1"`，`reference_image_limits = (300, 8192, 2.5)`。
- **支持模型族与能力表（`KlingVideo.capabilities(model)`）**：
  - 支持常见可灵型号（如 `kling-v1-6`、`kling-v2-master`、`kling-v2-1`、`kling-v2-1-master`、`kling-v2-5-turbo`、`kling-v2-6`、`kling-v3`、`kling-video-o1`、`kling-v3-omni` 等，以规范化型号前缀判定精确能力矩阵，拒绝空白或明显非可灵模型名）：
    - `durations`: `(5, 10)`，`allowed_durations: (5, 10)`（`omni`/`v3` 可按能力扩展 `(3, 15)` / `(5, 10)`）；
    - `resolutions`: `("720p", "1080p")`；`aspect_ratios`: `("16:9", "9:16", "1:1")`；`can_cancel`: `False`；
    - `supports_first_frame=True`、`supports_last_frame=True`、`max_images`: 多参考/Omni 型号为 4–7、常规 I2V 为 2；`max_videos`: 1；
    - `supports_motion_ref=True`（经 `videos/motion-control`）；`supports_style_ref=True`（经 `videos/omni-video`）；
    - `supports_camera_control=True`（预设 `simple`, `down_back`, `forward_up`, `right_turn_forward`, `left_turn_forward`）；
    - `supports_motion_strength=True`（映射 `cfg_scale`，前端语义 0–1 自由度/强度）；
    - `supports_quality_mode=True`（`std` / `pro`）；`supports_negative_prompt=True`；
    - `supports_character_orientation=True`；`supports_subject_binding=True`；
    - `supports_motion_brush`: 对支持 `dynamic_masks` 的 I2V 型号为 `True`（如 `kling-v1-6` / `kling-v2-1` / `kling-v2-6` / `kling-v3`），供子任务 2 消费。
- **端点自动路由与显式互斥校验（`validate()` + `submit()`）**：
  1. `video_role == "motion_ref"`：路由 `POST videos/motion-control`。校验：须提供 1 段 `video_urls[0]` 与 1 张首帧/参考角色图（`first_frame` 或 `images[0]`）；不得同时提供 `last_frame` 或 `camera_control`（显式中文 400 拒绝）。载荷含 `model_name`、`image_url`（或 base64 data）、`video_url`、`prompt`、`character_orientation`（默认 `"video"`）、`mode`、`keep_original_sound`（由 `generate_audio` 映射）。
  2. `video_role == "style_ref"` 或 `subject_binding == True` 或 `len(images) >= 2`：路由 `POST videos/omni-video`。载荷含 `model_name`、`prompt`、`aspect_ratio`、`duration`、`mode`、`image_list`（首帧/尾帧/主体参考图）、`video_list`（携带 `video_url` 与 `refer_type="base"` 或 `"feature"`）；不支持同时启用 `camera_control` 时显式拒绝。
  3. 有 `first_frame` 或 `images[0]`（无 V2V 视频）：路由 `POST videos/image2video`。载荷含 `model_name`、`image`、`image_tail`（有 `last_frame` 时）、`prompt`、`negative_prompt`、`cfg_scale`、`mode`、`duration`（字符串 `"5"`/`"10"`）、`camera_control`（校验与 `image_tail` 的官方互斥约束）。
  4. 纯文本：路由 `POST videos/text2video`。载荷含 `model_name`、`prompt`、`negative_prompt`、`cfg_scale`、`mode`、`duration`、`aspect_ratio`、`camera_control`。
- **无状态轮询路由（`external_id` 编码）**：
  - 提交成功返回 `f"{route_prefix}--{raw_task_id}"`（其中 `route_prefix ∈ {"t2v", "i2v", "mc", "omni"}`，仍完全满足 `video/base.py:task_id` 正则 `[A-Za-z0-9_-][A-Za-z0-9_.-]{0,254}`）；
  - `poll(external_id)` 解析前缀还原路径 `GET videos/{endpoint}/{raw_task_id}`，解析 `data.task_status`（`submitted`/`processing` → `running`，`succeed` → `succeeded`，`failed` → `failed`）与 `data.task_result.videos[0].{url, duration}`；
  - 进程硬杀或跨实例重启后，仅凭 `ai_external_jobs.external_id` 即可准确续等！

### 1.3 既有厂商 V2V 与能力表对齐
- `VideoRequest` 新增可选字段：`video_role: Literal["motion_ref", "style_ref"] | None = None`、`camera_control: dict | None = None`、`motion_strength: float | None = None`、`quality_mode: Literal["std", "pro"] | None = None`、`negative_prompt: str = ""`、`character_orientation: Literal["video", "image"] | None = None`、`subject_binding: bool = False`。
- `VideoProvider.validate(request)` 统一基于 `capabilities(request.model)` 执行所有新增能力硬校验：
  - 若 `video_role == "motion_ref"` 且 `not cap.supports_motion_ref` → 抛 `AIProviderError("当前视频模型不支持动作迁移参考（motion_ref），请切换可灵或支持参考视频的模型")`；
  - 若 `video_role == "style_ref"` 且 `not cap.supports_style_ref` → 抛对应中文错误；
  - 同理校验 `camera_control`、`motion_strength`、`quality_mode`、`negative_prompt`、`character_orientation`、`subject_binding`、`allowed_durations`。
- `VolcengineVideo` / `MiniMaxVideo` / `WanVideo`：
  - 声明 `supports_motion_ref=True`、`supports_style_ref=True`（沿用各自已支持的 `reference_video` 通道），`supports_camera_control=False`、`supports_motion_brush=False` 等；
  - 提交时若 `video_role` 非空，将其 `video_urls` 走既有 `media_entries()` 序列化，并按角色标注语义（若厂商协议支持角色元数据则附带，否则明确写入结构化参考通道且不静默丢弃用户专属参数如 `character_orientation`——后者在非可灵厂商上直接 `validate()` 拒收）。
- `OpenAIVideo`：保持所有 V2V / 运镜 / 笔刷能力均为 `False`，确保 100% 向后兼容。

## 2. 画布连线、数据流与指纹契约

### 2.1 连线规则（前后端共享 `connectionCases.json`）
- `DramaCanvasEdge.role` 合法集合升级为 7 项：`default | first_frame | last_frame | reference | audio | motion_ref | style_ref`。
- `video(普通, ref_type is None) -> video(普通, ref_type is None)`：
  - 允许角色：`default`（对口型源视频）、`motion_ref`（动作迁移参考）、`style_ref`（视频重绘源）；
  - 单目标视频节点至多 1 条普通视频入边（无论角色），防混连冲突；
  - 禁止 `motion_ref`/`style_ref` 用于非 `video -> video` 连线；
  - 拖线默认角色（前端 `CanvasGraph.tsx` / `CanvasPage.tsx`）：目标节点 `settings.video_mode === 'lip_sync'` → `'default'`；否则 → `'motion_ref'`。
- `canvas_run.require_video_not_lip_sync_mode`：
  - 若 `node.settings.get("video_mode") == "lip_sync"` → 拒绝普通运行；
  - 若存在上游普通视频入边且 `edge.role == "default"` → 拒绝普通运行（提示切为对口型模式或改为 `motion_ref`/`style_ref`）；
  - 若上游普通视频入边为 `motion_ref` 或 `style_ref` → 允许普通视频生成，将 `assembled.video_nodes[0]` 写入 `VideoInputs.video_ids` 并传入 `video_role`！
- **对口型模式隔离**：`canvas_lip_sync_handler.py` 下游模式仅接受 `role == "default"` 的上游普通视频（遇到 `motion_ref`/`style_ref` 提示先切回「对口型源」或切回普通视频生成模式）。

### 2.2 视频能力接口与节点设置
- 新增 `GET /api/v1/plugins/drama/canvases/{cid}/video/capabilities?ai_config_id=<id?>`：
  - 复用与 `get_lip_sync_capabilities` 相同的安全解析顺序（显式 `ai_config_id` → 画布顶部 `video` 槽位 → 本人默认 → 协作者 `allow_owner_ai` 作者默认），仅返回脱敏能力矩阵与 `has_public_media_url`（提醒 V2V 需 `PUBLIC_BASE_URL` 或 S3），绝不暴露作者配置名或密钥。
- `CanvasNodeSettings`（视频节点白名单新增 6 字段）：`camera_control`、`motion_strength`、`video_quality_mode`、`negative_prompt`、`character_orientation`、`subject_binding`。
- `canvas_fingerprint.py`：`_STALE_RELEVANT_SETTINGS` 新增上述 6 字段；上游 `edge_role` 已参与指纹计算，因此切换 `motion_ref <-> style_ref` 或更换参考视频立即标 `is_stale=True`。

### 2.3 迁移 `0098`、`sqlite_restore.py` 与单书备份 `v28`
- **Alembic `0098_drama_canvas_v2v_roles.py`**：
  - `upgrade()`：通过 `_sqlite_fk_guard()` 重建 `drama_canvas_edges`，将 `ck_drama_canvas_edges_role` 更新为 `role IN ('default','first_frame','last_frame','reference','audio','motion_ref','style_ref')`。
  - `downgrade()`：PostgreSQL 取 `ACCESS EXCLUSIVE` 锁 / SQLite 写屏障；检查 `drama_canvas_edges WHERE role IN ('motion_ref','style_ref')`、`ai_configs WHERE provider='kling' AND model_type='video'`、`drama_canvas_nodes` 与 `drama_canvas_workflows` JSON 含 V2V 专属字段；非空则抛 `RuntimeError` 拒绝有损降级；否则恢复原 5 角色 CHECK。
- **`sqlite_restore.py`**：`revision >= 98` 时双向检验 `ck_drama_canvas_edges_role` 是否允许 `'motion_ref'` 与 `'style_ref'`。
- **单书备份 `v28`（`APP_SCHEMA = "0098"`）**：
  - `exporter.py` 升级 `FORMAT_VERSION = 28`、`APP_SCHEMA = "0098"`；
  - `importer.py` 新增 `_migrate_v27_to_v28`，拒绝 `version < 28` 夹带 `role IN ('motion_ref','style_ref')` 或视频节点含 `camera_control`/`motion_strength`/`video_quality_mode`/`negative_prompt`/`character_orientation`/`subject_binding`/`motion_brush`。

## 3. 前端设计要点

- **零硬编码配色**：在 `frontend/src/theme/palette.ts` 新增 V2V 边语义色（`motion_ref`、`style_ref`），并在 `canvas.css` 使用 CSS 变量。
- **深拷贝与撤销/409 重放**：`model.ts` `cloneNodeSettings` 深拷贝 `camera_control` 对象，避免撤销栈与乐观锁重放串改嵌套对象。
- **能力提示与草稿保留**：`NodeDetails.tsx` 拉取当前生效视频模型能力（随节点绑定或顶栏切换自动刷新），构造 `incompatibleSettings` 列表；若当前节点配置或入边包含不支持项，展示 Alert + 「一键清除不兼容参数」按钮，提交前阻断并给出明确原因。
