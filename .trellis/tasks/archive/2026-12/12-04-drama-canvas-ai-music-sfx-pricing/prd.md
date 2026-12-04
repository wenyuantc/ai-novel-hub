# AI 音乐与环境音效生成（Text-to-Music / Text-to-SFX）与音频计价

## Goal

为短剧无限创作画布补齐 AI 背景配乐（Text-to-Music / `bgm`）与环境动作音效（Text-to-SFX / `sfx`）生成能力，并完善 `audio` 模型在全站的计价配置、毫秒级用量计量与预算预检闭环，使创作者可在同一画布内完成「配音 / 配乐 / 音效生成 → 32 柱波形试听 → 一键入轨时间线 BGM/SFX 轨混音导出」，同时在个人、作品与全站账单中精确核算音频费用。

## Background & Confirmed Constraints

- **现有模型配置与音频出站链路**：`AIConfig.model_type` 支持 `('text','image','embedding','video','audio','lip_sync')`，当前 `AUDIO_PROVIDERS = {"openai_compat", "minimax"}`（[ai_config.py](backend/app/schemas/ai_config.py#L7-L53)）。`LLMProvider.synthesize_speech` 仅实现了 OpenAI 兼容 `/audio/speech`（[openai_compat.py](backend/app/ai/providers/openai_compat.py#L348-L381)）与 MiniMax `/v1/t2a_v2`（[audio_tts.py](backend/app/ai/providers/audio_tts.py#L25-L106)，其中第 79 行存在 `model_client_event_hooks(current_dispatch_hooks())` 传参缺陷，真实签名为零参 [dispatch_hooks.py](backend/app/ai/providers/dispatch_hooks.py#L100)）。音频同步流经 `ai_dispatch`（含可信 provider 表 [ai_dispatch.py](backend/app/services/ai_dispatch.py#L121-L133)）、`collaboration_ai_guard`（含 `_PROVIDER_TYPES` 与 `_BoundModelProvider` [collaboration_ai_guard.py](backend/app/services/collaboration_ai_guard.py#L66-L71)）与 `ai_usage_recording`。`ai_config_service._test_audio_config` 当前无条件发起 TTS 语音合成（[ai_config_service.py](backend/app/services/ai_config_service.py#L438-L454)）。
- **现有音频计价缺口**：`AiUsageCall.model_type` 已允许 `'audio'`，但 `AiModelPrice.rate_shape`、`ai_usage_storage._validate_rates` 均拒绝 `'audio'`，`_price_measurement` 对 `'audio'` 硬编码返回 `missing_price`（[ai_usage.py](backend/app/models/ai_usage.py#L45-L84), [ai_usage_storage.py](backend/app/services/ai_usage_storage.py#L273-L274)）；前端 [AIConfigPage.tsx](frontend/src/pages/AIConfigPage.tsx#L382) 隐藏音频「设置单价」入口，[UsagePriceModal.tsx](frontend/src/components/aiUsage/UsagePriceModal.tsx#L28) 留空，[UsageLedgerViews.tsx](frontend/src/components/aiUsage/UsageLedgerViews.tsx#L49) 仅展示静态「音频配音」。
- **现有画布音频节点、模型偏好、时间线与对口型交互**：
  - `DramaCanvasNode(type="audio")` 仅允许 `settings` 键 `{"ai_config_id", "voice", "speed", "emotion"}`（[canvas_schemas.py](backend/app/plugins/drama/canvas_schemas.py#L326-L329)），且服务层 [canvas.py](backend/app/plugins/drama/services/canvas.py#L57) 的 `validate_duration_settings` 当前不区分节点类型地强制套用分镜时长范围；`CanvasAudioNode.tsx` 已有 32 柱波形播放、审片打点、上传与运行取消；`NodeDetails.tsx` 已支持单节点 `ai_config_id` 覆写。
  - `DramaCanvasModelPreference` 现有 5 个槽位列（[canvas_models.py](backend/app/plugins/drama/canvas_models.py#L277-L287)）。
  - M5 时间线（`TimelineAudioTrackIn`、`CanvasTimelineDock.tsx`、`ffmpeg.render_timeline`）已原生支持 `voiceover`/`bgm`/`sfx` 音轨及混音导出；但 [model.ts](frontend/src/plugins/drama/canvas/model.ts#L1116) 对 `set_timeline` 的 409 重放当前直接整份覆盖，[canvas_timeline.py](backend/app/plugins/drama/services/canvas_timeline.py#L286-L371) 与 [subtitles.ts](frontend/src/plugins/drama/canvas/subtitles.ts#L177-L200) 尚未按音频结果模式过滤，对口型链路（[canvas_lip_sync_handler.py](backend/app/plugins/drama/canvas_lip_sync_handler.py#L209)、[CanvasVideoLipSyncModal.tsx](frontend/src/plugins/drama/canvas/CanvasVideoLipSyncModal.tsx#L129)、[CanvasPage.tsx](frontend/src/plugins/drama/canvas/CanvasPage.tsx#L1310)）当前也不区分音频结果模式。
- **现有迁移、备份与恢复基线**：Alembic 最新版本为 `0095`，单书备份为 `VERSION = 26` / `APP_SCHEMA = "0095"`（[exporter.py](backend/app/services/project_transfer/exporter.py#L37-L39)）；生产升级与回滚须遵循 [database-guidelines.md](.trellis/spec/backend/database-guidelines.md#L288) 与 [deployment-migrations.md](.trellis/spec/backend/deployment-migrations.md#L5) 的停机排空与快照冷恢复规范；外部厂商协议核实见 [codebase-and-vendors.md](research/codebase-and-vendors.md)。

## Requirements

1. **统一 `audio` 模型类型与画布分模式模型路由**：
   - 保持单一 `AIConfig.model_type = "audio"`（全站维持 6 类模型），新增 `provider = "elevenlabs"`，音频供应商集合为 `{"openai_compat", "minimax", "elevenlabs"}`；`AIConfig` 表结构不新增音频能力列。
   - 在 `DramaCanvasModelPreference` 中保留 `audio_config_id`（TTS 默认与 BGM/SFX 回退），新增可选列 `audio_bgm_config_id` 与 `audio_sfx_config_id`（迁移 `0096`）。
   - 画布顶栏 `CanvasModelBar` 维持 5 个主槽位不挤占横向宽度，在「音频 / 配音」槽位提供轻量化浮层配置「配乐（BGM）」与「音效（SFX）」可选默认模型（支持实例键防误扣费核验与 `unavailable` 失配修复）。
   - 音频节点运行（单节点 / 整组 / 过期重跑）与输入预览严格执行模型解析优先级：`node.settings.ai_config_id` > 画布对应模式偏好（`audio_bgm` / `audio_sfx` / `audio`） > 画布通用 `audio` 槽位（仅 BGM/SFX 回退） > 账号/作者默认 `audio` 模型。

2. **音频供应商驱动目录（`backend/app/ai/providers/audio/`）与连通性测试安全策略**：
   - 将原 `audio_tts.py` 拆分重构为 `backend/app/ai/providers/audio/`（保持旧导入路径向后兼容），在 `LLMProvider` 上扩展 `generate_music`、`generate_sfx`，配套 `MusicOptions`、`SfxOptions` 与 `GeneratedAudio(data, mime_type, duration_ms=None)`。
   - 完整实现三家供应商适配器并全部接入 `ai_dispatch`、`collaboration_ai_guard`（含两处可信类白名单与 `_BoundModelProvider`）、`ai_usage_recording`、零参 `model_client_event_hooks()`、SSRF 防护、禁用私网重定向与流式响应大小上限防护（避免未解码即 OOM）：
     - **MiniMax**：修复原 `model_client_event_hooks` 传参缺陷，保留 TTS（`POST /v1/t2a_v2`，提取 `extra_info.audio_length`），新增 BGM（`POST /v1/music_generation`，映射 `prompt`/`lyrics`/`is_instrumental`/`lyrics_optimizer`/`audio_setting`/`output_format="hex"`，提取 `extra_info.music_duration`）；显式拒绝 SFX（零静默降级）。
     - **ElevenLabs**：`xi-api-key` 鉴权，支持 TTS（`POST /v1/text-to-speech/{voice_id}`）、BGM（`POST /v1/music`）、SFX（`POST /v1/sound-generation`）与零扣费 `GET /v1/models`；`output_format` 严格置于 URL query 参数，确保返回字节真实格式与 `mime_type` 一致（不支持 WAV 直出时按设计封装 PCM 为标准 WAV 或明确拒绝，禁止仅改 MIME）。
     - **OpenAI 兼容网关**：保留 TTS（`POST {base}/audio/speech`），扩展 BGM（`POST {base}/audio/music`）与 SFX（`POST {base}/audio/sound-effects`），支持流式二进制或受限体积 JSON 编码音频并校验格式与大小上限（≤50 MiB）。
   - `POST /ai-configs/{id}/test` 采用零高费安全策略（单次测试共用统一总超时）：
     - MiniMax：模型名含 `music` 时执行密钥解密与端点安全校验（零扣费）；其余模型保持现有极短 TTS 测试。
     - ElevenLabs：调用零扣费 `GET /v1/models` 校验密钥有效性与连通性。
     - OpenAI 兼容：优先调用 `GET /models` 验证连通与模型存在性；**仅当网关明确返回未实现目录接口状态（404 / 405 / 501）且模型名不含音乐/音效关键词时**，才回退极短 TTS 测试；401/403/429/超时/除 501 外的其他 5xx/策略拒绝一律直接失败，绝不触发额外付费调用。

3. **音频计价配置、毫秒级用量计量与预算预检**：
   - 新增 Alembic 迁移 `0096`：
     - `ai_model_prices` 新增三列可空单价（`audio_char_price_nano` 每千字符、`audio_second_price_nano` 每秒、`audio_call_price_nano` 每次），更新 `ck_ai_model_prices_rate_shape` 约束 `model_type = 'audio'` 必须且仅能配置三者之一，分时定价（`off_peak`）须与高峰价使用同一计价单位；保持既有非音频配置版本指纹与序列化完全兼容。
     - `ai_usage_calls` 新增 `audio_chars`（`0..1_000_000`）、`audio_duration_ms`（`0..1_800_000`）、`audio_calls`（`0..1_000`）及对应快照单价列 `price_audio_*_nano`，确保任意合法计量与费率乘积均不超过 `MAX_CALL_AMOUNT_NANO`（`2×10^18`）且不溢出 PG `BIGINT`。
     - `drama_canvas_model_preferences` 新增 `audio_bgm_config_id`、`audio_sfx_config_id`（外键 `SET NULL` + 索引）。
     - 迁移 `0096` 具备完备有损降级保护（含 `off_peak` / `pending_price_schedule` 音频价格键检查与 JSON `null` 键清理、历史结果 `params` 与任务冻结输入检查及完整 PG 锁表）并同步更新 `sqlite_restore.py`（兼容 `= 'audio'` 约束校验）。
   - **统一请求计量与精确结算**：
     - 通过统一规范化请求构造产出只含元数据的 `AudioCallContext`（精确出站字符数、目标秒数、模式），保证预算预检、真实适配器与测试替身计量口径一致。
     - 请求级字符数在出站前即绑定到 `attempt`，音频毫秒时长（厂商回传优先，否则经轻量字节解析/受控超时 `ffprobe` 探测）与 `audio_calls = 1` 在收到有效音频后补齐；`not_sent` 不计费，`unconfirmed` 留缺口，已发送的失败/取消保留其终态与已知计量。
     - **仅当当前配置计价单位对应的计量字段缺失时**，该次调用费用才标记为 `missing_usage`（例如按千字符计价而时长未知仍正常结算为 `priced`）；`UsageSummary.unknown_usage_calls` 独立于私有单价字段判定，确保协作者与作者视图一致。
   - **发起前预算预检**：接入 `ai_media_billing` 检查账号月预算与作者承担的作品预算（`model.test` 豁免预算拦截）——`per_1k_chars` 按本次待发文本字符数预估拦截；`per_audio_call` 按 1 次费用拦截；`per_audio_second` 在已指定目标秒数时按目标时长预估拦截，未指定时长时仅在当前预算已超额（`spent >= limit`）时拦截，未超额放行并按实际毫秒时长事后结算。
   - **前端计价与用量 UI**：`AIConfigPage` 开放 `audio` 模型的「设置单价」入口；`UsagePriceModal` 为 `audio` 提供三选一计价单位切换（按千字符 / 按秒 / 按次）及分时定价编辑；`UsageLedgerViews`（桌面表格、移动端卡片、详情抽屉与顶部筛选合计）准确展示音频字符数、秒数、次数、对应单价及估算费用。

4. **画布 `audio` 节点三模式（TTS / BGM / SFX）、结果模式冻结、指纹追踪与一键入轨时间线**：
   - 扩展 `CanvasNodeSettings` 与 `validate_node_settings("audio", ...)`：新增 `audio_mode: Literal["tts", "bgm", "sfx"]`（省略默认 `"tts"`）、严格数值型 `duration_seconds`（拒绝布尔与数字字符串：`video` 保持严格整数与剧级分镜范围；`bgm` 支持 `3.0`–`300.0` 秒，`sfx` 支持 `0.5`–`30.0` 秒，`tts` 禁止设置）、`instrumental: bool`（仅 `bgm`）、`style_tags: list[str]`（仅 `bgm`/`sfx`，最多 10 个标签、单标签 1–32 字且清理控制字符）、`prompt_influence: float`（仅 `sfx`，`0.0`–`1.0`）、`loop: bool`（仅 `sfx`）；同步将服务层 `validate_duration_settings` 按节点类型隔离，避免把音频时长误套入分镜范围。
   - **区分「节点下次请求模式」与「当前已选媒体结果的实际模式」**：
     - 生成结果（`canvas_handler.py`）与上传结果（`canvas_media.py`）均在 `DramaCanvasResult.params["audio_mode"]` 中冻结该结果的实际模式；无该字段的历史结果按 `"tts"` 兼容。
     - 时间线入轨类型、自动时间线编排、字幕过滤与对口型校验均依据**当前选中结果的冻结模式**（而非仅读切换后尚未重跑的 `node.settings.audio_mode`）。
   - `canvas_fingerprint.py` 将 `audio_mode`、`instrumental`、`style_tags`、`prompt_influence`、`loop` 纳入 `_STALE_RELEVANT_SETTINGS`，修改任意模式参数或上游文本均触发 `is_stale=True`。
   - **前端 `CanvasAudioNode.tsx`、`NodeDetails.tsx` 与时间线一键入轨**：
     - 节点头部展示模式徽章并支持切换 `tts`/`bgm`/`sfx` 与对应参数控件；保留 32 柱波形拖动试听与审片打点。
     - 就绪且可编辑时提供**「一键加入时间线」**操作（按当前选中结果的冻结模式预设 `bgm` / `sfx` / `voiceover` 轨及默认混音参数）：若同节点同类型音轨已在时间线中，默认展开时间线并定位提示已入轨（同时支持用户在时间线侧显式再次添加副本，避免误点反复堆叠）；超过 50 轨上限时给出明确提示。
     - 并发 409 重放（`model.ts` / `controller.ts`）对 `set_timeline` 引入**基线比对冲突保护**：若服务端时间线相较本地基线也发生改动，禁止静默整份覆盖，改为安全合并或进入显式冲突确认，撤销同步受冲突边界保护。

5. **跨模块一致性（自动时间线、字幕过滤、对口型隔离、工作流、智能体与单书备份 v27）**：
   - `canvas_timeline.py` 自动编排音轨按选中结果冻结模式映射 `bgm`/`sfx`/`voiceover`；前后端字幕提取（`canvas_timeline.py` 与 `subtitles.ts`）跳过结果模式为 `bgm`/`sfx` 的音频节点。
   - **明确音频连接与对口型隔离规则**：普通视频生成可连入任意音频作为参考音轨、时间线可混入任意 `voiceover`/`bgm`/`sfx` 音轨，但**后配音对口型（Lip-sync）仅允许结果模式为 `tts` 的音频作为对白源**；前端自动识别与对口型弹窗默认仅挑选/允许 `tts` 结果并给出提示，后端 `canvas_lip_sync_handler.py` 拒绝将 `bgm`/`sfx` 结果提交对口型（`400` 明确提示）。
   - 同步扩展工作流模板（`layout.ts` / `canvas_workflows.py`）与智能体 `AgentNodeSettings`（保持 Gemini Schema 兼容与严格数值校验）。
   - 单书备份升级至 `VERSION = 27` / `APP_SCHEMA = "0096"`，兼容合法 v1–v26 导入，`_migrate_v26_to_v27` 拒绝旧版本夹带新增音频模式/参数设置。

## Out of Scope

- 新增独立 `AIConfig.model_type`（如 `music` / `sfx`）或独立数据库节点类型。
- 音频接入异步外部轮询台账 `AiExternalJob`（MVP 三家供应商音乐/音效均为同步返回 HTTP 协议）。
- 应用内专业 DAW 级音频波形剪辑或音轨实时多段包络自动化。

## Acceptance Criteria

- [ ] **AC-1（BGM/SFX 生成、波形试听、一键入轨与并发安全）**：新建音频节点切至「背景配乐」，输入“古风悬疑弦乐”、纯音乐、15 秒，生成后在节点内可拖动 32 柱波形试听，点击「一键加入时间线」按结果模式作为 `bgm` 轨加入时间线并参与 M5 混音导出（再次点击提示已入轨并定位，不无感重复堆叠）；「环境音效」模式同理支持试听并一键入轨至 `sfx` 轨；并发编辑时间线触发 409 时不静默覆盖他人修改。
- [ ] **AC-2（三模式严格校验、结果模式冻结、过期追踪、字幕与对口型隔离）**：`tts`/`bgm`/`sfx` 参数按模式严格校验（拒绝布尔/数字字符串及跨模式非法字段，服务层不把音频时长套入分镜范围）；修改参数或上游文本自动标脏 `is_stale=True`；生成/上传结果冻结实际模式，切换节点模式未重跑或回切历史结果时，时间线入轨、字幕过滤（不提取 BGM/SFX 提示词为字幕）与对口型隔离（禁止把 BGM/SFX 自动或手动提交对口型）均按选中结果实际模式一致执行。
- [ ] **AC-3（画布分模式路由与三家适配器契约/安全）**：同画布混排 TTS + BGM + SFX 按「单节点 > 分模式偏好 > 通用音频偏好 > 默认音频」正确路由；MiniMax（含修复零参 hooks）、ElevenLabs（含可信白名单、`output_format` query 位置与字节魔数一致）与 OpenAI 兼容网关（含流式响应体积限制与严格 404/405/501 测试回退条件）全部通过真实适配器 HTTP MockTransport 契约与撤权测试。
- [ ] **AC-4（音频计价、精确结算、异常边界与预算围栏）**：`AIConfigPage` 与 `UsagePriceModal` 支持 `audio` 互斥单选单价（按千字符 / 按秒 / 按次，含同单位分时定价）；统一请求计量上下文确保预检、真实适配器与替身口径一致，覆盖发送前拒绝/无响应头中断/响应头后取消/重试独立计量；按秒采用毫秒实测结算且金额不溢出；字符/次数价缺时长仍可正常结算，`unknown_usage_calls` 与费用缺口分离且协作者代付脱敏一致；发起前执行账号/作品预算预检。
- [ ] **AC-5（迁移 `0096`、恢复、备份 v27、工作流、智能体与全量回归）**：迁移 `0096` 通过升级、完备降级守卫（含已删报价残留快照、仅剩结果/任务历史、JSON `null` 键清理与失败后无变更断言）、`sqlite_restore` 正反校验及 `0061–0063`/`0082`/`0093`/`0095` 既有冻结测试；单书备份 v27 往返与旧版拒收通过；工作流模板、智能体工具及前后端完整门禁全绿（隔离 PG 如未配置环境变量须如实披露，不标为 PG 已通过）。
