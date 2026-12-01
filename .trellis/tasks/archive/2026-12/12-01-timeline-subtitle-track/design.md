# 技术设计（#35 时间线字幕轨、台词自动入轨与成片字幕烧录）

## 1. 架构总览与分层边界

```
前端 (frontend/src/plugins/drama/canvas/)
├── subtitles.ts                  [新增] 纯函数：片段时间区间计算、上游台词提取、SRT 解析/序列化、字幕拆分/合并
├── CanvasTimelineDock.tsx        [扩展] 可视化字幕轨（拖拽起止手柄/增改拆并删/样式弹窗/台词入轨/SRT读写）+ 预览实时字幕叠加
├── CanvasVideoEraseModal.tsx     [新增] 抽帧进度条 + 矩形框选 + 蒙版预览 + delogo / 第三方 API 擦除提交弹窗
├── CanvasNodes.tsx / NodeDetails.tsx / CanvasPage.tsx / api.ts / types.ts / model.ts / taskState.ts / useCanvasTasks.ts
└── frontend/src/theme/palette.ts [扩展] 集中定义 SUBTITLE_STYLE_DEFAULTS 与 SUBTITLE_COLOR_PRESETS（符合颜色守卫）

后端 (backend/app/)
├── core/config.py                [扩展] 新增可选部署配置 video_erase_api_url / video_erase_api_key / video_erase_api_timeout_seconds
├── media/ffmpeg.py               [扩展] TimelineSubtitleSpec、build_ass_document、CJK 字体发现、render_timeline 字幕烧录与优雅降级、erase_video_regions (delogo)
├── ai/providers/video_erase.py   [新增] VideoEraseProvider 抽象 + HttpVideoEraseProvider（multipart 上传视频+蒙版、同步/异步轮询、SSRF 防护）
├── plugins/drama/
│   ├── canvas_schemas.py         [扩展] TimelineSubtitleIn、CanvasTimelineIn、OpSetTimeline 校验、CanvasExportCreate/TaskRequest、CanvasVideoEraseRequest/Out
│   ├── services/canvas.py        [扩展] require_nodes_idle 覆盖 drama.canvas_video_erase；OpSetTimeline 写入规范化 timeline
│   ├── services/canvas_export.py [扩展] 冻结与传递 subtitles 到 ffmpeg.render_timeline，记录 subtitle_burn_warning（若降级）
│   ├── services/canvas_video_erase.py [新增] 校验视频节点/区域/引擎、生成像素对齐蒙版、发起 drama.canvas_video_erase 任务与能力探测
│   ├── canvas_video_erase_handler.py  [新增] 后台任务处理器（delogo 本地 & external_api 外部双实现，产出新 DramaCanvasResult(source="edited")）
│   ├── api/canvas.py             [扩展] 新增 GET /canvases/{cid}/video-erase/capabilities 与 POST /canvases/{cid}/nodes/{nid}/erase-video
│   ├── manifest.py               [扩展] 注册 CanvasVideoEraseHandler
│   └── canvas_transfer.py        [扩展] 导出/校验/重映射 drama_canvases.timeline（保留 subtitles 并重映射 clips/audio_tracks node_id）
└── services/project_transfer/importer.py [扩展] 兼容旧版 timeline 校验；表插入后回填重映射后的 drama_canvases.timeline（保留 updated_at）
```

---

## 2. 跨层数据契约

### 2.1 时间线与字幕 Schema（`canvas_schemas.py` & `types.ts`）

```python
SubtitlePosition = Literal["bottom", "middle", "top"]
_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")

class TimelineSubtitleIn(StrictModel):
    id: Annotated[str, Field(min_length=1, max_length=64)]
    text: Annotated[str, Field(min_length=1, max_length=1000)]
    start_ms: Annotated[int, Field(ge=0, le=3_600_000)]
    end_ms: Annotated[int, Field(gt=0, le=3_600_000)]
    speaker: Annotated[str, Field(max_length=64)] = ""
    font_size: Annotated[int, Field(ge=12, le=96)] = 24
    color: str = "#FFFFFF"
    outline_color: str = "#000000"
    position: SubtitlePosition = "bottom"
    margin_v: Annotated[int, Field(ge=0, le=360)] = 36
    bg_opacity: Annotated[float, Field(ge=0.0, le=1.0)] = 0.0
```

