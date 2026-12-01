# 35. 时间线字幕轨、台词自动入轨与成片字幕烧录（P1）

## Goal

补齐短剧无限创作画布的字幕全链路生产能力：在既有视频/音频时间线剪辑与 MP4 导出基础上，新增结构化字幕轨道、从上游音频/剧本台词一键生成字幕、标准 `.srt` 导入导出、多轨预览实时字幕叠加、FFmpeg `.ass` 安全硬烧录，以及视频节点画面字幕/水印擦除（本地 FFmpeg `delogo` 与第三方擦除模型 API 双实现），实现从分镜台词到带字幕成片的闭环交付。

## Background & Confirmed Facts

- 短剧画布数据库迁移 `0089` 已包含 `drama_canvases.timeline` JSON 列与 `drama_canvas_results.source = 'edited'` 约束，无需新增数据库迁移（`APP_SCHEMA` 保持 `0089`）。
- 后端 `drama.canvas_export` 已支持 `clips`（裁剪/静音/转场）与 `audio_tracks`（偏移/音量/淡入淡出/循环）冻结快照与 `ffmpeg.render_timeline` H.264/AAC MP4 导出。
- 单书备份当前为 v22（`exporter.VERSION = 22`），`.trellis/spec/backend/drama.md` 已将 v22 定义为包含画布 `timeline`，实际 `canvas_transfer.py` 此前暂将 `timeline` 置于 `exclude`；导入时 `drama_canvas_nodes` UUID 会重新生成，故恢复 `timeline` 需在节点插入后回填并重映射 `node_id`。
- 本机与 Debian bookworm 镜像的 FFmpeg 均支持 `subtitles`（libass）与 `delogo` 滤镜；前端存在 `noHardcodedColors.test.ts` 守卫，所有颜色预设须集中定义在 `frontend/src/theme/palette.ts`。

## Requirements

### R1. 时间线字幕契约、导出校验与单书备份（v22+）
1. 扩展 `DramaCanvas.timeline` JSON 结构、`OpSetTimeline` 与 `CanvasExportCreate` / `CanvasExportTaskRequest`，新增可选 `subtitles` 轨道数组（最多 500 条）：
   - 每条字幕包含：`id`（1–64 字符）、`text`（去首尾空白后 1–1000 字符，支持多行）、`start_ms`（`0..3_600_000`）、`end_ms`（`> start_ms` 且 `<= 3_600_000`）、`speaker`（0–64 字符，默认 `""`）；
   - 样式字段（均有默认值）：`font_size`（`12..96`，默认 `24`）、`color`（`#RRGGBB`，默认 `#FFFFFF`）、`outline_color`（`#RRGGBB`，默认 `#000000`）、`position`（`bottom | middle | top`，默认 `bottom`）、`margin_v`（`0..360`，默认 `36`）、`bg_opacity`（`0.0..1.0`，默认 `0.0`）。
2. `POST /canvases/{cid}/ops` 的 `set_timeline` 与 `POST /canvases/{cid}/exports` 复用统一校验契约；发起导出时若请求体省略 `subtitles`，自动继承已保存的 `canvas.timeline.subtitles` 并冻结到 `DramaCanvasExport.params`。
3. 单书备份（v22+）导出并验证 `drama_canvases.timeline` 中的文本字幕与轨道配置；导入时完整保留 `subtitles`，并重映射 `clips`/`audio_tracks` 中的节点 UUID（兼容导入不含 `timeline` 字段或 `timeline={}` 的旧备份，拒绝旧版 `version < 22` 夹带非空 `timeline` 与非法字幕结构）。

### R2. 可视化字幕轨编辑与多轨预览实时叠加
1. 在 `CanvasTimelineDock.tsx` 视频轨、音频轨下方新增可视化「字幕轨」，按时间轴比例展示每条字幕起止区间、说话人标签与正文摘录。
2. 支持字幕条完整编辑能力：新增、编辑正文/说话人/时间与全部 6 项样式（含一键将当前样式应用到全部字幕）、按中点拆分、与下一条合并、删除，以及通过指针拖拽左右边缘句柄调节 `start_ms` / `end_ms`（或拖动主体整体平移），全部走 `onChangeTimeline`（支持撤销/重做与自动防抖保存）。
3. 升级多轨顺序预览弹窗：支持遵循片段 `trim_start_ms` / `trim_end_ms` 与转场偏移计算全局播放时间，并在视频画面上按每条字幕自身的 `position`、`font_size`、`color`、`outline_color`、`margin_v`、`bg_opacity` 实时叠加渲染字幕。

