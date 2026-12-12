# 子任务 3：视频后期增强（AI 超分、插帧提帧率与 `video_tool` 接入）

> 父任务：[12-12-drama-canvas-v2v-motion-kling](../12-12-drama-canvas-v2v-motion-kling/prd.md) · 显式前置依赖：迁移顺序承接 [子任务 1（`0098`）](../12-12-drama-v2v-kling-native/prd.md)（本子任务引入迁移 `0099`）；与子任务 2 业务解耦

## 1. 目标与用户价值

为短剧无限画布中的已有视频节点补齐成片级后期画质增强能力，同时与既有第 40 项（`lip_sync`）及第 42 项（`image_tool`）保持一致的配置、计量与安全架构：
- **视频 AI 超分（720p → 1080p / 4K）**：通过独立 `AIConfig.model_type = "video_tool"` 专有视频后处理引擎接入云端网关或自托管超分服务（如 Real-ESRGAN Video / Topaz 薄代理），严禁使用普通 FFmpeg 缩放冒充 AI 超分；
- **插帧提帧率（24/30fps → 60fps）**：同时提供 **本地 FFmpeg `minterpolate` 免费轻量引擎**（仅需 `content.edit`，零 AI 费用）与 **专有云端 `video_tool` 插帧引擎**（如 RIFE / 专有云端插帧代理）；
- 增强结果作为独立历史版本（`source="edited"`）或派生新节点落地，保留原视频随时回切，云端长耗时 4K/60fps 任务走 `ai_external_jobs` 台账支持进程重启续等、运行中取消与按秒计费。

## 2. 需求清单

### R1. 独立 `AIConfig.model_type = "video_tool"` 与数据库迁移 `0099`
- 新增模型类型 `video_tool`（「视频后处理」），支持供应商：`openai_compat`（`video_tool` 时 Base URL 必填）与 `self_hosted_video`（仅 `video_tool`，Base URL 必填，允许空 Key 与 `clear_api_key=True`）。
- Alembic 迁移 `0099_ai_config_video_tool.py`（承接 `0098`）：
  - `ai_external_jobs.ck_ai_external_jobs_kind` 扩展为 `kind IN ('video', 'lip_sync', 'video_tool')`；
  - `ai_model_prices.ck_ai_model_prices_rate_shape` 在既有视频子句扩展为 `model_type IN ('video', 'lip_sync', 'video_tool')`（严守 `sqlite_restore` 第一个 `model_type IN (...)` 兼容约束，不破坏 `0095`/`0097` 检验）；
  - `ai_usage_calls` 的 `model_type`、`video_seconds`、`price_video_nano` CHECK 约束新增 `'video_tool'`；
  - `drama_canvas_model_preferences` 新增 `video_upscale_config_id`、`video_interpolate_config_id`（外键 `ai_configs.id ON DELETE SET NULL` + 单列索引）；
  - 降级回 `0098` 前加锁扫描 `ai_configs` / `ai_external_jobs` / `ai_model_prices` / `ai_usage_calls` / `drama_canvas_model_preferences` / 活跃 `drama.canvas_video_enhance` 任务，非空一律拒绝有损降级。
- `sqlite_restore.py` 补齐 `revision >= 99` 双向校验；`APP_SCHEMA` 升至 `"0099"`（单书备份保持 `v28`，私人模型偏好整表不导出）。
- 计价与用量：复用 `video_price_nano`（接口 `per_video_second`）按输出秒数结算，发起前执行 `check_video_budget` 双预算预检，用量汇总接口新增 `video_tool_seconds`（与普通视频生成 `video_seconds` 区分汇总）。
- 零成本连通测试（`POST /api/v1/ai-configs/{id}/test`）：仅探测 `GET {base}/v1/videos/capabilities`（404/405/501 按默认能力处理），不上传视频、不触发计费。

### R2. 通用视频后处理协议 v1 与外部异步台账
- 新增 `backend/app/ai/providers/video_tool/`（`base.py`、`capabilities.py`、`generic.py`、`self_hosted.py`、`__init__.py`）与 `backend/app/ai/video_tool_job_inputs.py`：
  - 支持签名公网外链或受控本地暂存目录（`<media_dir>/.tmp/video_tool_staging/`）multipart 流式直传（自托管无需 `PUBLIC_BASE_URL`），`media/cleanup.py` `sweep()` 定期回收残留暂存目录；
  - 通用协议 v1 端点：
    - `GET {base}/v1/videos/capabilities`（声明支持的 `upscale` 目标分辨率与 `interpolate` 目标帧率、传输方式）；
    - `POST {base}/v1/videos/upscale`（源视频 + `target_resolution: "1080p"|"4k"` + 可选 `fidelity ∈ [0, 1]` + 可选 `model`）；
    - `POST {base}/v1/videos/interpolate`（源视频 + `target_fps: 60` + 可选 `model`）；
    - `GET {base}/v1/videos/tasks/{id}`（轮询状态）、`GET {base}/v1/videos/tasks/{id}/content`（内容下载）、可选 `DELETE {base}/v1/videos/tasks/{id}`（远端取消）；
  - 严格安全与结果复核：`follow_redirects=False`、`trust_env=False`、`guard_target` SSRF 校验、非同源下载剥离 `Authorization` 头、流式大小限额（输出视频 ≤1GiB / 画布存储校验）、魔数嗅探（MP4/WebM）；FFprobe 校验真实输出尺寸与帧率（超分输出未高于源尺寸或未达目标档位、插帧输出未提升至目标帧率时直接判失败，绝不静默降级）。