校验规则：
- `text`：清除 `\x00` 与非换行控制字符，去首尾空白后不能为空；
- `speaker`：去首尾空白；
- `end_ms > start_ms`；
- `color` / `outline_color`：匹配 `^#[0-9a-fA-F]{6}$` 并规范为大写；
- `bg_opacity`：必须有限数字且在 `[0.0, 1.0]`。

```python
class CanvasTimelineIn(StrictModel):
    clips: list[TimelineClipIn] = Field(default_factory=list, max_length=200)
    audio_tracks: list[TimelineAudioTrackIn] = Field(default_factory=list, max_length=50)
    subtitles: list[TimelineSubtitleIn] = Field(default_factory=list, max_length=500)
```

- `OpSetTimeline` 将 `timeline` 校验为 `CanvasTimelineIn`（接受空 `{}`，向后兼容仅传 `clips`/`audio_tracks` 的旧客户端），落库使用 `op.timeline.model_dump(mode="json")`。
- `CanvasExportCreate` 新增 `subtitles: list[TimelineSubtitleIn] | None = Field(default=None, max_length=500)`；`CanvasExportTaskRequest` 新增 `subtitles: list[TimelineSubtitleIn] = Field(default_factory=list, max_length=500)`。
- `canvas_export.start_export()`：当 `body.subtitles is None` 时，自动从 `saved_timeline.get("subtitles")` 解析默认字幕列表。
- `canvas_export.snapshot()`：将冻结后的 `subtitles` 写入 `DramaCanvasExport.params["subtitles"]`。

### 2.2 视频擦除接口契约

- `GET /api/v1/plugins/drama/canvases/{cid}/video-erase/capabilities`（需 `content.read`）
  ```json
  {
    "ffmpeg_delogo": true,
    "deployment_external_api": false,
    "supports_openai_compat_config": true
  }
  ```
- `POST /api/v1/plugins/drama/canvases/{cid}/nodes/{nid}/erase-video`（202，返回 `CanvasVideoEraseOut` 含 `node_id`, `task_id`, `task_key`, `mode`, `canvas`；或直接返回包含 `task` 信息供前端接入 `useCanvasTasks`）
  ```python
  class VideoEraseRegion(StrictModel):
      x: Annotated[float, Field(ge=0.0, lt=1.0)]
      y: Annotated[float, Field(ge=0.0, lt=1.0)]
      w: Annotated[float, Field(gt=0.0, le=1.0)]
      h: Annotated[float, Field(gt=0.0, le=1.0)]
      # model_validator: x + w <= 1.0001, y + h <= 1.0001 (钳制至 1.0)

  class CanvasVideoEraseRequest(StrictModel):
      mode: Literal["ffmpeg_delogo", "external_api"] = "ffmpeg_delogo"
      regions: list[VideoEraseRegion] = Field(min_length=1, max_length=8)
      result_id: PositiveId | None = None
      output_mode: Literal["new_version", "new_node"] = "new_version"
      start_ms: Annotated[int, Field(ge=0, le=3_600_000)] | None = None
      end_ms: Annotated[int, Field(gt=0, le=3_600_000)] | None = None
      ai_config_id: PositiveId | None = None
      expected_config_instance_key: str | None = Field(default=None, pattern=UUID_RE)
      mask_data_url: Annotated[str, Field(max_length=4_000_000)] | None = None
  ```
  返回结构（与 `CanvasImageEditOut` 保持一致风格）：
  ```python
  class CanvasVideoEraseOut(StrictModel):
      node_id: str
      task_id: int
      task_key: str
      mode: Literal["ffmpeg_delogo", "external_api"]
      canvas: CanvasDetailOut | None = None
  ```