### R3. 上游台词一键入轨与标准 `.srt` 导入导出
1. 在字幕轨提供「从上游台词一键生成字幕」操作：
   - 若时间线尚无视频片段但画布存在就绪视频，可一并按拓扑顺序收集视频入轨；
   - 按各入轨视频片段在成片时间轴上的精确起止时间（计入裁剪与 `fade`/`dissolve` 转场偏移），自动拉取关联上游 `audio` 节点台词（优先）或上游/画布对应 `script` 拆镜 `dialogue` 填充初始字幕条，并自动避免相邻字幕在转场重叠区冲突。
2. 支持标准 `.srt` 文件导出（UTF-8、`HH:MM:SS,mmm --> HH:MM:SS,mmm`、1-based 序号、按起始时间排序，可被外部播放器如 VLC/IINA/PotPlayer 正确加载）与 `.srt` 文件导入（兼容 BOM、CRLF/LF、逗号或点号毫秒分隔、多行字幕与错误提示）。

### R4. 后端 FFmpeg ASS 生成、成片硬烧录与容器降级
1. 在 `backend/app/media/ffmpeg.py` 新增 `TimelineSubtitleSpec` 与纯函数 `build_ass_document(...)`：
   - 按 `PlayResX=width`、`PlayResY=height` 与比例缩放输出 `[V4+ Styles]`（按唯一样式去重，映射 `#RRGGBB` 到 ASS `&HAABBGGRR`、映射 `position` 到 Alignment `2/5/8`、映射 `bg_opacity` 到半透明底框或描边模式）；
   - 严格转义用户字幕文案（清除控制字符、防止 `{...}` ASS 覆写标签注入与非法反斜杠控制符、将真实换行转为 `\N`），**严禁将任何用户文案直接拼接进 FFmpeg `filter_complex` 或 `-vf` 参数表达式**。
2. 扩展 `ffmpeg.render_timeline(..., subtitles=())`：将 `.ass` 写入受控临时目录固定文件名 `subtitles.ass`，在视频转场链末（单段、concat 或 `xfade` 链末）挂载 `subtitles` 滤镜硬烧录进 H.264/AAC MP4 成片。
3. 容器中文字体兼容与优雅降级：动态探测可用 CJK 字体（`fc-list :lang=zh` 优先匹配常用中文字体，缺省回退 `Sans`）；在 `Dockerfile` 补充轻量中文字体包；若运行环境确实缺少 `subtitles`/libass 或 fontconfig 报致命错，降级为无烧录完成视频导出并记录清晰告警，绝不遗留临时目录。

### R5. 视频节点「字幕 / 水印擦除」双引擎
1. 在画布视频节点（卡片底部与右侧详情面板）新增「去字幕/水印」操作入口，打开交互式擦除弹窗 `CanvasVideoEraseModal.tsx`：
   - 支持在视频任意时刻画面（可拖动时间进度实时抽帧预览，回退海报图）上框选 1 至 8 个矩形擦除区域（支持快捷预设如底部字幕区/角落水印、移除框选、查看生成的二值蒙版预览与可选生效时间段）；
   - 支持切换两种擦除引擎：`ffmpeg_delogo`（本地 FFmpeg 轻量擦除，免费、不消耗 AI 模型）与 `external_api`（第三方视频擦除模型 API，支持选用个人 `openai_compat` 视频配置或部署级 `VIDEO_ERASE_API_URL`）。
2. 后端新增 `POST /api/v1/plugins/drama/canvases/{cid}/nodes/{nid}/erase-video`（返回 202 `TaskOut`）与 `GET /api/v1/plugins/drama/canvases/{cid}/video-erase/capabilities`，注册后台任务处理器 `drama.canvas_video_erase`：
   - 本地 `ffmpeg_delogo` 沿用 `non_ai_admission = True`（只需 `content.edit` 权限，无模型配置也可用），自动将矩形像素钳制在 `[1, width-2] × [1, height-2]` 安全边界，支持多区域串联 `delogo` 与 `enable='between(t,...)'` 时间窗，保留原音轨，输出 H.264/AAC MP4 与新海报帧；
   - 第三方 `external_api` 通过独立抽象 `VideoEraseProvider` / `HttpVideoEraseProvider` 调用外部擦除接口（发送视频 + 像素对齐二值蒙版 PNG + 区域元数据，兼容同步返回视频流/URL 及异步轮询任务），严格执行 `ensure_endpoint_allowed` SSRF 防护、禁止重定向、不向第三方 CDN 泄漏鉴权头，使用用户 `AIConfig` 时严格校验证件与 `ai.use` / 协作者授权；
   - 普通视频节点产出新的独立 `DramaCanvasResult(kind="video", source="edited")` 并设为当前展示结果，完整保留原视频历史版本（可随时切换回退）；只读分镜引用节点自动派生新视频节点并保存擦除结果。
