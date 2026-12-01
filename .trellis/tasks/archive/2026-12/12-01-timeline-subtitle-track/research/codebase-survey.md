# 代码库调研记录（#35 时间线字幕轨、台词自动入轨与成片字幕烧录）

## 1. 核心现状锚点

### 后端数据模型与 Schema
- `backend/app/plugins/drama/canvas_models.py:39`：`DramaCanvas.timeline` JSON 列已在迁移 `0089_drama_canvas_libtv_parity.py` 建好（`default=dict, server_default="{}"`），**无需新增 Alembic 数据库迁移**，`APP_SCHEMA` 保持 `"0089"`。
- `backend/app/plugins/drama/canvas_models.py:132`：`DramaCanvasResult.source` 已允许 `('generated','uploaded','extracted','edited')`，视频擦除产出新版本可直接写入 `source="edited"`。
- `backend/app/plugins/drama/canvas_schemas.py:377-379`：`OpSetTimeline` 目前仅接收 `timeline: dict[str, Any]`，未做结构化校验；`TimelineClipIn` / `TimelineAudioTrackIn` / `CanvasExportCreate` / `CanvasExportTaskRequest` 位于 `:737-779`。
- `backend/app/plugins/drama/services/canvas.py:747-748`：`OpSetTimeline` 直接 `canvas.timeline = dict(op.timeline)`。
- `backend/app/plugins/drama/services/canvas.py:187-213`：`require_nodes_idle` 当前只检查 `Task.kind == "drama.canvas"`，新增视频擦除任务类型后必须同步纳入忙碌保护。

### 成片导出与 FFmpeg 渲染管线
- `backend/app/plugins/drama/services/canvas_export.py:45-242`：`snapshot()` 冻结 `clips` 与 `audio_tracks` 到 `DramaCanvasExport.params`，`render()` 下载媒体至临时目录并调用 `ffmpeg.render_timeline(...)`，`start_export()` 在未传 `clips`/`audio_tracks` 时回退读取 `canvas.timeline`。
- `backend/app/plugins/drama/canvas_export_handler.py:62-221`：`CanvasExportHandler` 采用 `non_ai_admission = True`、`atomic_finalization = True`、`collaboration_execution_ready = True`、`execution_identity_aware = True`。
- `backend/app/media/ffmpeg.py:323-491`：`render_timeline` 分三阶段执行：单段归一化 → 单段拷贝 / concat / `xfade`+`acrossfade` → 可选 `amix`（`-c:v copy`）。`_run` 通过参数列表执行并带 `-protocol_whitelist file,pipe`，超时与取消均受 `asyncio.shield(_stop(process))` 保护，`temporary_directory` 在 `finally` 中 `asyncio.shield` 清理。
- 本机 FFmpeg 实测版本 `4.4.4` 已内置 `ass`、`subtitles`（libass + fontconfig + freetype）与 `delogo`（带 `T` 时间轴支持）滤镜。
- `Dockerfile:18-25` 当前 Debian bookworm 镜像仅安装 `ffmpeg`，未安装中文字体包（可补充轻量的 `fontconfig fonts-wqy-microhei` 并在运行时继续保证缺字体时的优雅降级）。

### 单书备份 v22 关键发现
- `backend/app/services/project_transfer/exporter.py:36-39`：`VERSION = 22`，`APP_SCHEMA = "0089"`；全库 25+ 测试文件断言 `(22, "0089")`。
- `.trellis/spec/backend/drama.md:19` 已将 v22 描述为「画布含 `timeline`」，但 `backend/app/plugins/drama/canvas_transfer.py:81` 当前写了 `exclude=("timeline",)`。
- 关键顺序问题：`CANVAS_TRANSFER_RULES` 中 `drama_canvases` 排在 `drama_canvas_nodes` 之前，且导入时 `drama_canvas_nodes` 会重新生成全新 UUID。因此 `drama_canvases.timeline` 的导出/导入必须采用与 `chapter_versions.scene_snapshot`（`importer.py:1710, 1876`）一致的两阶段回填：先以 `{}` 插入 `drama_canvases`，待 `drama_canvas_nodes` 插入并填充 `self.maps["drama_canvas_nodes"]` 后，再通过后置回填将 `timeline`（保留 `subtitles`、重映射 `clips`/`audio_tracks` 中的 `node_id`，显式保持 `updated_at`）写回，同时满足 `test_project_transfer.py::test_registry_handles_every_fk_and_json_column` 反射守卫。

### 视频提供方与 SSRF / 外部任务安全基线
- `backend/app/ai/endpoint_guard.py:36-58`：`ensure_endpoint_allowed(url)` 为全站统一 SSRF 守卫（受 `ALLOW_PRIVATE_AI_ENDPOINTS` 控制），所有出站 HTTP 客户端必须设置 `follow_redirects=False`、`trust_env=False`。
- `backend/app/ai/providers/video/base.py:158-295`：`VideoProvider` 明确规范第三方结果下载不泄漏主站密钥、校验 Content-Length/流式上限、过滤错误文案防止密钥或签名链接回显。
- `backend/app/core/config.py:48-53`：支持部署级环境变量配置（可扩展 `video_erase_api_url` / `video_erase_api_key` / `video_erase_api_timeout_seconds`），同时支持复用用户 `openai_compat` 视频模型 `AIConfig`（经 `project_ai_config` 校验归属与协作者授权）。

### 前端画布与时间线架构
- `frontend/src/plugins/drama/canvas/types.ts:38-62`：`CanvasTimeline` 当前仅含 `clips`、`audio_tracks`。
- `frontend/src/plugins/drama/canvas/model.ts:271-292, 437-445, 1067-1072`：`cloneCanvas`、`applyOpLocally('set_timeline')`、`buildForceOverwriteOps` 仅复制 `clips` 与 `audio_tracks`，**必须同步保留 `subtitles`** 否则本地乐观更新与冲突重放会静默丢弃字幕。
- `frontend/src/plugins/drama/canvas/CanvasTimelineDock.tsx`：负责底部时间线面板、多轨串联预览弹窗与成片历史。当前预览弹窗按 `previewIdx` 顺序播放 `<video>` 与 `<audio>`，未对 `trim_start_ms`/`trim_end_ms` 和实时字幕叠加做时间同步。
- `frontend/src/plugins/drama/canvas/CanvasNodes.tsx:675-845`：`VideoCanvasNode` 底部提供「抽尾帧续拍」按钮；普通视频节点支持新增版本，分镜引用节点只读（擦除输出须派生新视频节点）。
- `frontend/src/plugins/drama/canvas/NodeDetails.tsx:583`：历史结果标签当前仅区分 `uploaded` 与默认「生成」，需补全 `edited`（编辑/擦除）与 `extracted`（抽帧）。
- `frontend/src/plugins/drama/canvas/taskState.ts:38-45` 与 `useCanvasTasks.ts:276-341`：需支持识别 `drama.canvas_video_erase` 并在 `non_ai` 本地擦除场景下允许仅具 `canEdit`（无 `canUseAI`）的编辑者发起与重连订阅。
- `frontend/src/theme/noHardcodedColors.test.ts`：**强制守卫**，禁止除 `frontend/src/theme/palette.ts` 外的源码写死 `#hex`/`rgb()`/`rgba()`/`hsl()` 颜色值。字幕默认颜色与色板预设必须放入 `palette.ts`！
