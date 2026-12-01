# 执行计划（#35 时间线字幕轨、台词自动入轨与成片字幕烧录）

## 执行顺序（有序薄切片）

### Slice 1：后端时间线字幕契约、导出冻结与单书备份 v22+
- [ ] `backend/app/plugins/drama/canvas_schemas.py`：新增 `SubtitlePosition`、`TimelineSubtitleIn`、`CanvasTimelineIn`；让 `OpSetTimeline` 校验 `CanvasTimelineIn`；扩展 `CanvasExportCreate` 与 `CanvasExportTaskRequest` 增加 `subtitles`；新增 `VideoEraseRegion`、`CanvasVideoEraseRequest`、`CanvasVideoEraseOut`、`CanvasVideoEraseCapabilitiesOut`。
- [ ] `backend/app/plugins/drama/services/canvas.py`：更新 `OpSetTimeline` 落库规范化 JSON；扩展 `require_nodes_idle` 同时检查 `drama.canvas_video_erase`。
- [ ] `backend/app/plugins/drama/services/canvas_export.py`：在 `start_export`、`snapshot`、`render` 中传递与冻结 `subtitles`，并接入 `ffmpeg.render_timeline(..., subtitles=...)`（如发生字体/滤镜优雅降级，将告警写入 `params["subtitle_burn_warning"]`）。
- [ ] `backend/app/plugins/drama/canvas_transfer.py` 与 `backend/app/services/project_transfer/importer.py`：取消 `drama_canvases` 对 `timeline` 的 `exclude`，登记 `json_refs={"timeline": remap_canvas_timeline}`，补充导入校验与全表插入后 `_canvas_timelines()` 回填重映射（保留 `subtitles`、重映射 `clips`/`audio_tracks` 节点 UUID、保留 `updated_at`），并兼容 v19/v20/v21 及不含 `timeline` 的 v22 旧备份。

### Slice 2：后端 FFmpeg ASS 字幕烧录、优雅降级与 `delogo` 本地擦除
- [ ] `backend/app/media/ffmpeg.py`：
  - 新增 `TimelineSubtitleSpec`、`build_ass_document(...)`、安全文案转义 `_escape_ass_text`、滤镜路径转义 `_escape_filter_path`、CJK 字体探测 `_resolve_subtitle_font`。
  - 扩展 `render_timeline(..., subtitles=())` 在单段、concat 与 `xfade` 链末挂载 `subtitles` 滤镜硬烧录进 H.264/AAC MP4；实现缺 `subtitles`/libass 或 fontconfig 致命错时的优雅降级与告警返回，确保临时目录在成功/失败/取消时均彻底清理。
  - 新增 `erase_video_regions(source, out, regions, *, start_ms=None, end_ms=None, settings=None) -> int`，实现安全边界钳制的多区域 FFmpeg `delogo` 视频擦除。
- [ ] `Dockerfile`：在运行时阶段安装轻量 `fontconfig fonts-wqy-microhei` 以提供容器内默认中文字体支持。

### Slice 3：后端视频擦除双引擎（第三方 API + 后台任务处理器 + HTTP 路由）
- [ ] `backend/app/core/config.py`：新增可选部署配置 `video_erase_api_url`、`video_erase_api_key`（`repr=False`）、`video_erase_api_timeout_seconds`（默认 `300.0`）。
- [ ] `backend/app/ai/providers/video_erase.py`：新增 `VideoEraseProvider` 抽象与 `HttpVideoEraseProvider`（支持像素对齐二值 PNG 蒙版生成、multipart 提交、同步视频流/JSON URL/Base64 及异步任务轮询、全链路 `ensure_endpoint_allowed` SSRF 防护与 `follow_redirects=False`、`trust_env=False`）。
- [ ] `backend/app/plugins/drama/services/canvas_video_erase.py` 与 `backend/app/plugins/drama/canvas_video_erase_handler.py`：实现 `get_erase_capabilities`、`start_video_erase` 与 `CanvasVideoEraseHandler`（`drama.canvas_video_erase`），产出独立新视频版本 `DramaCanvasResult(kind="video", source="edited")` 并保留原历史（只读分镜引用节点自动派生新视频节点），完整覆盖权限/协作者授权/取消/清理守卫。
- [ ] `backend/app/plugins/drama/api/canvas.py` 与 `backend/app/plugins/drama/manifest.py`：暴露 `/canvases/{cid}/video-erase/capabilities` 与 `/canvases/{cid}/nodes/{nid}/erase-video` 接口并注册 `CanvasVideoEraseHandler`。