3. 节点忙碌保护（`require_nodes_idle`）与前端任务追踪（`taskState.ts`、`useCanvasTasks.ts`）全面纳入 `drama.canvas_video_erase`，确保擦除进行中不可删除节点、刷新页面自动恢复进度、查看者不可触发。

## Non-Functional & Security Constraints

- **命令与滤镜安全**：所有 FFmpeg 调用仅使用参数列表，`-protocol_whitelist file,pipe` 保持生效；ASS 文件名由服务端临时目录固定生成，禁止用户可控字符串直接拼入 `filter_complex`。
- **SSRF 与密钥保护**：外部视频擦除端点必须经 `ensure_endpoint_allowed` 校验（尊重 `ALLOW_PRIVATE_AI_ENDPOINTS`）、`follow_redirects=False`、`trust_env=False`，错误信息与日志绝不泄露 API Key 或签名外链。
- **权限与并发**：只读查看者仅可查看字幕轨、预览叠加字幕及导出 `.srt`，不可编辑字幕或发起导出/擦除；协作撤权或插件停用后，进行中的导出/擦除任务在写门禁中止并清理未关联媒体。
- **主题守卫与包体积**：前端严格遵守 `noHardcodedColors.test.ts`；新增弹窗按既有画布模块懒加载，不污染主应用包体积。
- **文档同步**：交付完成须同步 `.trellis/spec/backend/drama.md`、`.trellis/spec/backend/media-storage.md`、`README.md` 与 `TODOS.md`。

## Out of Scope

- 不新增独立数据库表或 Alembic 迁移（复用 `drama_canvases.timeline` 与 `drama_canvas_results`）。
- 不接入语音识别（ASR）自动听译时间戳（属于后续独立能力，本期聚焦上游配音/脚本文案入轨与手动/SRT 精调）。
- 不在本期新增第 38 项智能体时间线工具（`drama_canvas_set_timeline` / `drama_canvas_export` 将在 #38 单独落地）。

## Acceptance Criteria

- [ ] **契约与备份**：`OpSetTimeline` 与 `CanvasExportCreate` 校验并持久化完整 `subtitles` 轨道及 6 项样式字段；单书备份 v22 导出后重新导入到新作品，画布 `subtitles` 与重映射后的时间线完整保留，且旧版 v19/v20/v21/无 timeline 的 v22 备份均可正常导入。
- [ ] **台词入轨与 SRT**：对 3 个带上游 `audio`（或 `script` 拆镜 `dialogue`）的视频节点执行一键生成时间线与字幕轨，生成与裁剪/转场偏移精确对齐的 3 条字幕；导出的 `.srt` 格式符合 SubRip 规范且重新导入后时间与多行正文无损还原。
- [ ] **可视化编辑与实时预览**：在 `CanvasTimelineDock.tsx` 可新增、编辑文案/说话人/样式（如将第 2 条设为底部居中大字号）、拆分、合并、删除字幕条，以及拖动左右边缘调节起止时间；多轨预览弹窗播放时按全局时间与样式实时叠加显示对应字幕。
- [ ] **FFmpeg ASS 硬烧录与降级**：真实 FFmpeg 渲染含转场 + 音轨 + 中文/多样式/含特殊字符字幕的成片 MP4，校验输出可播放、时长与转场对齐、画面字幕像素实际烧录生效且 `.ass` 临时目录完全清理；模拟无 `subtitles` 滤镜或字体异常时优雅降级而不遗留临时文件。
- [ ] **视频字幕/水印擦除**：在视频节点打开擦除弹窗，框选区域并执行本地 `ffmpeg_delogo` 与模拟第三方 `external_api` 擦除，均产出独立新视频 `DramaCanvasResult(source="edited")` 且保留原历史版本可回切；测试覆盖边缘框选钳制、SSRF 拦截、节点忙碌防删与查看者拒访。
- [ ] **质量门禁**：后端 `ruff check .` 与相关 + 全量 `pytest` 通过；前端 `npm run lint`、`npm run build`、`npm test`（含 `noHardcodedColors.test.ts`）全部通过。