- 接入 `external_jobs.py`（`ExternalJobKind = Literal["video", "lip_sync", "video_tool"]`）、`collaboration_ai_guard`、`task_engine/admission.py`。

### R3. 本地 FFmpeg `minterpolate` 插帧与画布视频增强任务（`drama.canvas_video_enhance`）
- 在 `backend/app/media/ffmpeg.py` 新增 `interpolate_video_frames(source, out, *, target_fps=60, settings=None) -> int`：
  - 校验源视频时长（如 ≤60 秒）与源帧率（若源帧率已 `>= 59fps` 显式 400 提示无需插帧）；
  - 执行有界超时的 FFmpeg `minterpolate=fps=60:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`，规范输出 H.264 `yuv420p` + AAC（无音轨不强造虚假音轨），支持任务取消终止子进程并清理临时文件。
- 新增画布接口：
  - `GET /api/v1/plugins/drama/canvases/{cid}/video-enhance/capabilities?ai_config_id=<id?>`：返回本地 FFmpeg 可用性、生效超分/插帧 `video_tool` 模型能力、公网地址状态与源视频大小/时长限制；
  - `POST /api/v1/plugins/drama/canvases/{cid}/nodes/{nid}/enhance-video` → `202`：请求体 `{operation: "upscale"|"interpolate", engine: "local_ffmpeg"|"video_tool", target_resolution?: "1080p"|"4k", target_fps?: 60, fidelity?: float, result_id?, output_mode: "new_version"|"new_node", ai_config_id?, expected_config_instance_key?}`。
- 严格校验与执行契约（`CanvasVideoEnhanceHandler`，注册进 `MANIFEST.task_handlers`）：
  - `operation == "upscale"` 禁止传 `engine == "local_ffmpeg"`（422 硬拒收，严禁以 FFmpeg 冒充 AI 超分）；
  - `engine == "local_ffmpeg"` 仅需 `content.edit`、`non_ai_admission=True`、零 AI 计费；
  - `engine == "video_tool"` 需 `content.edit + ai.use`，严格解析 `显式 ai_config_id > 画布子槽位（video_upscale / video_interpolate）> 账号/作者默认 video_tool`（绝不读取视频节点 `settings.ai_config_id` 或视频生成主槽位），走 `ai_external_jobs` 异步台账、`resume_after_interrupt=True`、`abort_status_aware=True`、`retryable=False`；
  - 普通节点支持 `new_version`（产出 `source="edited"` 并保留原版本随时回切）与 `new_node`；分镜引用节点强制派生 `new_node`；运行中同时保护来源与目标节点及结果（删除返回 409）。

### R4. 前端模型配置/计价、画布视频子槽位与懒加载增强弹窗
- `AIConfigPage.tsx` / `UsagePriceModal` / `UsageLedgerViews` 新增 `video_tool`（「视频后处理」）类型、`self_hosted_video` 厂商与按秒单价编辑/明细汇总。
- `CanvasModelBar.tsx` 保持 5 个主槽位，在「视频」槽位旁增加「超分 / 插帧」细分模型 Popover（与图像槽位「抠图 / 超分」交互完全对齐，含 `expected_instances` 失配守卫）。
- 新增懒加载 `CanvasVideoEnhanceModal.tsx`（条件 `React.lazy` 独立分包，零硬编码色值，双层快捷键屏蔽）：
  - 视频节点卡片与 `NodeDetails.tsx` 新增「画质增强」入口；
  - 弹窗提供「AI 视频超分（1080p / 4K）」与「插帧提帧率（→60fps，本地 FFmpeg / 专有云端切换）」两页签，展示源视频分辨率、帧率与时长、引擎/模型选择器、保真度滑杆、输出方式（原地新版本 / 派生新节点），提交后通过 `trackSubmittedTask` 追踪进度并在历史记录展示增强标签（`1080p 超分` / `4K 超分` / `60fps 本地插帧` / `60fps 云端插帧`）。

## 3. 验收标准

1. **AI 超分与防假冒契约**：配置 `self_hosted_video` / `openai_compat` `video_tool` 模型后，对 720p 视频发起 `upscale (1080p/4k)`，经 `ai_external_jobs` 完成异步轮询与 FFprobe 尺寸复核，落地新版本并按秒计入用量账本；提交 `operation="upscale", engine="local_ffmpeg"` 被 422 拒绝；服务静默返回 720p 原尺寸时任务判失败不冒充成功。
2. **插帧双引擎**：无任何 AI 配置的编辑者对 24/30fps 真实 MP4 发起本地 FFmpeg `minterpolate` 60fps 插帧，产出经 FFprobe 验证的 ~60fps MP4 且原视频保留在历史中可回切、零 AI 计费；云端 `video_tool` 插帧走 `ai_external_jobs` 并支持中断续等与 `on_abort` 远端取消。
3. **迁移、恢复、权限与忙碌保护**：`0098 <-> 0099` 升降级与非空降级拦截、`sqlite_restore.py`（同时确认 `0095` 对口型与 `0097` 图像后处理检验无误伤）全绿；查看者 403、协作者 `allow_owner_ai` 授权回退与撤权中断全覆盖；运行中删源/目标节点或结果返回 409；残留 `.tmp/video_tool_staging` 被 `media_cleanup.sweep` 自动回收。
4. **前端门禁**：`CanvasVideoEnhanceModal` 静态审计确认仅在独立懒加载 chunk；`noHardcodedColors.test.ts`、`eslint`、`tsc -b && vite build` 与 Vitest 全绿。
