# 41. AI 音乐与环境音效生成与音频计价 —— 代码库与外部厂商调研

## 1. 代码库现状核实

### 1.1 模型配置与音频 Provider
- `backend/app/schemas/ai_config.py#L7-L53`：
  - 当前 `ModelType = Literal["text", "image", "embedding", "video", "audio", "lip_sync"]`。
  - 当前 `AUDIO_PROVIDERS = frozenset({"openai_compat", "minimax"})`。
- `backend/app/ai/providers/base.py#L66-L78`, `#L133-L137`：
  - 当前仅定义 `AudioOptions(voice, speed, emotion, response_format)`、`GeneratedAudio(data, mime_type)` 与 `LLMProvider.synthesize_speech(...)`。
- `backend/app/ai/providers/audio_tts.py#L25-L106`：`MiniMaxAudioProvider` 实现 `POST {base}/v1/t2a_v2`（JSON 响应 `data.audio` hex 解码），接入 `model_client_event_hooks` 与 `model_attempt()`。
- `backend/app/ai/providers/openai_compat.py#L348-L381`：`OpenAICompatProvider.synthesize_speech` 调用 `POST {base}/audio/speech`。
- `backend/app/services/ai_config_service.py#L376-L377`, `#L438-L454`：`_test_audio_config` 当前无条件调用 `provider.synthesize_speech("连通性测试", model)`；若音频配置是纯 BGM 或 SFX 模型（如 MiniMax `music-2.0` 或 ElevenLabs `eleven_text_to_sound_v2`），调用 TTS 接口会直接失败。
- 出站代理链：
  - `backend/app/services/ai_dispatch.py#L733-L737`（`_GuardedProvider.synthesize_speech`）
  - `backend/app/services/collaboration_ai_guard.py#L229-L240`（协作围栏校验 `model_type == "audio"`）
  - `backend/app/services/ai_usage_recording.py#L273-L277`（`_MeteredProvider.synthesize_speech`）

### 1.2 音频计价与用量计量
- `backend/app/models/ai_usage.py`：
  - `AiUsageCall.model_type` 约束已包含 `'audio'`（`#L125`）。
  - `AiModelPrice.rate_shape` 尚未包含 `'audio'`（`#L49-L59`）。
  - 当前计量字段仅有 `input_tokens`、`cached_input_tokens`、`output_tokens`、`image_count`、`video_seconds` 及对应单价列；尚无音频字符数/秒数/次数的计量列与单价列（需新增迁移 `0096` 并同步 `sqlite_restore.py`）。
- `backend/app/services/ai_usage_storage.py`：
  - `_price_measurement` 对 `model_type == "audio"` 硬编码返回 `(None, "missing_price")`（`#L273-L274`）。
  - `_validate_rates` 拒绝 `model_type == "audio"`（`#L319-L334`）。
- `backend/app/services/ai_media_billing.py`：
  - 当前仅支持 `image`、`video`、`lip_sync` 的预算预检，尚未覆盖 `audio`。
- 前端计价与用量展示：
  - `frontend/src/pages/AIConfigPage.tsx#L382` 隐藏了 `r.model_type === 'audio'` 的「设置单价」按钮。
  - `frontend/src/components/aiUsage/UsagePriceModal.tsx#L28` 为 `audio: []`。
  - `frontend/src/components/aiUsage/UsageLedgerViews.tsx#L49` 硬编码 `if (row.model_type === 'audio') return <span>音频配音</span>`。

### 1.3 短剧无限画布音频节点、模型偏好、时间线与备份
- 模型偏好：`DramaCanvasModelPreference`（`backend/app/plugins/drama/canvas_models.py#L277-L287`）与 `CanvasModelBar.tsx` 共有 5 个槽位（`text`、`image`、`video`、`audio`、`lip_sync`）。
- 节点参数校验：`backend/app/plugins/drama/canvas_schemas.py#L234-L339`
  - `audio` 节点当前仅允许 `{"ai_config_id", "voice", "speed", "emotion"}`。
  - 注意现有 `CanvasNodeSettings.duration_seconds` 绑定了视频分镜上限（`DRAMA_HARD_LIMITS.shot_duration_min_seconds..shot_duration_max_seconds`），而 BGM（如 10–180s）与 SFX（如 0.5–30s）的时长范围与视频分镜不同，需区分按节点类型/模式校验。
- 音频执行与波形提取：`backend/app/plugins/drama/canvas_handler.py#L655-L666`, `#L958-L982`, `#L1071-L1134`
  - 已支持 `ffmpeg.probe_audio_duration` 与 32 柱 `ffmpeg.extract_audio_waveform`，并落盘 `MediaObject(kind="audio")` + `DramaCanvasResult(kind="audio", duration_ms=...)`。
