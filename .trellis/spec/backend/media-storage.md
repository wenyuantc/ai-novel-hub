# 媒体文件存储

## 1. 适用范围

短剧等功能产生的库外图片、视频、PCM WAV 参考音频及图片缩略图、视频海报使用媒体服务。业务记录保存对象 UUID。作品封面、设定缩略图和小说模板图继续走各自现有的数据库接口。

## 2. 写入与读取

`app.media.service.store(db, *, owner_id, scope, kind, mime, source, max_bytes, project_id=None, plugin_id=None, origin="upload")` 接收异步字节流。作品媒体使用 `scope="project"` 并传所属作品，个人媒体使用 `scope="user"`。调用方先检查业务写权限，给媒体服务提供独立会话。服务会提交配额预留与文件发布。原件和图片缩略图均计入占用。服务用短事务锁定用户及设置行，确认预留后释放锁，再写文件。独立会话成功返回后，如果调用方的业务记录保存失败，应调用 `mark_deleted` 标记本次产生的对象。

`store_derived(db, parent, variant, mime, data)` 支持视频的 `poster`。图片写入时自动生成最长边 400 像素的 WebP `thumb`。需要独立归属的副本时使用 `copy`，让新对象在当前生效位置获得独立存储键。

`GET /api/v1/media/{object_id}` 接受 `variant=thumb|poster` 和 `download=1`。普通读取检查当前登录态、个人归属或作品的 `content.read`，以及对象所属插件的启用状态。派生 UUID 也受原件约束。响应发送 `private, no-store`，后续请求重新检查权限。

## 3. 管理、部署与备份

`GET /api/v1/admin/media-storage` 返回位置列表、空间占用、卷报告和设置修订号。`POST /test` 在此前缀下测试读写删。`PATCH` 提交当前 `revision`，可带 `default_quota_bytes` 和 `location`。保存新位置需要探针成功，旧位置的已有文件按原地址读取。S3 密钥加密保存。相同端点省略密钥可沿用，切换端点须重填。

默认本地卷使用 `MEDIA_DIR`，默认每用户 5 GiB。迁移 `0081` 包含存储位置、单行设置、文件元数据、卷报告四表。本地文件记录写入卷的标识。簇内各实例读写同一目录（含 `.volume-id`）或同一对象桶。单书备份排除 `media_objects`；整库恢复需要同一时间点的媒体文件和数据库。

`signing.external_url(db, obj, *, expires=3600)` 签发单文件外链，有效期 1 秒至 7 天。本地模式使用 `PUBLIC_BASE_URL` 和带到期时间的 HMAC，缺少公网地址时返回 `None`。S3 使用预签名 GET，签发后由对象存储校验到期时间；应用关闭插件不会提前撤销已签发的 S3 链接。业务调用方在签发前核实使用者能访问该素材。

## 4. 验证与错误

| 情况 | 可观察结果 |
| --- | --- |
| 未登录、无作品访问权、插件关闭、对象未就绪 | 普通读取返回 404 |
| 有效单段字节请求 | 206，带 Content-Range、Content-Length、Accept-Ranges |
| 不可满足的字节范围 | 416，Content-Range 给出对象总长度 |
| 本地卷标识与写入卷不符 | 503，错误码 media_unavailable_on_instance |
| 配额不足 | 拒绝写入，错误码 media_quota_exceeded |
| 管理员以旧修订号保存 | 409，重新读取设置后处理草稿 |
| 签名错误或已过期 | 本地外链返回 404 |

## 5. 文件生命周期

作品进回收站时保留原件和派生文件。业务删除在业务事务内标记，提交后可立即触发清理。定期清理还检查过期的 pending 预留、用户已删除的文件、所属作品已不存在的作品媒体。清理者在短事务中领取十分钟租约，在事务外删除底层文件，再核对领取令牌并删除元数据。底层删除失败时保留记录供重试。卷不匹配的进程不能替原卷确认删除成功。

## 6. 验证入口

后端的 `tests/test_media_backends.py` 共用本地与 S3 契约，覆盖整读、范围读取、复制、超限中止和幂等删除。`test_media_service.py`、`test_media_cleanup.py` 检查元数据与实际文件。`test_media_api.py` 检查权限、外链及范围响应。`test_media_admin_api.py` 验证设置切换、密钥投影、并发修订与审计。`test_media_storage_migration.py` 检查迁移与整库恢复。

## 7. 业务接入示例

已有文件须按其 `location_id` 读取。若按全站当前设置拼接磁盘路径，管理员切换到 S3 后，原本在磁盘上的文件便无法打开。读取既有文件时使用媒体 UUID，界面使用 `MediaImage` 或 `MediaVideo`；存回一份独立素材时使用 `service.copy`。

## 8. FFmpeg 处理