### Slice 4：前端字幕纯逻辑、可视化字幕轨、SRT 读写与实时预览
- [ ] `frontend/src/theme/palette.ts`：新增 `SUBTITLE_STYLE_DEFAULTS` 与 `SUBTITLE_COLOR_PRESETS`（符合 `noHardcodedColors.test.ts`）。
- [ ] `frontend/src/plugins/drama/canvas/types.ts`、`api.ts`、`model.ts`、`taskState.ts`、`useCanvasTasks.ts`：
  - 扩展 `CanvasTimelineSubtitle`、`CanvasTimeline.subtitles`、`CanvasExportCreateRequest.subtitles` 及视频擦除 API 类型；
  - 更新 `cloneCanvas`、`applyOpLocally('set_timeline')`、`buildForceOverwriteOps` 保留 `subtitles`；
  - 更新 `isCurrentCanvasTask` 与 `useCanvasTasks` 支持 `drama.canvas_video_erase`（兼容无 `canUseAI` 的编辑者执行本地 `delogo`）。
- [ ] `frontend/src/plugins/drama/canvas/subtitles.ts`：实现 `computeClipTimeRanges`、`extractUpstreamDialogueForClip`、`generateSubtitlesFromUpstream`、`parseSrt`、`serializeSrt`、`splitSubtitle`、`mergeSubtitles`、`findActiveSubtitles`。
- [ ] `frontend/src/plugins/drama/canvas/CanvasTimelineDock.tsx` 与 `canvas.css`：
  - 新增可视化字幕轨（比例化时间块、指针拖拽起止句柄、新增/编辑/样式配置/全量应用样式/拆分/合并/删除、从上游台词一键生成字幕、SRT 导入导出）；
  - 导出时携带 `subtitles`；成片历史若含降级提示则展示告警 Tag/提示；
  - 多轨顺序预览弹窗支持 `trim_start_ms`/`trim_end_ms` 与按每条字幕样式实时叠加渲染。

### Slice 5：前端视频节点「字幕 / 水印擦除」弹窗与节点集成
- [ ] `frontend/src/plugins/drama/canvas/CanvasVideoEraseModal.tsx`：实现视频进度抽帧预览、矩形框选绘制/删除/预设区域、二值蒙版预览、局部时间范围、引擎选择（`ffmpeg_delogo` vs `external_api`）与输出模式选择。
- [ ] `frontend/src/plugins/drama/canvas/nodeContext.ts`、`CanvasNodes.tsx`、`NodeDetails.tsx`、`CanvasPage.tsx`：
  - 在视频节点（普通与分镜引用）与右侧详情面板接入「去字幕/水印」操作入口；
  - 修复 `NodeDetails.tsx` 历史结果来源标签（补全 `edited` / `extracted` 标识）；
  - 在 `CanvasPage.tsx` 挂载 `CanvasVideoEraseModal` 并关联任务订阅与快捷键保护。

### Slice 6：前后端测试、规范文档与全量门禁验证
- [ ] 新增后端测试 `backend/tests/test_drama_canvas_subtitles_and_erase.py`（覆盖字幕 Schema 校验、ASS 安全转义与防注入、真实 FFmpeg 转场+音轨+中文多样式字幕硬烧录像素验证、缺滤镜/缺字体优雅降级与临时目录清理、单书备份 v22 字幕/时间线往返与旧版兼容、本地 FFmpeg `delogo` 边界钳制与多区域/时间段擦除保留原历史、第三方 `external_api` 同步/异步擦除与 SSRF/权限校验、节点忙碌防删与查看者拒访）。
- [ ] 扩展前端测试 `frontend/src/plugins/drama/canvas/subtitles.test.ts` 与 `model.test.ts` / `taskState.test.ts`（覆盖上游 audio/script 台词入轨与转场时间对齐、SRT 往返与边界解析、拆分/合并、字幕状态克隆与 409 重放、`drama.canvas_video_erase` 识别）。
- [ ] 更新 `.trellis/spec/backend/drama.md`、`.trellis/spec/backend/media-storage.md`、`README.md` 与 `TODOS.md`（标记第 35 项完成并记录实际验证结果）。

## 验证命令

```bash
# 后端快速定向验证
cd backend && uv run ruff check . && uv run pytest tests/test_drama_canvas_subtitles_and_erase.py tests/test_drama_canvas_m5.py tests/test_drama_canvas_transfer.py tests/test_project_transfer.py tests/test_media_ffmpeg.py -v

# 后端全量质量门禁
cd backend && uv run ruff check . && uv run pytest -n 4 --dist loadfile --durations=20

# 前端全量质量门禁（含 noHardcodedColors.test.ts、lint、tsc & vite build）
cd frontend && npm run lint && npm run build && npm test
```

## 风险文件与回滚点

- 高敏感文件：`backend/app/services/project_transfer/importer.py`、`backend/app/plugins/drama/canvas_transfer.py`（影响全库单书备份测试矩阵）、`backend/app/media/ffmpeg.py`（影响 `test_media_ffmpeg.py` 与 `test_drama_media_exports.py`）、`frontend/src/theme/palette.ts`（唯一允许颜色字面量白名单）。
- 回滚检查点：每个 Slice 完成后独立运行受影响测试，确保未破坏既有 M1–M6 画布与备份测试。
