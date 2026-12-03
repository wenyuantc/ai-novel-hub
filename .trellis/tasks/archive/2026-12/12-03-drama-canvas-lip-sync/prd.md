# 独立对口型（Lip-sync）节点与后配音口型同步

## Goal

为短剧无限创作画布新增独立对口型（Lip-sync）能力，解决「已生成的无声视频、更换台词的旧视频、或不支持原生音画同出的视频模型」无法事后独立对口型的问题，打通后配音口型同步、版本历史回切、多厂商与自托管适配、预算与协作计费围栏、上游配音重配自动过期追踪以及自动时间线无重入轨的完整闭环。

## Background & Confirmed Constraints

- **画布结构与结果分离**：`DramaCanvasNode.type` 支持 `('text','image','video','audio','script','note','stage3d')`，`DramaCanvasEdge.role` 支持 `('default','first_frame','last_frame','reference','audio')`，`DramaCanvasResult.source` 支持 `('generated','uploaded','extracted','edited','rendered')`（[canvas_models.py](backend/app/plugins/drama/canvas_models.py#L25-L32)）。画布顶栏通过 `drama_canvas_model_preferences` 按账号+画布保存默认模型偏好（迁移 `0093`）。
- **连线共享契约**：前后端共享 [connectionCases.json](frontend/src/plugins/drama/canvas/connectionCases.json) 校验连线，当前禁止普通 `video` 节点连向任意下游节点（[canvas.py](backend/app/plugins/drama/services/canvas.py#L144)、[model.ts](frontend/src/plugins/drama/canvas/model.ts#L37)）。
- **外部异步台账与计费基座**：外部异步任务依赖 `AiExternalJob`（当前 CHECK 约束硬编码 `kind = 'video'`，[ai_external_jobs.py](backend/app/models/ai_external_jobs.py#L15)）、`AiModelPrice`（`rate_shape` 仅允许 `video` 使用 `video_price_nano`，[ai_usage.py](backend/app/models/ai_usage.py#L56)）与 `AiUsageCall`（`model_type`、`video_seconds`、`price_video_nano` 约束均仅含 `'video'`，[ai_usage.py](backend/app/models/ai_usage.py#L124-L156)）。
- **任务引擎、协作围栏与重试契约**：中央任务受理要求处理器声明 `admission_preflight_aware = True` 与 `admission_model_type`（[task_service.py](backend/app/services/task_service.py#L558)、[api/v1/tasks.py](backend/app/api/v1/tasks.py#L120)），取消/排空钩子为 `on_abort`（[canvas_handler.py](backend/app/plugins/drama/canvas_handler.py#L1473)）；模型授权与出站围栏集中于 `project_ai_config.py`、`collaboration_ai_guard.py`、`ai_config_service.py` 与 `admission.py`。
- **后处理与过期追踪**：视频擦除参考实现（[canvas_video_erase_handler.py](backend/app/plugins/drama/canvas_video_erase_handler.py)）通过 `source="edited"` 保留历史；[canvas_fingerprint.py](backend/app/plugins/drama/services/canvas_fingerprint.py#L13) 使用显式白名单隔离普通生成指纹与后处理结果指纹（`cur.source == "edited"`）。

## Requirements

1. **`AIConfig` 新增 `lip_sync` 模型类型、按秒计价与画布偏好**：
   - 新增 Alembic 迁移 `0095`，扩展 `ai_external_jobs.kind`（支持 `'lip_sync'`）、`ai_model_prices.rate_shape`、`ai_usage_calls.{model_type, video_seconds, price_video_nano}`（支持 `'lip_sync'` 按生成视频秒数计价并兼容分时定价与未定价调用）以及 `drama_canvas_model_preferences.lip_sync_config_id`。
   - 同步打通 `AIConfig` 配置页（含自托管无认证空密钥/占位符统一语义）、单价弹窗（`per_video_second`）、用量共享视图（[UsageLedgerViews.tsx](frontend/src/components/aiUsage/UsageLedgerViews.tsx) 桌面/移动/抽屉）、画布顶部模型偏好栏、协作 `allow_owner_ai` 计费围栏与任务受理 `prepare_task_admission`。
2. **后端 `LipSyncProvider`、`LipSyncOptions` 与 `AiExternalJob` 驱动层**：
   - 抽象 `LipSyncProvider`、`LipSyncOptions`、`LipSyncRequest`、`LipSyncPoll` 与 `build_lip_sync_provider`，适配 4 类服务：可灵对口型（`kling`）、Sync（`sync`，遵循官方根级 `segments` + `audioInput.refId` 分段协议）、OpenAI/自定义兼容网关（`openai_compat`）以及自托管 MuseTalk/LatentSync HTTP 服务（`self_hosted_lipsync`）。
   - 支持双媒体传输模式：云端厂商使用限时公网签名 URL（`signing.external_url`）；自托管与兼容网关在无 `PUBLIC_BASE_URL`/S3 时支持受控流式 `multipart/form-data` 上传本地视频（≤200MB）与音频（≤50MB）。大文件上传采用短事务前置校验 + 上传期取消/撤权并发监测中断，避免长 DB 锁阻塞取消与撤权；临时暂存目录受持久化总截止时间与孤儿启动/定期回收约束。
   - 复用 `AiExternalJob(kind="lip_sync")` 外部异步任务台账、中断续等（`resume_after_interrupt = True`）、服务端统一冻结预计输出秒数的预算预检与单事务用量结算、SSRF 防护、重定向拦截与 CDN 下载凭据隔离；严格按台账状态矩阵受理显式重试（`created`/`submitted`/`succeeded` 续跑，`submitting` 与不可恢复终态拒绝）。
3. **画布 `video` 节点「对口型」模式、连线消歧、历史版本与防删保护**：
   - 放开普通 `video -> video` 连线（使用 `role="default"`，单目标视频节点至多 1 条源视频连线；普通视频仍禁止连向非视频节点或引用节点），连入源视频时自动切换/要求目标节点处于 `video_mode="lip_sync"`，并在入口、受理写锁与重试中禁止带源视频边的节点误跑普通视频生成。
   - 扩展 `video` 节点 `settings` 支持 `video_mode: "generate" | "lip_sync"` 与无节点 UUID 的纯参数对象 `lip_sync: {face_box?, start_ms?, end_ms?, sync_mode?}`；所有对口型发起均将纯参数回写目标节点（统一参数真相，避免临时参数导致立即过期），结构/设置实质变化在受理事务内递增 `canvas.revision` 并返回最新画布供前端 `reconcileServerCanvas` 三方合并。
   - 支持两条使用路径，并保证**统一显式音频边依赖**（消除隐式依赖导致的判脏遗漏与整组运行竞态）：
     - **节点内就地对口型**：在已有就绪视频的普通 `video` 节点点击「对口型」，弹窗支持抽帧预览、归一化单框拖拽人脸区（`face_box`）、毫秒起止区间（`start_ms`/`end_ms`）、选用上游已连入或画布内其他非下游就绪 `audio` 节点（若尚未连线，受理事务内自动建立/更新 `audio -> video (audio)` 实边；若会成环则拒绝），生成 `source="edited"` 新版本写入节点历史并保留原无声版本回切；若源节点为 `shot` 引用节点或选择「派生新节点」，自动派生 `video_mode="lip_sync"` 下游节点并建立源视频与音频连线。
     - **下游对口型节点（DAG 模式）**：将普通 `video` 节点切为 `video_mode="lip_sync"`，接收上游 `video`（源视频）+ 上游 `audio`（目标台词音频）连线，点击运行或整组/过期重跑按操作解析 `lip_sync` 模型自动执行。
   - **防二次劣化与全链路防删保护**：就地对口型结果冻结原始源视频版本 ID（`source_video_result_id`），一键重跑始终基于原源视频 + 最新音频；若原源视频版本已被删除则失败关闭（`409 lip_sync_source_missing`），禁止静默拿已对口型产物二次套娃。任务活动期间同时保护目标节点、源视频节点/结果、源音频节点/结果，以及 `shot` 引用节点背后的剧集真实 `DramaShotVideo`（在删视频、删镜头、删集、整集替换入口均返回 409）。
4. **上游音视频指纹、改边判脏与自动时间线**：
   - [canvas_fingerprint.py](backend/app/plugins/drama/services/canvas_fingerprint.py) 对 `fingerprint_kind="lip_sync"` 的当前结果按**当前实际入边**（DAG 模式解析唯一视频+音频入边，就地模式解析当前音频入边）与当前 `settings.lip_sync` 重算比对：上游配音重配、源视频更新、改接/断开连线或修改对口型参数后均自动标记 `is_stale=True`；回切原无声 `generated` 版本时不受 `lip_sync` 设置干扰、不误标过期。
   - 自动时间线组装（前后端一致）优先收集处理链末端视频（排除已被就绪下游对口型视频消费的中间源视频，避免同一镜头重复入轨），同时保留用户手工选用原视频的能力。
5. **跨系统与备份兼容**：
   - 同步更新单书备份至 `VERSION = 26` / `APP_SCHEMA = "0095"`（兼容合法 v1–v25 导入，`_migrate_v25_to_v26` 拒绝旧版本夹带 `video -> video` 连线或 `video_mode`/`lip_sync` 设置），更新 `sqlite_restore.py` 对 `0095` 的完整约束/外键/索引校验，补齐工作流模板提取白名单（`layout.ts`）与智能体 `AgentNodeSettings`（含 `video_mode` + 受限 `lip_sync` 参数）及前端剧集任务隔离（`mediaState.ts`）。

## Out of Scope

- 新增独立数据库节点类型 `lip_sync`（已确认复用 `video` 节点类型）。
- 在应用主进程内置运行 MuseTalk/LatentSync Python 推理权重（仅通过标准 HTTP 适配器对接外部自托管服务）。
- 多说话人自动语音分离与逐帧人脸自动追踪训练。

## Acceptance Criteria

- [ ] **AC-1（核心闭环与历史回切）**：将已生成的角色正面特写视频与新合成的中文台词音频接入对口型任务（覆盖节点内就地模式与 `video -> video` 下游模式），异步完成后新版本视频带海报与时长写入节点历史，原无声版本保留可随时回切且回切后不误标过期；自动时间线不重复收录被对口型消费的中间源视频。
- [ ] **AC-2（参数选区与官方协议校验）**：在画布「对口型」弹窗中可抽帧框选归一化人脸/角色区域（`face_box`）并设置毫秒时间起止区间（`start_ms`/`end_ms`），参数严格校验并无静默丢弃地映射至 4 类适配器（含 Sync 官方根级 `segments` + `audioInput.refId` HTTP 载荷断言）。
- [ ] **AC-3（改边/重配过期追踪与防套娃一键重跑）**：修改上游台词重新配音、替换源视频、或改接/断开音视频连线后，对口型视频节点自动标记 `is_stale=True`；一键重跑基于原源视频与最新音频生成新版本，原源视频版本被删时返回 `409 lip_sync_source_missing` 拒绝二次劣化。
- [ ] **AC-4（台账、续等、大文件取消与协作安全围栏）**：对口型任务持久化于 `AiExternalJob(kind="lip_sync")`，声明 `admission_preflight_aware` / `admission_model_type` / `on_abort` / `stream_guard`，支持中断续等、状态矩阵重试、按冻结预估秒数预算预检与单事务结算、流式上传期间取消与撤权及时生效、临时文件超时清理，以及源/目标节点、历史结果与 `shot` 真实源视频防删（409）。
- [ ] **AC-5（模型配置、迁移、工作流、智能体与备份）**：模型配置页、单价弹窗、用量共享视图（桌面/移动/抽屉）及画布顶栏支持 `lip_sync`；迁移 `0095` 通过升级、全表锁定降级保护与快照正反恢复验证（且保留 `0093` 冻结测试）；工作流模板、智能体 `AgentNodeSettings` 与单书备份 v26 往返及 v1–v25 兼容全部通过。