核心 `app.media.ffmpeg` 提供 `probe_duration(path, *, settings=None) -> int`（毫秒）、`extract_poster(path, out, at=0.5, *, settings=None)` 和 `concat(inputs, out, *, width, height, settings=None)`。调用方传当前 `ctx.settings`，确保测试覆盖和 `backend/.env` 的 `FFMPEG_BIN`／`FFPROBE_BIN` 生效；留空时从 PATH 查找。两份 Compose 透传配置，Docker 运行镜像内置程序。

子进程用参数列表而非 shell；下载来的文件解码仅允许 `file,pipe` 协议。标准输出和错误保留有界尾部，向用户返回安全的处理失败或缺安装提示。超时及取消必须终止、必要时杀死并回收子进程，不能留编码器后台运行。`temporary_directory` 的清理也须在取消时完成。

`concat` 接受 1 至 200 段、偶数且不超过 3840 的尺寸。每段分别归一化尺寸、30fps、像素比例和音轨，无音轨补静音，再按受控数字文件清单拼接；输出 H.264／AAC、`+faststart`。媒体后端不参与本地路径推导：先 `open_range` 读文件，再把输出 `store` 回媒体存储。

验证入口 `test_media_ffmpeg.py`：两段不同分辨率／帧率、其中一段无音轨，断言成片实际总时长、尺寸、音轨和海报；缺程序、取消、超时及 `.env` 配置均有回归。容器验证须实际调用这些函数，单独看到 `ffmpeg -version` 不足以证明 H.264／AAC 能工作。

前端 `MediaVideo` 使用原生控件、`preload="metadata"`、显式整数宽高，`loading="lazy"` 作渐进增强。`posterObjectId=string` 使用独立海报 UUID，`null` 不请求海报，省略仍兼容原视频 `variant=poster`；成片无海报时传 `null`，避免发起不存在的派生请求。

## 9. 时间线 ASS 烧录与视频擦除

### 1. 范围与触发

