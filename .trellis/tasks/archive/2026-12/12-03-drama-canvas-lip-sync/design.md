# 技术设计：独立对口型（Lip-sync）节点与后配音口型同步

## 1. 数据库迁移（`0095_ai_config_lip_sync.py`）与快照恢复

严格遵循 [deployment-migrations.md](.trellis/spec/backend/deployment-migrations.md) 与 `0094` 的 `_sqlite_fk_guard()` 模式（不自行 commit/rollback，保留 `sqlite_sequence` 高水位与 `PRAGMA foreign_key_check`）：

1. **结构变更**：
   - `ai_external_jobs`（[ai_external_jobs.py](backend/app/models/ai_external_jobs.py#L15)）：`ck_ai_external_jobs_kind` 扩展为 `kind IN ('video', 'lip_sync')`。
   - `ai_model_prices`（[ai_usage.py](backend/app/models/ai_usage.py#L49-L59)）：`ck_ai_model_prices_rate_shape` 允许 `model_type IN ('video', 'lip_sync')` 使用 `video_price_nano`（其余单价列为空）。
   - `ai_usage_calls`（[ai_usage.py](backend/app/models/ai_usage.py#L124-L156)）：
     - `ck_ai_usage_calls_model_type`：`model_type IN ('text', 'embedding', 'image', 'video', 'audio', 'lip_sync')`；
     - `ck_ai_usage_calls_video_seconds`：`video_seconds IS NULL OR (model_type IN ('video', 'lip_sync') AND video_seconds BETWEEN 0 AND 1000)`；
     - `ck_ai_usage_calls_price_video_nano`：`price_video_nano IS NULL OR (model_type IN ('video', 'lip_sync') AND price_video_nano BETWEEN 0 AND ...)`。
   - `drama_canvas_model_preferences`（[canvas_models.py](backend/app/plugins/drama/canvas_models.py#L277-L286)）：新增可空列 `lip_sync_config_id INTEGER` + 外键 `fk_drama_canvas_model_preferences_lip_sync_config_id_ai_configs`（`ON DELETE SET NULL`）+ 索引 `ix_drama_canvas_model_preferences_lip_sync_config_id`。
2. **全表锁定与有损降级保护（`downgrade()`，修复 P1-18）**：
   - PostgreSQL 在检查前一次性锁住所有参与判断的表：`LOCK TABLE ai_configs, ai_external_jobs, ai_model_prices, ai_usage_calls, drama_canvas_model_preferences, drama_canvas_nodes, drama_canvas_edges, drama_canvas_results, drama_canvas_workflows, tasks IN ACCESS EXCLUSIVE MODE`。
   - 存在以下任一数据时抛出 `RuntimeError` 拒绝有损降级（失败时回滚，版本与结构不变）：
     - `ai_configs.model_type = 'lip_sync'`
     - `ai_external_jobs.kind = 'lip_sync'`
     - `ai_model_prices.model_type = 'lip_sync'` 或 `ai_usage_calls.model_type = 'lip_sync'`
     - `drama_canvas_model_preferences.lip_sync_config_id IS NOT NULL`
     - `tasks.kind = 'drama.canvas_lip_sync'`
     - `drama_canvas_nodes`（`type = 'video'` 且 `settings` 含 `video_mode` 或 `lip_sync`）
     - `drama_canvas_edges`（两端均为 `type = 'video' AND ref_type IS NULL` 的边）
     - `drama_canvas_results`（`params` 含 `fingerprint_kind = 'lip_sync'`）
     - `drama_canvas_workflows`（`graph` 含 `video_mode`/`lip_sync` 或 `video -> video` 边）。
3. **快照校验与历史迁移测试保护（修复 P1-19 & P2-01）**：
   - [sqlite_restore.py](backend/app/services/backups/sqlite_restore.py#L51-L91)：对 `int(revision) >= 95` 校验 5 个 CHECK 约束表达式均包含 `'lip_sync'`（`_check_allows_literal`），并校验 `drama_canvas_model_preferences` 含 `lip_sync_config_id` 列、指向 `ai_configs(id)` 的 `ON DELETE SET NULL` 外键与对应索引；低于 `95` 时反向校验不存在。
   - [test_drama_canvas_models.py](backend/tests/test_drama_canvas_models.py#L145-L160)：将 `0093` 迁移断言冻结为 `0093` 当时的 4 列外键/索引期望（不拿动态 `table.foreign_key_constraints` 破坏历史版本测试），另增 `0095` 完整结构、`ON DELETE SET NULL` 与损坏快照负例测试。
   - [test_ai_usage_migration.py](backend/tests/test_ai_usage_migration.py#L22-L44)：同步维护 `0061–0063` 历史基线 helper；核验 [test_ai_external_jobs_migration.py](backend/tests/test_ai_external_jobs_migration.py) 不受影响。

---

## 2. `AIConfig`、计费、协作围栏与任务受理

1. **Schema 与无认证自托管密钥契约（修复 P2-03）**：
   - [ai_config.py](backend/app/schemas/ai_config.py)：
     - `ModelType = Literal["text", "image", "embedding", "video", "audio", "lip_sync"]`
     - `ProviderName = Literal["openai_compat", "anthropic", "gemini", "volcengine", "minimax", "aliyun_wan", "kling", "sync", "self_hosted_lipsync"]`
     - `LIP_SYNC_ONLY_PROVIDERS = frozenset({"kling", "sync", "self_hosted_lipsync"})`
     - `LIP_SYNC_PROVIDERS = frozenset({"kling", "sync", "openai_compat", "self_hosted_lipsync"})`
     - `MANUAL_MODEL_PROVIDERS` 纳入 `kling`、`sync`、`self_hosted_lipsync`。
     - `check_model_provider` 与端点校验：`lip_sync` 下 `openai_compat` 与 `self_hosted_lipsync` 必填 `base_url`。
   - **自托管无认证密钥统一语义**：沿用 `AIConfigCreate` 已允许 `api_key=""` 的现状；在 [ai_config_service.py](backend/app/services/ai_config_service.py#L154-L163) 将允许复用空密钥的提供方扩展为 `("openai_compat", "self_hosted_lipsync")`；`AIConfigUpdate` 保持空字符串不覆盖旧密钥，并新增可选布尔 `clear_api_key: bool = False`（仅允许 `openai_compat` / `self_hosted_lipsync` 显式清空密钥为 `""`）；`SelfHostedLipSyncProvider` 将 `""` 及大小写无关的 `"none"` 均识别为无认证并省略 `Authorization` 头。
2. **配置测试（[ai_config_service.py](backend/app/services/ai_config_service.py#L284-L365)）**：
   - `MODEL_TYPE_LABELS["lip_sync"] = "对口型"`；
   - `test_config` 对 `cfg.model_type == "lip_sync"` 执行无计费校验（解密、SSRF 校验、`build_lip_sync_provider` 构造校验，不发起真实视频计费任务，也不走文本聊天流）。
3. **项目模型授权与协作 AI 围栏**：
   - [project_ai_config.py](backend/app/services/project_ai_config.py)（lines 227, 577, 694, 860）与 [collaboration_ai_guard.py](backend/app/services/collaboration_ai_guard.py)（lines 261, 1043）全部纳入 `"lip_sync"`，并在 `prepare_provider` 中将 `model_type in ("video", "lip_sync")` 一律拦截直连 LLM 通道（强制走 `external_jobs`）。
4. **任务受理 `prepare_task_admission` 修复（[admission.py](backend/app/services/task_engine/admission.py#L134-L139)）**：
   - 对 `model_type == "lip_sync"` 与 `model_type == "video"` 分发至对应的解密 + `ensure_endpoint_allowed` + `build_lip_sync_provider` / `build_video_provider` 构造校验，彻底消除非 LLM 厂商调用 `ctx.factory` 失败的隐患。
5. **用量与计价**：
   - [ai_usage_storage.py](backend/app/services/ai_usage_storage.py)（lines 238, 259, 326, 333）与 [ai_usage_query.py](backend/app/services/ai_usage_query.py)（line 149）将 `model_type == "video"` 扩展为 `model_type in ("video", "lip_sync")`，完整复用按秒计价（`video_price_nano` / `per_video_second` / `video_seconds`）、分时定价 `off_peak`、预算预检与单事务结算。

---

## 3. `LipSyncProvider` 驱动层与 `AiExternalJob` 扩展

### 3.1 驱动层契约（`backend/app/ai/providers/lip_sync/`）

- `base.py`：
  - `LipSyncFaceBox(x: float, y: float, w: float, h: float)`（严格有限浮点归一化矩形，`x + w <= 1.0001`、`y + h <= 1.0001`）
  - `LipSyncSyncMode = Literal["cut_off", "loop", "bounce", "silence"]`
  - `LipSyncOptions(face_box=None, start_ms=None, end_ms=None, sync_mode="cut_off")`
  - `LipSyncRequest(model, duration_seconds, video_url, audio_url, video_path, audio_path, video_mime, audio_mime, video_duration_ms, audio_duration_ms, options: LipSyncOptions)`（**修复 P1-06**：显式携带服务端冻结的整数 `duration_seconds`！）
  - `LipSyncCapabilities(input_transport: Literal["signed_url", "multipart_upload", "auto"], supports_face_box: bool, supports_time_range: bool, supports_sync_mode: bool, supported_sync_modes: tuple[str, ...], can_cancel: bool, max_video_seconds: int, max_video_bytes: int, max_audio_bytes: int)`
  - `LipSyncPoll(state: Literal["running", "succeeded", "failed"], progress, result_url, error_message, duration_seconds, external_id, mime_type="video/mp4")`
  - `LipSyncTransientError(AIProviderError)` & `LipSyncProvider(ABC)`。
- **4 家适配器协议映射（修复 P1-09）**：
  - **`KlingLipSyncProvider`**（`kling`，默认 `https://api.klingai.com`）：`input_transport="signed_url"`；支持 `Bearer <token>` 及 `<ak>:<sk>` 自动签发短期 HS256 JWT；支持 `face_box`（映射面部定位参数）与时间窗参数；不支持的参数按能力矩阵显式拒绝。
  - **`SyncLipSyncProvider`**（`sync`，默认 `https://api.sync.so`）：`input_transport="signed_url"`、`x-api-key` 鉴权、对接 `POST /v2/generate`；**遵循 Sync 官方分段 Schema**：为音频输入设置 `id` / `refId`，时间窗置于请求根级 `"segments": [{"startTime": start_ms / 1000, "endTime": end_ms / 1000, "audioInput": {"refId": "audio-0"}}]`，同步模式置于 `options.sync_mode`（区间外原画面/音轨保留行为由 Sync `sync_mode` 控制）；由于 Sync v2 不支持手工人脸框，传 `face_box` 时由 `validate()` 显式拒绝（严禁静默丢弃）。
  - **`OpenAICompatLipSyncProvider`**（`openai_compat`，必填 `base_url`，默认补齐 `/v1/videos/lip-sync`）：`input_transport="auto"`（有 `signing.external_url` 时发 JSON，否则自动回退流式 `multipart/form-data`），支持 `face_box`、`start_ms`/`end_ms`、`sync_mode` 与异步轮询/同源 `/content` 或安全外链下载。
  - **`SelfHostedLipSyncProvider`**（`self_hosted_lipsync`，必填 `base_url`，默认补齐 `/v1/lip-sync`）：`input_transport="multipart_upload"`，直接流式上传本地视频/音频与 JSON `options`，支持无认证空密钥/`"none"`，对接 MuseTalk / LatentSync HTTP 封装网关。
- **服务端统一预计输出秒数计算（修复 P1-06）**：
  - 独立纯函数 `estimate_lip_sync_duration_seconds(video_duration_ms, audio_duration_ms, *, start_ms=None, end_ms=None, sync_mode="cut_off") -> int`：
    - 区间内有效视频时长：`span_ms = (end_ms - (start_ms or 0)) if end_ms is not None else max(1, video_duration_ms - (start_ms or 0))`；
    - `cut_off` / `silence`：输出总长以源视频为准 `total_ms = video_duration_ms`；
    - `loop` / `bounce`：输出总长可能延展至对齐音频，取 `total_ms = max(video_duration_ms, (start_ms or 0) + audio_duration_ms)`（全片模式取 `max(video_duration_ms, audio_duration_ms)`）；
    - 返回 `max(1, min(MAX_VIDEO_SECONDS, (total_ms + 999) // 1000))`，严禁信任客户端估算值。受理冻结一次，发送前复核与结算均以真实探测/厂商返回秒数为准。

### 3.2 `LipSyncInputs`、大文件上传短租约与暂存清理（修复 P1-07 & P1-08）

- 新增 `backend/app/ai/lip_sync_job_inputs.py`：
  - `LipSyncInputs(video_object_id, audio_object_id, duration_seconds, face_box=None, start_ms=None, end_ms=None, sync_mode="cut_off")`（仅存素材 UUID 与冻结秒数，绝不落库密钥或签名 URL）。
  - **持久化总截止时间覆盖全阶段（P1-08）**：进入 `_drive_one` 准备阶段即初始化并持久化 `job.deadline_at = now + timedelta(seconds=ctx.settings.video_job_timeout_seconds)`（若为空），使 S3→临时目录拷贝、multipart 上传、厂商轮询与下载均受同一绝对截止时间约束。
  - **受控暂存目录与硬杀回收（P1-08）**：`multipart_upload` 拷贝到专用目录 `<media_temp_root>/lip_sync_staging/<job_id>-<execution_key>/`（写入 `meta.json` 含 `job_id`/`created_at`），流式拷贝过程逐块校验 `<= 200MB`（视频）/ `<= 50MB`（音频）并始终 `async with aclosing(...)`；正常退出在 `finally` 清理，同时接入媒体清理/启动扫描函数 `sweep_orphan_lip_sync_staging(db, settings)` 回收硬杀残留目录（仅清理对应 `AiExternalJob` 已终态、不存在或超期的目录）。
  - **大文件 multipart 上传短租约防阻塞撤权/取消（P1-07）**：
    - `signed_url` 模式（小 JSON 请求体）：沿用标准 `DispatchHooks` 租约（`_before_request` → `_after_headers`）。
    - `multipart_upload` 模式（可能高达 ~250MB）：**绝不在慢上传体期间长持 DB 写锁**！改为：
      1. 上传前在独立短事务内完成 `_job(state="submitting")` + `_config` + `references` + `check_frozen_video_budget` 核验并**关闭事务释放 DB 锁**；
      2. 启动并行取消/撤权守卫协程（每 `1.0s` 轻量只读检查 `Task.cancel_requested_at` / `admin_cancel_operation_id` / `require_write_execution` / `_config`），同时对上传 HTTP 请求施加受控超时（`min(remaining, upload_timeout)`）；一旦检测到取消、撤权、停用或配置变更，立即取消上传任务并关闭 `httpx.AsyncClient` 连接；
      3. 收到 `external_id` 后走原收据持久化原子 SQL（`WHERE state='submitting' AND external_id IS NULL`），若并发已被取消则立即触发 `_cancel_external`。

### 3.3 `external_jobs.py` 扩展与重试状态矩阵（修复 P1-03）

- `create_job(..., kind: Literal["video", "lip_sync"] = "video")`：按 `kind` 校验 `config.model_type == kind`、`project_binding.model_type == kind`，分发 `VideoInputs` / `LipSyncInputs`，预算预检使用冻结 `duration_seconds`。
- `external_jobs.py` 内 `_identity`、`_config`、`_provider`、`_dispatch`、`_submit`、`_drive_one`、`_publish`、`_cancel_external` 全部按 `job.kind` 分发；下载与产物 `MediaObject` 统一沿用 `origin="generation"`（与现有 `discard_result_media` 及恢复校验契约一致）。
- **显式重试状态矩阵（P1-03）**：
  - `created`：允许重试（重验源素材与配置后首次提交）；
  - `submitted`：允许重试（跳过提交，凭原 `external_id` 续等）；
  - `succeeded`：允许重试（核验 `result_object_id` 完整后直接收尾发布，绝不重提）；
  - `submitting`：受理前拒绝 `409 lip_sync_submit_unconfirmed`（厂商收据未确认，防双扣费）；
  - `failed` / `cancelled` / `expired`：受理前拒绝 `409 lip_sync_job_terminal`（用户应发起新对口型请求创建新台账与新计费尝试）。
  - 进程中断 / 临时网络错误不会无条件取消 `submitted` 远端任务或删除已产出的 `result_object_id`。

---

## 4. 画布连线、模式消歧、任务处理器与防删保护

### 4.1 连线规则与模式消歧（修复 P1-05）

- 更新 [connectionCases.json](frontend/src/plugins/drama/canvas/connectionCases.json)、[canvas.py](backend/app/plugins/drama/services/canvas.py#L75-L185)、[model.ts](frontend/src/plugins/drama/canvas/model.ts#L37-L204)：
  - 普通 `video` 节点 `output_kind` 返回 `"video"`（`ref_type="shot"` 仍返回 `"text"`）；
  - 允许普通 `video -> video`（仅目标为 `type == "video" and ref_type is None`），角色限定 `role = "default"`（零表迁移，前端显示「源视频」），同一目标 `video` 节点至多 **1 条**上游视频连线；
  - 同一目标 `video` 节点至多 **1 条** `audio` 角色连线（在 `validate_edge_role` 显式校验）；
  - 普通视频仍禁止连向 `text`/`script`/`image`/`audio`/`note`/`stage3d`/引用节点，禁止自连、重边与成环。
- **模式消歧与防竞态守卫（P1-05）**：
  - 前端拖连 `video -> video` 时，在同一 `ops` 批次中自动将目标节点 `settings.video_mode` 设为 `"lip_sync"`；
  - 后端在 `canvas_run.start_run`、`CanvasHandler.validate_and_claim`（写锁内）与 `CanvasHandler.validate_retry`（写锁内）三处共用守卫：若目标 `video` 节点 `settings.video_mode == "lip_sync"` **或**存在任一上游普通 `video` 入边，一律拒绝普通视频生成并提示使用对口型入口；
  - 反向在 `CanvasLipSyncHandler.validate_and_claim`（写锁内）核验：下游模式要求目标节点为普通 `video` 节点且上游有唯一 `video` 入边（并自动确保 `video_mode="lip_sync"`），就地模式要求节点无上游 `video` 入边且有自身源视频版本；`/inputs` 预览与 UI 明确提示 `lip_sync` 模式下忽略文本/首尾帧/参考图连线。

### 4.2 节点 `settings`、显式音频边与三方合并（修复 P1-10, P1-12, P1-15）

- `CanvasNodeSettings`（`node_type == "video"`）新增：
  - `video_mode: Literal["generate", "lip_sync"] | None = None`
  - `lip_sync: CanvasLipSyncSettings | None = None`（纯参数 `{face_box?, start_ms?, end_ms?, sync_mode?}`，严禁包含任何节点 UUID 或结果 ID）。
- **取消 `save_to_node` 选项（修复 P1-12）**：发起对口型时始终将本次纯参数回写至目标节点 `settings.lip_sync`，保证节点设置与最近执行参数单一真相，避免完成即过期。
- **就地对口型强制落盘实边（修复 P1-10）**：
  - 在就地对口型请求选择画布内某 `audio` 节点时，若 `audio -> target_video` 尚无实边，受理写锁内做环路检查（若音频节点在目标视频下游则 `400` 拒绝）并自动创建（或替换原唯一）`DramaCanvasEdge(source_id=audio_node_id, target_id=target_node_id, role="audio")`；
  - 由此，后端 `canvas_fingerprint.py` 与前端 `layout.ts` / `CanvasPage.tsx` 的拓扑波次自动按 `text → audio → video(lip_sync)` 串行调度，彻底杜绝隐式音频依赖导致的漏判脏与并发竞态！
- **修订递增与前端三方合并（修复 P1-15）**：
  - 只要受理事务内发生结构或设置变化（派生新节点、新增/替换 `audio` 边、写入或变更 `settings.video_mode` / `settings.lip_sync`），即在写锁内递增 `canvas.revision` 并在响应 `CanvasVideoLipSyncOut {canvas, task, node, result}` 返回最新完整画布；前端捕获请求基线后统一走 `controller.reconcileServerCanvas(res.canvas)` + `useCanvasTasks.trackSubmittedTask`。

### 4.3 `CanvasLipSyncHandler` 完整引擎契约（修复 P1-01, P1-02, P1-13, P1-14）

- 处理器：`backend/app/plugins/drama/canvas_lip_sync_handler.py`（注册至 `manifest.py`）
- 必需声明（修复 P1-01）：
  - `kind = "drama.canvas_lip_sync"`
  - `admission_preflight_aware = True`
  - `admission_model_type = "lip_sync"`
  - `resume_after_interrupt = True`
  - `atomic_finalization = True`
  - `collaboration_execution_ready = True`
  - `execution_identity_aware = True`
  - `resource_key = f"drama.canvas_node:{target_node_id}"`
- `validate_and_claim` 与 `validate_retry` 均严格接收中央传入的 `admission` 与 `accepted_model`，绝不重选默认模型。
- **取消与中断钩子（修复 P1-02）**：实现幂等 `on_abort(self, ctx, task, *, execution=None, terminal_status=None)`（参照 `canvas_handler.py:1473`），仅在明确取消/排空时调用 `external_jobs.cancel_jobs(...)`，自动中断续等场景保留 `submitted` 外部台账。
- `stream_guard` / `verify_event` / `verify_finalization` / `finalize_failure` / `scope_out` 完整实现，保证协作者 SSE 撤权即停与原子终态。
- **防套娃失败关闭（修复 P1-13）**：
  - 就地对口型在 `DramaCanvasResult.params` 中冻结 `source_video_result_id` 与 `source_video_object_id`；
  - 一键重跑（当节点当前结果本身是 `fingerprint_kind == "lip_sync"` 的就地结果时）读取 `source_video_result_id` 并验证该历史记录仍在当前节点、状态 `ready` 且 `media_object_id` 一致；若原源视频版本已被用户删除，**直接返回 `409`（`code="lip_sync_source_missing"`）要求用户打开弹窗重新指定源视频**，严禁静默把旧对口型结果作为源视频二次劣化。
- **全链路防删保护（修复 P1-14）**：
  - `_active_node_task`（[canvas.py](backend/app/plugins/drama/services/canvas.py#L210-L245)）默认 `kinds` 扩展为 `("drama.canvas", "drama.canvas_video_erase", "drama.canvas_lip_sync")`，匹配 `target_node_id`、`source_video_node_id`、`source_audio_node_id`；删除单个 `DramaCanvasResult` 时同步拦截活动对口型任务的源视频/源音频结果版本（返回 409）。
  - 当源视频来自 `ref_type == "shot"` 节点时，`Task.input` 额外冻结 `source_shot_id`、`source_shot_video_id`、`source_video_object_id`；新增共享守卫 `require_no_active_lip_sync_for_shot_media(...)`，接入 [videos.py](backend/app/plugins/drama/services/videos.py#L126)（删分镜视频）、[shots.py](backend/app/plugins/drama/services/shots.py#L191)（删镜头/整集替换）、[episodes.py](backend/app/plugins/drama/services/episodes.py#L197)（删集）与 [media_lifecycle.py](backend/app/plugins/drama/services/media_lifecycle.py#L14)（覆盖 queued/running/paused 及可续等台账），全部返回 409！

### 4.4 改边感知指纹与自动时间线末端收集（修复 P1-11 & P2-04）

- **指纹算法（[canvas_fingerprint.py](backend/app/plugins/drama/services/canvas_fingerprint.py)）**：
  - 普通生成指纹白名单 `_STALE_RELEVANT_SETTINGS` **不纳入** `video_mode`/`lip_sync`，保证回切原无声 `generated` 版本时绝不误标过期；
  - `cur.source == "edited"` 下 `elif fp_kind == "lip_sync":` 改为基于**当前实际入边**重算验证（修复 P1-11）：
    - **DAG 下游模式**（`params.get("lip_sync_mode") == "downstream"`）：从 `incoming_edges` 中找出当前唯一的 `video` 入边源节点与 `audio` 入边源节点；若任一缺失、源节点 ID 改变、或当前 `media_object_id` 与冻结值不一致 → `is_stale=True`；
    - **就地模式**（`params.get("lip_sync_mode") == "in_place"`）：从 `incoming_edges` 中找出当前 `audio` 入边源节点；若缺失、源节点 ID 改变、或 `media_object_id != source_audio_object_id` → `is_stale=True`；
    - 校验当前 `(node.settings or {}).get("lip_sync")` 与冻结 `params.get("lip_sync")` 规范化 JSON 是否一致；
    - 叠加 `any_upstream_stale` 级联传递。
- **自动时间线末端收集（修复 P2-04）**：
  - 在 [canvas_timeline.py](backend/app/plugins/drama/services/canvas_timeline.py#L119) `collect_ready_video_clips` 及前端对应一键入轨逻辑中：若某就绪视频节点存在指向**同画布另一个就绪视频节点**的 `video -> video` 出边，则将其视为已被下游对口型消费的中间源，自动组装时排除（仅收集处理链末端视频）；同时保留用户手工点击「加入时间线」选用原无声视频的能力。

---

## 5. 跨系统一致性与前端精确边界

1. **单书备份（v26 / `0095`）**：
   - [exporter.py](backend/app/services/project_transfer/exporter.py)：`VERSION = 26`，`APP_SCHEMA = "0095"`；
   - [importer.py](backend/app/services/project_transfer/importer.py)：新增 `_migrate_v25_to_v26` 拦截 `< 26` 旧版伪造文件夹带 `video -> video` 连线或 `video_mode`/`lip_sync` 字段；兼容合法 v1–v25 逐级升级。
2. **工作流与智能体（修复 P1-16 & P1-17）**：
   - [layout.ts](frontend/src/plugins/drama/canvas/layout.ts#L713-L720)：视频分支提取白名单显式保留 `video_mode`、`generate_audio` 与深拷贝后的 `lip_sync`（含 `face_box`），继续剥离 `ai_config_id`；
   - [agent_tools.py](backend/app/plugins/drama/agent_tools.py#L796)：`AgentNodeSettings` 同步开放 `video_mode` 与受限 `lip_sync` 参数对象（`face_box`、`start_ms`、`end_ms`、`sync_mode`），更新源视频连线工具描述并通过 `test_drama_canvas_m6_agent.py` Gemini SDK Schema 校验。
3. **前端按操作选模与共享用量视图（修复 P1-04 & P2-02）**：
   - **按操作选模（P1-04）**：统一引入 `resolveOperationModelConfig(operation: 'text'|'image'|'video'|'audio'|'lip_sync', ...)`：视频普通生成走 `'video'`（读取 `node.settings.ai_config_id` → 画布 `video` 偏好 → 默认），对口型操作（含 `video_mode="lip_sync"` 运行、就地弹窗与过期一键重跑）一律走 `'lip_sync'`（显式所选 → 画布 `lip_sync` 偏好 → 默认/作者代付），绝不把 `node.settings.ai_config_id` 里的普通视频模型误提交给对口型，前端校验错误类型直接拒绝。
   - **共享用量视图（P2-02）**：更新 [UsageLedgerViews.tsx](frontend/src/components/aiUsage/UsageLedgerViews.tsx#L44)（`RowUsage` lines 44, 87），使 `lip_sync` 在桌面表格、移动端列表与详情抽屉均正确展示「对口型 X 秒 / 时长未知」。
   - **插件任务隔离与流追踪**：[plugins/drama/index.tsx](frontend/src/plugins/drama/index.tsx) 注册 `'drama.canvas_lip_sync': { label: '画布视频对口型', collaboratorStream: true }`；[mediaState.ts](frontend/src/plugins/drama/mediaState.ts#L40) 升级为 `!task.kind.startsWith('drama.canvas')`；[taskState.ts](frontend/src/plugins/drama/canvas/taskState.ts) 跟踪目标与源视频/源音频节点；弹窗双层快捷键屏蔽、`cloneLipSyncSettings` 6 处深拷贝边界与 `palette.ts` 零硬编码色守卫全覆盖。

---

## 6. 验证边界与风险控制

- **Mock vs 真机边界**：Kling、Sync、OpenAI 兼容网关与自托管 MuseTalk/LatentSync 的完整 HTTP 请求/响应映射、错误脱敏与 SSRF 防护通过 `httpx.MockTransport` 全量覆盖；真实外部云端厂商及自托管 GPU 推理服务的端到端视觉口型效果需在配置对应真实密钥/端点后现场验收并如实记录边界。
- **高风险改动隔离**：按 5 阶段增量落地，每阶段先过核心回归再推进，严禁跳过迁移与安全围栏门禁。