- 过期指纹：`backend/app/plugins/drama/services/canvas_fingerprint.py#L13-L23`（`_STALE_RELEVANT_SETTINGS` 需纳入新增音频模式与生成参数）。
- 时间线混流与自动编排：
  - `TimelineAudioTrackIn`（`canvas_schemas.py#L652-L660`）与 `CanvasTimelineDock.tsx#L1124-L1244` 已原生支持 `track_type: "voiceover" | "bgm" | "sfx"`、`offset_ms`、`volume`、`fade_in_ms`、`fade_out_ms`、`loop` 及 FFmpeg 多轨混音导出。
  - `canvas_timeline.py#L286-L371`（`collect_connected_audio_tracks`）与 `#L487-L533`（`_extract_upstream_dialogue_for_clip`）当前未区分 `audio_mode`，后续需确保 `bgm`/`sfx` 节点默认映射到对应 `track_type` 且不污染台词字幕提取。
- 前端节点 UI：
  - `CanvasAudioNode.tsx` 已实现 32 柱波形拖动试听、播放/暂停、音频批注打点、上传与运行取消；尚未提供模式切换、风格标签/时长/纯音乐控制及「一键添加到时间线 BGM/SFX 轨」操作。
  - `NodeDetails.tsx#L803-L866` 已为普通节点（含 `audio`）提供单节点 `ai_config_id` 下拉覆写、刷新与跳转 `/settings/ai`。
- 备份版本：`backend/app/services/project_transfer/exporter.py#L37-L39` 当前为 `VERSION = 26`、`APP_SCHEMA = "0095"`；若新增音频节点 settings 字段或数据库迁移 `0096`，需同步升级单书备份至 `VERSION = 27` / `APP_SCHEMA = "0096"` 并拒绝旧版本夹带新字段。

---

## 2. 外部厂商官方 API 协议核实

### 2.1 MiniMax Music Generation API (`POST /v1/music_generation`)
- **鉴权**：`Authorization: Bearer <API_KEY>`，默认域名 `https://api.minimax.io`（支持 `base_url` 代理覆盖）。
- **核心参数**：
  - `model`：如 `music-2.0`、`minimax-music-v3.0`
  - `prompt`：风格/情绪/乐器/节奏描述（0–2000 字符；纯音乐或 `lyrics_optimizer: true` 时必填）
  - `lyrics`：歌词（含 `[Intro]`/`[Verse]`/`[Chorus]` 等段落标签，最多 3500 字符）
  - `is_instrumental`：`boolean`（纯音乐开关）
  - `lyrics_optimizer`：`boolean`（非纯音乐且未填歌词时自动生成歌词）
  - `audio_setting`：`{sample_rate, bitrate, format}`
  - `output_format`：`"hex"`（同步返回 hex 音频，避免外链二次下载与 SSRF 风险）或 `"url"`
- **响应结构**：`{base_resp: {status_code, status_msg}, data: {audio, status}, extra_info: {music_duration(ms), music_sample_rate, music_channel, bitrate, music_size}}`（同步返回，与 MiniMax T2A v2 风格一致）。

### 2.2 ElevenLabs Audio APIs (`https://api.elevenlabs.io`)
- **鉴权**：`xi-api-key: <API_KEY>`（支持 `base_url` 代理覆盖）。
- **统一输出格式参数**：三个生成端点均将 `output_format` 作为 **URL query parameter** 传递（如 `mp3_44100_128` 对应 MP3；请求 WAV 时需映射 `pcm_44100` 并在本地封装标准 RIFF WAV 头，严禁仅修改 MIME）。
- **Sound Effects（SFX）**：`POST /v1/sound-generation?output_format=...`
  - Body 参数：`text`（必填）、`duration_seconds`（可选 `0.5–30.0`）、`prompt_influence`（可选 `0.0–1.0`，默认 `0.3`）、`loop`（可选 `bool`）、`model_id`（如 `eleven_text_to_sound_v2` / `eleven_text_to_sound_v3`）。
  - 响应：直接返回音频二进制字节流。
- **Music（BGM）**：`POST /v1/music?output_format=...`
  - Body 参数：`prompt`、`music_length_ms`（可选 `3000–600000`）、`force_instrumental`（`bool`）、`model_id`（如 `music_v2`）。
  - 响应：直接返回音频二进制字节流。
- **TTS**：`POST /v1/text-to-speech/{voice_id}?output_format=...`
  - Body 参数：`text`、`model_id`、`voice_settings`；响应直接返回音频二进制字节流。
- **Models（零扣费鉴权与目录）**：`GET /v1/models`（返回可用模型列表，用于配置页「获取模型」与零扣费连通测试）。

### 2.3 OpenAI 兼容网关 (`openai_compat`)
- TTS：已有 `POST {base}/audio/speech`（兼容 OpenAI Speech API）。
- Music / SFX：OpenAI 官方暂无标准音乐/音效端点；兼容网关约定需明确（如 `POST {base}/audio/music` 与 `POST {base}/audio/sound-effects`，接受统一 JSON 参数并支持返回二进制音频流或 JSON `data.audio` / `audio_base64`）。