画布导出有字幕时硬烧录；视频节点擦除产生独立视频及海报。权限、备份及任务契约见[短剧字幕与擦除](./drama.md#场景时间线字幕与视频擦除)。

### 2. 签名

- `build_ass_document(subtitles, *, width, height, font_family="Sans") -> str` 使用 `TimelineSubtitleSpec`。
- `render_timeline(clips, audio_tracks, out, *, width, height, fps=30, subtitles=(), subtitle_burn_warnings=None, settings=None) -> int` 继续返回总时长毫秒；降级信息追加到调用者的可变告警列表。
- `video_region_pixels(width, height, regions)` 供本地滤镜、第三方区域元数据和二值蒙版共用像素算法。
- `erase_video_regions(source, out, regions, *, start_ms=None, end_ms=None, settings=None) -> int`。
- `HttpVideoEraseProvider(api_key, base_url, model="", timeout=300.0, *, allow_private=False, deployment_endpoint=False).erase(source, out, regions, *, width, height, mask_data_url=None, start_ms=None, end_ms=None, settings=None) -> int`。

### 3. 处理与出站契约

ASS 按输出尺寸写 `PlayResX/Y`、去重六项样式、转换 `#RRGGBB` 至 ASS BGR／透明度并映射顶部／居中／底部。用户花括号转全角，原始反斜杠以零宽空格隔断，只有真实换行生成 `\N`；控制字符清理。用户文案不能进入 `-vf`／`filter_complex`。受控临时目录仅写固定 `subtitles.ass`，路径做双层滤镜转义，在单段、concat 或 xfade 视频链末烧录，后续混音复制已烧录视频流。

`_resolve_subtitle_font` 缓存 `fc-list :lang=zh family` 的中文字体探测，优先 Noto／文泉驿等，探测失败回退 Sans。Docker runtime 安装 `fontconfig fonts-wqy-microhei`。仅字幕运行环境故障可重试无字幕步骤，并记录安全告警；常规编码错误、超时和取消透传。临时目录始终清理，子进程超时／取消均终止并回收。

`delogo` 矩形保留一像素插值边界，支持全幅 `(0,0,1,1)`，最小宽高 2 像素，多区域串联，可附 `enable='between(t,...)'`。输出 H.264 MP4；原 AAC 音轨复制，其他音轨转 AAC，无音轨也可处理。源文件与结果路径必须独立。

第三方擦除 multipart 上传视频、像素对齐黑白 PNG（白为擦除区）与 regions，可选时间窗；兼容同步视频流、JSON URL／Base64 及异步轮询。个人根地址补 `/v1/videos/erase`，`/v1` 补 `/videos/erase`，完整路径原样使用；部署地址传 `deployment_endpoint=True`。环境配置为 `VIDEO_ERASE_API_URL`、不进入 repr 的 `VIDEO_ERASE_API_KEY`、`VIDEO_ERASE_API_TIMEOUT_SECONDS=300`（`0 < 值 <= 3600`）。

所有出站执行 `ensure_endpoint_allowed`，私网开关仅放行已配置接口和同源轮询，结果下载仍受 SSRF 检查；`follow_redirects=False`、`trust_env=False`。CDN 下载不附 Authorization，异源轮询也不附配置密钥。HTTPX INFO 和 httpcore DEBUG 含敏感地址／头，provider 以当前操作 ContextVar 限定日志过滤，并在所有出口恢复，其他并行任务日志保留。错误不透传厂商正文、RequestError 或签名链接。

输入／结果上限 200 MiB，流式计数不能只信 Content-Length。先落随机 `.part`，魔数 `_sniff` 必须是 MP4／WebM，再探测真实时长，成功才原子替换输出；失败／超时／取消都移除 `.part` 并关闭 HTTP 流。

### 4. 校验与错误矩阵

| 条件 | 行为 |
| --- | --- |
| 非法字幕颜色／区域或时间窗、输入输出同路径 | 明确拒绝 |
| 没有中文字体 | Sans 回退并记录安装提示 |
| 缺 libass／subtitles 或 fontconfig 致命错 | 无字幕完成并传回告警 |
| 字幕阶段之外的编码失败／取消 | 不吞掉错误或取消，不遗留临时进程／文件 |
| 内网下载、重定向、伪视频、超限 | 安全失败并清理，不能发布为媒体对象 |

### 5. 正常、基本与异常示例

正常：三段视频含混音和不同样式中文字幕，经 xfade 后烧录。基本：边缘全幅矩形经钳制可运行本地擦除。异常：服务返回签名 CDN 链接时仅受限下载，不能带原 Authorization 或把链接写入日志。

### 6. 必需测试

`test_drama_canvas_subtitles_and_erase.py` 验证 ASS 样式／注入安全、真实像素与音轨、复杂路径、降级和取消清理、蒙版像素对齐、全幅及局部时间窗、第三方四种返回协议、SSRF／重定向／密钥和 INFO 日志脱敏。保留 `test_media_ffmpeg.py` 原有进程清理回归。

### 7. 错误写法与正确方式

错误：全局禁用 HTTPX 日志、给 CDN 复制默认鉴权头、信任 MIME 后直接关联结果、字幕不可用时吞掉所有编码异常。正确：仅过滤当前擦除上下文；下载显式不带鉴权；魔数与真实时长双校验；仅环境故障走字幕降级。

## 10. 有声书纯音频拼接、M4B 章节书签与对齐字幕（`0101`）

- **签名**：`app.media.ffmpeg` 新增 `escape_ffmetadata`、`build_ffmetadata`、`build_srt_subtitles`、`build_lrc_subtitles`、`probe_audiobook_metadata` 与 `render_audiobook(chapters_audio, out_path, *, book_title, output_format: Literal["mp3", "m4b"], sentence_pause_ms=220, paragraph_pause_ms=480, chapter_pause_ms=1000, settings=None) -> AudiobookRenderResult`。
- **纯音频管线与零漂移时间轴**：不经 H.264 视频管线；在 `temporary_directory` 内将各句段解码为 `44100 Hz` 单声道 `pcm_s16le` WAV，并按句间/段间/章间精确采样帧生成静音 WAV，以受控数字文件名写入 `concat` 清单（用户输入永不进入路径或 shell）。以解码后的实际 PCM 采样总数累加计算每句起止与章节 `[CHAPTER]` 毫秒边界，避免长书逐句取整漂移。
- **编码与元数据安全**：`mp3` 优先探测 `libmp3lame`（支持可用 MP3 编码器回退或清晰 `FfmpegError`）；`m4b` 写入转义 `\=;#` 与换行后的 `;FFMETADATA1` 受控临时文件（并以空行与 `-metadata:c:i` 防旧版 FFmpeg 将反斜杠结尾章名误判为续行），使用 `-c:a aac -b:a 96k -movflags +faststart -brand "M4B " -f mp4` 以兼容媒体魔数识别。导出完成后经 `probe_audiobook_metadata`（256 KiB 有界 stdout 读取）复核音轨、时长误差及 M4B 全部章节书签标题与起止毫秒。
- **媒体下载与回收**：`api/v1/media.py` 对 `source == "reader.audiobook_export"` 且 `download=1` 附加 `.m4b` / `.mp3` 文件名。导出失败、取消、终态校验失败或用户删除导出记录时，均在事务内调用 `cleanup.mark_deleted` 释放用户媒体配额。
- **验证**：`tests/test_reader_cloud_tts_audiobook.py`（命令构造、编码器探测/回退、真实 `ffmpeg`/`ffprobe` 单章 MP3 与多章 M4B 章节书签含特殊字符与反斜杠结尾章名、SRT/LRC 时间码单调对齐及终态失败媒体回收）。