---

## 3. 单书备份 v22+ 兼容与重映射设计

### 3.1 为什么保持 `VERSION = 22` 且不新增数据库迁移
- `drama_canvases.timeline` 列已在 `0089` 中存在，`APP_SCHEMA` 保持 `"0089"`。
- 既定规范 `.trellis/spec/backend/drama.md:19` 与 `TODOS.md` 均定义单书备份 v22+ 携带画布 `timeline`。
- `drama_canvases.timeline` 具有 `server_default="{}"`，历史 v22 备份若缺省该字段，`_check_rows` 因 `_has_default(col)` 自动放行。

### 3.2 `canvas_transfer.py` 与 `importer.py` 改动
1. `CANVAS_TRANSFER_RULES` 中 `drama_canvases` 改为：
   - 移除 `exclude=("timeline",)`
   - 新增 `json_refs={"timeline": remap_canvas_timeline}`
2. `remap_canvas_timeline(value, ctx)`：
   - 若非 `dict` 或空字典则返回 `{}`；
   - `node_map = ctx.maps.get("drama_canvas_nodes", {})`；
   - `clips`：保留 `node_id in node_map` 的片段并改写 `node_id = node_map[old_id]`；
   - `audio_tracks`：保留 `node_id in node_map` 的音轨并改写 `node_id = node_map[old_id]`；
   - `subtitles`：纯文本与样式数据原样深拷贝保留。
3. `validate_canvas_backup(tables)`：
   - 对每块画布的 `row.get("timeline")`（存在且非空时），使用 `CanvasTimelineIn.model_validate` 校验结构；
   - 核对 `clips[].node_id` 与 `audio_tracks[].node_id` 均属于当前画布（`node_canvas.get(nid) == cid`），防止跨画布或伪造 UUID 引用。
4. `importer.py`：
   - `_migrate_v21_to_v22`：若 `version < 22` 的 `drama_canvases` 行夹带非空 `timeline`（`row.get("timeline") not in (None, {})`），拒绝「旧版备份不支持画布时间线资料，请使用原始版本文件」；若缺失或为 `{}` 则补 `{}`（不破坏既有 `test_drama_canvas_transfer.py` 的 v20/v19 测试）。
   - `_values()`：当 `rule.table == "drama_canvases" and col_name == "timeline"` 时先写 `{}`（与 `chapter_versions.scene_snapshot` 一致），待所有表插入完（`self.maps["drama_canvas_nodes"]` 已就绪）在 `_canvas_timelines()` 中逐行调用 `remap_canvas_timeline` 并 `UPDATE drama_canvases SET timeline = ..., updated_at = original_updated_at`，确保时间戳往返一致！

---

## 4. FFmpeg ASS 字幕烧录与优雅降级设计（`backend/app/media/ffmpeg.py`）

### 4.1 ASS 文件构造与安全转义
- 数据类 `TimelineSubtitleSpec`（frozen dataclass）：镜像 `TimelineSubtitleIn` 字段。
- 文本清洗与转义函数 `_escape_ass_text(text: str) -> str`：
  1. 去除 `\x00` 与 C0 控制字符（保留 `\r` / `\n` / `\t`），将 `\t` 转为空格；
  2. 将 `\r\n` / `\r` 统一为 `\n`；
  3. 防止 ASS 覆写标签与控制转义注入：
     - 将用户文本中的 `\` 替换为 `\u2060` 隔断形式或全角/安全转义（具体：先将 `\` 后紧跟 `n`/`N`/`h`/`{`/`}` 或任意 `\` 转义为 `\` + `\u200b`，或将 `{` 替换为 `｛` / `}` 替换为 `｝`？更佳：对 `{` 插入 `{\\}` 不安全，而在 ASS 中将用户原文字面 `{` 替换为 `\u200b{` 仍会被 libass 视为标签起始！测试验证：在 libass 中真正阻断用户注入 override tag 且保留可读性的最安全方案是把 `{` → `｛`（或全角 `U+FF5B`）、`}` → `｝`（`U+FF5D`），把 `\` 替换为 `\` + `\u200b`（零宽空格阻断 `\N`/`\n`/`\h` 控制序列），然后再把真实换行 `\n` 转为 `\N`！）；
     - 绝对禁止把用户文案拼入 `-vf` / `-filter_complex` 字符串！
- 颜色与透明度映射：
  - `_hex_to_ass_bgr("#RRGGBB")` → `f"{BB}{GG}{RR}"`
  - `bg_opacity <= 0.01`：`BorderStyle = 1`（描边 + 阴影），`PrimaryColour = &H00{text_bgr}`，`OutlineColour = &H00{outline_bgr}`，`BackColour = &H80000000`，`Outline = max(1, round(2 * scale))`，`Shadow = max(1, round(1 * scale))`；
  - `bg_opacity > 0.01`：`BorderStyle = 3`（不透明/半透明底框），`alpha = round((1.0 - bg_opacity) * 255)`，`PrimaryColour = &H00{text_bgr}`，`OutlineColour = &H{alpha:02X}000000`，`BackColour = &H{alpha:02X}000000`，`Outline = max(4, round(8 * scale))`，`Shadow = 0`。
- 位置与比例缩放：
  - `PlayResX = width`，`PlayResY = height`
  - `font_scale = min(width, height) / 720.0`，`margin_scale = height / 720.0`
  - `Alignment`：`bottom -> 2`，`middle -> 5`，`top -> 8`
  - `MarginL = MarginR = max(16, round(width * 0.04))`，`MarginV = max(0, round(margin_v * margin_scale))`
  - `WrapStyle = 0`（智能换行）
- 滤镜路径转义 `_escape_filter_path(path: Path) -> str`：对 `\`、`:`、`'`、`[`、`]`、`,`、`;` 做标准 FFmpeg avfilter 转义，并写入临时工作目录内固定安全路径 `work / "subtitles.ass"`。

### 4.2 字体探测与容器缺字体优雅降级
1. `_resolve_subtitle_font() -> tuple[str, bool]`（返回 `(font_family, has_cjk_font)`）：
   - 先尝试执行 `fc-list :lang=zh family`（超时 5 秒，进程安全回收，模块级缓存结果，测试可通过 monkeypatch 覆盖）；
   - 按优先级匹配常见中文字体：`Noto Sans CJK SC` > `WenQuanYi Micro Hei` > `WenQuanYi Zen Hei` > `PingFang SC` > `Hiragino Sans GB` > `Source Han Sans SC` > `Heiti SC` > `Microsoft YaHei` > `SimHei` > 第一个非隐藏（不以 `.` 开头、非 `LastResort`）中文族名；
   - 若无 `fc-list` 或无中文字体，回退 `("Sans", False)` 并记录 warning 日志（非致命，libass 仍可渲染默认字体或降级）。
2. `render_timeline` 挂载与降级：
   - 仅当 `subtitles` 非空时生成 `work / "subtitles.ass"`；
   - 挂载点：
     - **单段视频**：`ffmpeg -y -i normalized[0] -vf subtitles='{ass_escaped}' -c:v libx264 ... -c:a copy {video_joined}`；
     - **多段硬切（concat）**：直接在 concat 命令的 `-vf fps={fps},subtitles='{ass_escaped}'` 一步编码烧录；
     - **多段转场（xfade）**：在转场链末 `[{cur_v}]fps={fps},format=yuv420p,subtitles='{ass_escaped}'[vout]` 一步编码烧录；
   - **优雅降级**：若 `subtitles` 滤镜阶段触发 `FfmpegError` 且 stderr 显示 `No such filter: 'subtitles'` / `libass` / `Fontconfig` / `Cannot load` 等字幕滤镜/字体致命错误，记录清晰 warning 并自动重试不带 `subtitles` 滤镜的同一渲染步骤完成 MP4 导出（将 `subtitle_burn_warning` 写入返回结果/导出 `params` 供前端提示用户安装中文字体或 libass）；若为常规超时或取消（`CancelledError`），立即终止子进程并透传，绝不吞掉取消信号。
   - **Dockerfile 增强**：在 `Dockerfile` 运行时阶段补充 `fontconfig fonts-wqy-microhei`（约 2MB），让容器开箱即支持中文硬字幕烧录。

---

## 5. 视频「字幕 / 水印擦除」双引擎设计

### 5.1 本地 FFmpeg `delogo` 实现（`ffmpeg.erase_video_regions`）
- 探测源视频真实宽高 `(vw, vh)` 与时长 `duration_ms`；
- 将每个归一化 `VideoEraseRegion(x, y, w, h)` 转换为安全整数像素坐标：
  - `px = max(1, min(vw - 3, round(r.x * vw)))`
  - `py = max(1, min(vh - 3, round(r.y * vh)))`
  - `pw = max(2, min(vw - 1 - px, round(r.w * vw)))`
  - `ph = max(2, min(vh - 1 - py, round(r.h * vh)))`
  - （保证 `px >= 1`, `py >= 1`, `px + pw <= vw - 1`, `py + ph <= vh - 1`，严格满足 FFmpeg `delogo` 边界插值要求！）
- 若给出有效 `(start_ms, end_ms)`，为每个 `delogo` 附加 `:enable='between(t,{start:.3f},{end:.3f})'`；
- 多区域使用逗号串联：`delogo=x=...:y=...:w=...:h=...,delogo=...`；
- 命令：`-y -i {src} -vf {vf} -c:v libx264 -preset medium -crf 23 -pix_fmt yuv420p -threads 2 -c:a copy -movflags +faststart {out}`（无音频流时 `-c:a copy` 仍兼容或按 `_probe` 检测存在音频才加 `-c:a copy`）。

### 5.2 第三方视频擦除 API 抽象（`backend/app/ai/providers/video_erase.py`）
- 定义抽象协议 `VideoEraseProvider` 与默认实现 `HttpVideoEraseProvider(api_key, base_url, model, timeout, allow_private)`：
  - URL 构造：若 `base_url` 来自用户 `openai_compat` `AIConfig`，当路径为空时追加 `/v1/videos/erase`，若以 `/v1` 结尾则追加 `/videos/erase`，否则若已指定完整路径则直接使用（部署级 `VIDEO_ERASE_API_URL` 直接作为 POST 端点）；
  - 出站前必检 `ensure_endpoint_allowed(url)`（除非 `allow_private=True`），`httpx.AsyncClient(follow_redirects=False, trust_env=False)`；
  - 构建像素对齐二值蒙版 PNG（白 `#FFFFFF` = 擦除区，黑 `#000000` = 保留区，若客户端提供 `mask_data_url` 且有效则对齐尺寸，否则服务端直接由 `regions` + `(vw, vh)` 精确绘制）；
  - `POST` multipart：
    - `files={"video": ("source.mp4", video_bytes, "video/mp4"), "mask": ("mask.png", mask_bytes, "image/png")}`
    - `data={"model": model, "regions": json.dumps(regions_px), ...}`（可选 `start_ms`、`end_ms`）；
  - 响应兼容：
    1. 二进制视频流（`video/mp4` / `video/webm`）：受 `MAX_VIDEO_UPLOAD_BYTES` 上限流式落盘；
    2. 同步 JSON（`video_url` / `url` / `video_base64`）：下载经 SSRF 校验（第三方 CDN 不附带 Authorization）或 Base64 解码；
    3. 异步任务 JSON（`id` / `task_id` + `queued`/`pending`/`running`/`in_progress`）：轮询 `GET {poll_url}/{job_id}` 直至 `succeeded` / `failed`，超时与取消均安全停止；
  - 落盘后必须用 `media.service._sniff` 验证确为 `video/mp4` 或 `video/webm`，并用 `ffmpeg.probe_duration` 探测真实时长。

### 5.3 任务处理器 `CanvasVideoEraseHandler`（`drama.canvas_video_erase`）
- 与 `CanvasExportHandler` 对齐的健壮安全模型：
  - `kinds = ("drama.canvas_video_erase",)`
  - `non_ai_admission = True`、`atomic_finalization = True`、`collaboration_execution_ready = True`、`execution_identity_aware = True`
  - `resource_key = f"drama.canvas_node:{target_node.id}"`（与 `drama.canvas` 共享同一节点级互斥锁，防止同节点并发生成与擦除冲突！）
  - `validate_and_claim`：
    - 校验 `content.edit`（`mode == "external_api"` 且指定 `ai_config_id` 时额外校验 `ai.use` 及 `project_ai_config.resolve_project_model` + `expected_config_instance_key`）；
    - 校验目标节点无活跃任务、结果条数未达上限 `MAX_RESULTS_PER_NODE`、源视频媒体有效；
    - 预留一条 `DramaCanvasResult(node_id=target_node.id, kind="video", status="pending", source="edited", params={erase_mode, regions, start_ms, end_ms, from_object_id, from_node_id, from_result_id, poster_storage_id})`；
  - `run`：在 `ffmpeg.temporary_directory` 内下载源视频 → 调用 `ffmpeg.erase_video_regions` 或 `HttpVideoEraseProvider.erase` → `probe_duration` + `extract_poster` → 存入新 `MediaObject`（视频 + 海报）→ yield `done`；
  - `verify_finalization`：校验媒体对象归属与状态，标 `row.status = "ready"`，更新 `node.current_result_id = row.id`（**不删除旧结果，不递增 `canvas.revision`**）；
  - `finalize_failure`：标 `failed`/`cancelled` 并标记未关联的预留视频/海报对象删除。

---

## 6. 前端交互与模块设计

### 6.1 `frontend/src/plugins/drama/canvas/subtitles.ts`（纯函数模块，可全量单测）
- `computeClipTimeRanges(clips, nodes)`：与后端 `ffmpeg.render_timeline` 完全一致的片段起止时间计算（含裁剪与 `fade`/`dissolve` 重叠偏移）。
- `extractUpstreamDialogueForClip(clip, clipIndex, nodes, edges)`：
  1. 优先查直接连入该 `video` 节点的上游 `audio` 节点（取 `audio.text` → `current_result.params.prompt` → `audio` 上游 `text`/`script` 文本）；
  2. 其次沿入边 BFS 查找上游 `script` 节点，或匹配同画布 `script` 节点的 `shots[]`（优先按 `video_prompt` 精确/子串匹配 → 按上游图节点 `params.panel_index` / 文本 `【镜N` 序号匹配 → 兜底按顺序索引匹配），提取非空 `dialogue`；
  3. 自动识别形如 `角色名：台词`（1–12 字符短前缀）填充 `speaker`（或保持原台词可读，见策略：仅将短角色名前缀提取至 `speaker` 并将去掉前缀后的台词写入 `text`，若纯台词无前缀则 `speaker=""`）。
- `generateSubtitlesFromUpstream(clips, nodes, edges, existingAudioTracks?)`：生成按片段时间轴严格对齐、无转场重叠冲突的初始 `CanvasTimelineSubtitle[]`。
- `serializeSrt(subtitles)` / `parseSrt(rawText)`：严格符合 SubRip 标准的导出与容错导入（BOM、CRLF/LF、`,`/`.`, 多行正文、时长合法性、500 条上限）。
- `splitSubtitle(sub)` / `mergeSubtitles(a, b)`：智能中点拆分与相邻合并。
- `findActiveSubtitles(subtitles, globalMs)`：预览播放毫秒匹配。

### 6.2 `CanvasTimelineDock.tsx` 可视化字幕轨与实时预览
- 顶部总览 Tag 显示：`{clips.length} 片段 · {audio_tracks.length} 音轨 · {subtitles.length} 字幕 · 总时长 {formatMs(totalDurationMs)}`。
- 第三行轨道「字幕轨」：
  - 轨道操作栏：`+ 添加`、`台词入轨`、`导入 SRT`、`导出 SRT`；
  - 比例化轨道条：以统一 `pxPerSec` 渲染时间标尺与字幕块，支持指针拖拽左/右边缘句柄调整 `start_ms` / `end_ms`（100ms 吸附），拖动主体平移；
  - 点击字幕块弹出编辑 Popover：正文、说话人、起止秒数、字号、位置（底部/居中/顶部）、颜色与描边色预设（来自 `palette.ts`）、底距 `margin_v`、背景底框不透明度 `bg_opacity`、「应用样式到全部」、拆分、与下一条合并、删除。
- 串联预览弹窗：
  - 升级视频播放器支持 `trim_start_ms` 初始 seek、`trim_end_ms` 自动切下一镜；
  - 实时计算全局播放毫秒 `globalTimeMs`，按每条字幕样式在视频容器内叠加渲染字幕层（居中/顶部/底部、字号随播放器高度等比缩放、文字色/描边/半透明底框与 ASS 一致）。

### 6.3 `CanvasVideoEraseModal.tsx` & 视频节点入口
- 在 `CanvasNodes.tsx`（`VideoCanvasNode` 底部，无论普通视频节点还是分镜引用节点）与 `NodeDetails.tsx`（视频节点操作区）增加「去字幕/水印」按钮；
- 弹窗包含：
  - 帧预览区：内置隐藏/可拖动 `<video>` 时间条（自动回退海报图）+ 叠加交互 `<canvas>` 供指针拖拽绘制 1–8 个矩形框，支持点击选中/删除单个框与一键预设（底部字幕条、右下角水印、右上角水印）；
  - 擦除引擎切换：`本地 FFmpeg 轻量擦除（免费）` vs `第三方擦除模型 API`（支持选用户 `openai_compat` 视频配置或部署级默认接口，未配置时显示清晰指引）；
  - 可选时间段（全程 / 指定起止秒）与输出方式（普通视频节点默认「新增为本节点新版本（保留原历史）」，可选「派生新视频节点」；分镜引用节点锁定「派生新视频节点」）；
  - 提交后经 `useCanvasTasks` 自动追踪进度并在完成后刷新节点（展示新版本，右侧详情历史列表可随时回切原版本）。

---

## 7. 风险点与回滚策略

| 风险点 | 缓解措施 | 回滚策略 |
|---|---|---|
| FFmpeg `delogo` 矩形触碰视频边缘导致报错 | 严格钳制 `[1, w-2] × [1, h-2]` 并单测边界值 `(0,0,1,1)` | 独立方法，可局部修复不影响既有导出 |
| ASS 特殊字符（`{}`、`\N`、`'`、`:`）或滤镜路径导致注入/崩溃 | 严禁用户文案进滤镜参数；`.ass` 用固定文件名 + 路径转义 + 文案转义单测覆盖 | 无数据库结构变更，代码级可逆 |
| 容器缺中文字体或 libass 缺失导致整条导出失败 | 动态探测 CJK 字体 + Dockerfile 补 `fonts-wqy-microhei` + 字幕滤镜致命错时优雅降级无字幕导出 | 降级路径保留既有 M5 成片导出不回退 |
| 单书备份 `drama_canvases.timeline` 打破既有 v22/v20/v19 测试 | 保持 `VERSION=22`，空 `{}` 放行旧版，导入后置回填重映射 `node_id` 并保持 `updated_at` | 可回退 `canvas_transfer.py` 与 `importer.py` 回填逻辑 |
| 前端 `noHardcodedColors.test.ts` 失败 | 所有字幕预设色与默认 Hex 统一放在 `frontend/src/theme/palette.ts` | 单测即时拦截 |
