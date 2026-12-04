# 技术设计：AI 音乐与环境音效生成（Text-to-Music / Text-to-SFX）与音频计价

## 1. 架构总览与边界

本任务横跨五个子系统，所有模块严格遵守现有分层（路由 → 服务 → 模型/Provider），并保持非音频调用与旧数据的 100% 向后兼容：

```mermaid
flowchart LR
  UI["CanvasAudioNode / CanvasModelBar / UsagePriceModal"] --> API["FastAPI v1 (ai_configs, ai_usage, drama canvas)"]
  API --> Pref["DramaCanvasModelPreference (audio / audio_bgm / audio_sfx)"]
  API --> Usage["ai_usage_storage + ai_media_billing (per_1k_chars / per_audio_second / per_audio_call)"]
  API --> Run["canvas_run + canvas_handler (tts / bgm / sfx)"]
  Run --> Ctx["AudioCallContext (统一字符/时长/模式元数据)"]
  Ctx --> Guard["ai_dispatch + collaboration_ai_guard (_BoundModelProvider) + ai_usage_recording"]
  Guard --> Providers["app/ai/providers/audio/ (OpenAI Compat / MiniMax / ElevenLabs)"]
  Run --> Media["MediaObject(audio) + 32-bar waveform + duration_ms + frozen audio_mode"]
  UI --> Timeline["CanvasTimelineDock + baseline-guarded 409 replay -> ffmpeg.render_timeline"]
```

---

## 2. 数据库迁移 `0096` 与备份恢复契约

### 2.1 Alembic 迁移 `0096_audio_music_sfx_pricing.py`（`down_revision = "0095"`）

**安全数量与金额上界推导**（对齐 `MAX_RATE_NANO = 10^15`、`MAX_CALL_AMOUNT_NANO = 2 × 10^18`、`PG BIGINT < 9.22 × 10^18`）：
- `MAX_AUDIO_CHARS = 1_000_000`（单次请求最大 100 万字符）：最大字符费用 = `1_000_000 × 10^15 / 1_000 = 10^18 <= 2 × 10^18`。
- `MAX_AUDIO_DURATION_MS = 1_800_000`（单条音频最大 30 分钟）：最大按秒费用 = `1_800_000 × 10^15 / 1_000 = 1.8 × 10^18 <= 2 × 10^18`。
- `MAX_AUDIO_CALLS = 1_000`：最大按次费用 = `1_000 × 10^15 = 10^18 <= 2 × 10^18`。
- 结算使用 Python 任意精度整数完成 `(numerator + denominator // 2) // denominator` 后落库，绝不溢出 SQLite/PG 64 位整数或触发 `ck_ai_usage_calls_amount_range`；发送前统一拒绝超过 `MAX_AUDIO_CHARS` 的音频输入（绝不静默截断实际用量或金额）。

1. **`ai_model_prices`**（通过 `_usage_table_batch("ai_model_prices", ("cached_input_price_nano",))` 保留 SQLite 列级 CHECK 归属）：
   - 新增三列（`BigInteger`, nullable）及表级命名 CHECK（`BETWEEN 0 AND MAX_RATE_NANO`）：
     - `audio_char_price_nano`（每千字符）
     - `audio_second_price_nano`（每秒）
     - `audio_call_price_nano`（每次）
   - 更新 `ck_ai_model_prices_rate_shape`：
     - 非音频分支追加 `AND audio_char_price_nano IS NULL AND audio_second_price_nano IS NULL AND audio_call_price_nano IS NULL`；
     - 新增音频分支：
       ```sql
       (model_type = 'audio'
        AND input_price_nano IS NULL AND output_price_nano IS NULL
        AND image_price_nano IS NULL AND video_price_nano IS NULL
        AND ((CASE WHEN audio_char_price_nano IS NOT NULL THEN 1 ELSE 0 END)
           + (CASE WHEN audio_second_price_nano IS NOT NULL THEN 1 ELSE 0 END)
           + (CASE WHEN audio_call_price_nano IS NOT NULL THEN 1 ELSE 0 END) = 1))
       ```
2. **`ai_usage_calls`**（通过 `_usage_table_batch("ai_usage_calls", ("price_period", "cached_input_tokens", "price_cached_input_nano"))`）：
   - 新增 6 列（`BigInteger`, nullable）及表级命名 CHECK（仅 `model_type = 'audio'` 可非空）：
     - `audio_chars`（`0..1_000_000`）
     - `audio_duration_ms`（`0..1_800_000`）
     - `audio_calls`（`0..1_000`）
     - `price_audio_char_nano`（`0..MAX_RATE_NANO`）
     - `price_audio_second_nano`（`0..MAX_RATE_NANO`）
     - `price_audio_call_nano`（`0..MAX_RATE_NANO`）
3. **`drama_canvas_model_preferences`**（使用 `_sqlite_fk_guard`）：
   - 新增 `audio_bgm_config_id`、`audio_sfx_config_id`（`Integer`, nullable），分别建立 `FK -> ai_configs.id ON DELETE SET NULL` 与单列索引。
4. **完备降级保护（`downgrade()`，对齐 `0063` 与 `0095` 范式）**：
   - PostgreSQL 锁表：`LOCK TABLE ai_configs, ai_model_prices, ai_usage_calls, drama_canvas_model_preferences, drama_canvas_nodes, drama_canvas_results, drama_canvas_workflows, tasks IN ACCESS EXCLUSIVE MODE`。
   - 音频新价格键集合 `_AUDIO_PRICE_KEYS = ("audio_char_price_nano", "audio_second_price_nano", "audio_call_price_nano")`；音频新节点设置键集合 `_AUDIO_NODE_KEYS = ("audio_mode", "duration_seconds", "instrumental", "style_tags", "prompt_influence", "loop")`。
   - 存在以下**任一**数据立即抛中文 `RuntimeError` 中止降级（保证事务回滚、数据与 `alembic_version` 不变）：
     - `ai_configs.provider = 'elevenlabs'`
     - `ai_model_prices.model_type = 'audio'` 或任一新单价列非空
     - `ai_model_prices.off_peak` JSON 中任一 `_AUDIO_PRICE_KEYS` 值为非空（非 NULL）
     - `ai_usage_calls` 中 `provider = 'elevenlabs'` 或 6 个新音频列任一非空，或 `pending_price_schedule` 顶层 / `pending_price_schedule.off_peak` 中任一 `_AUDIO_PRICE_KEYS` 值为非空
     - `drama_canvas_model_preferences` 中 `audio_bgm_config_id` 或 `audio_sfx_config_id` 非空
     - `drama_canvas_nodes`（`type = 'audio'`）的 `settings` 含 `_AUDIO_NODE_KEYS` 任一键
     - `drama_canvas_results`（`kind = 'audio'`）的 `params` 含 `audio_mode`（非空且不等于 `"tts"`，或含 BGM/SFX 专属键 `instrumental`/`style_tags`/`prompt_influence`/`loop`/`duration_seconds` 于 `params.audio_options`）
     - `drama_canvas_workflows.graph` 中音频节点 `settings` 含 `_AUDIO_NODE_KEYS` 任一键
     - `tasks`（`kind = 'drama.canvas'`）冻结 `input` 含 `audio_mode`（非 `"tts"`）或 `provider = 'elevenlabs'` 或 BGM/SFX `audio_options` 键。
   - **显式清理 JSON `null` 残留键**：在通过上述全部检查后、执行表结构回退前，对 `ai_model_prices.off_peak` 与 `ai_usage_calls.pending_price_schedule`（顶层及 `off_peak`）使用 SQLite `json_remove` / PG `CAST((CAST(... AS jsonb) - ... #- ...) AS json)` 显式移除可能存在的 `_AUDIO_PRICE_KEYS` JSON `null` 键（防止 `0095` 旧版 `OffPeakPrice(**payload)` / `UsagePriceSnapshot(**schedule)` 解包报错）。
5. **`sqlite_restore.py` 同步校验**：
   - 因现有 `_check_allows_literal`（[sqlite_restore.py](backend/app/services/backups/sqlite_restore.py#L41)）仅匹配 `IN (...)`，新增专用辅助函数 `_check_has_audio_rate_shape(ddl)` 精确核验 `ck_ai_model_prices_rate_shape` 包含 `model_type = 'audio'` 与三个音频单价列，以及 `ai_usage_calls` 的 6 个新音频列与命名 CHECK。
   - `int(revision) >= 96` 双向校验：
     - `drama_canvas_model_preferences` 含 `audio_bgm_config_id` / `audio_sfx_config_id` 列、对应 `SET NULL` 外键与单列索引；
     - `ai_model_prices` 含 3 个新列与更新后的 `ck_ai_model_prices_rate_shape`；
     - `ai_usage_calls` 含 6 个新列与对应命名 CHECK 约束；
     - 保留 `0093`/`0095` 既有正反快照校验不变。

### 2.2 单书备份 v27（`VERSION = 27` / `APP_SCHEMA = "0096"`）
- `backend/app/services/project_transfer/exporter.py` 升级 `VERSION = 27`、`APP_SCHEMA = "0096"`。
- `backend/app/services/project_transfer/importer.py` 新增 `_migrate_v26_to_v27`：若 `version < 27` 的备份文件在 `drama_canvas_nodes`（`type = 'audio'`）的 `settings` 中夹带 `_AUDIO_NODE_KEYS` 任一键，直接 `BadRequestError` 拒绝。
- 不新增导出表；音频媒体结果、偏好表与用量/定价表沿用现有排除规则。

---

## 3. 音频 Provider 目录、可信白名单与安全传输契约

### 3.1 目录重构、核心数据类与双层白名单
将原 `backend/app/ai/providers/audio_tts.py` 拆分为：
- `backend/app/ai/providers/audio/__init__.py`（统一导出）
- `backend/app/ai/providers/audio/payload.py`（纯函数：`build_audio_payload_text` 与 `AudioCallContext`，确保预算预检、真实适配器与测试替身使用**同一份**规范化出站文本与精确字符数）
- `backend/app/ai/providers/audio/stream_io.py`（流式分块读取与体积守卫：直接音频流上限 `50 MiB`；JSON hex 上限 `104 MiB` + 解码前长度校验；JSON base64 上限 `70 MiB` + 解码前长度校验；超限立即中止流并关闭响应，防无/伪造 `Content-Length` OOM；魔数校验与 44.1kHz PCM→WAV 封装工具）
- `backend/app/ai/providers/audio/duration.py`（轻量音频时长探测：优先厂商返回 `duration_ms` → 纯内存 WAV RIFF 头 / MPEG MP3 帧解析 → 复用带超时与取消回收的异步 `ffmpeg.probe_audio_duration` 兜底）
- `backend/app/ai/providers/audio/minimax.py`（`MiniMaxAudioProvider`：TTS + Music，**修复原 `model_client_event_hooks()` 零参调用**）
- `backend/app/ai/providers/audio/elevenlabs.py`（`ElevenLabsAudioProvider`：TTS + Music + SFX + `list_models`）
- `backend/app/ai/providers/audio_tts.py` 保留为薄 re-export shim，确保既有引用零破坏。

`backend/app/ai/providers/base.py` 新增/扩展：
```python
@dataclass(frozen=True)
class MusicOptions:
    duration_seconds: float | None = None
    instrumental: bool = True
    style_tags: tuple[str, ...] = ()
    lyrics: str | None = None
    response_format: Literal["mp3", "wav"] = "mp3"

@dataclass(frozen=True)
class SfxOptions:
    duration_seconds: float | None = None
    prompt_influence: float | None = None
    loop: bool = False
    response_format: Literal["mp3", "wav"] = "mp3"

@dataclass(frozen=True)
class GeneratedAudio:
    data: bytes
    mime_type: str
    duration_ms: int | None = None

class ModelListUnsupportedError(AIProviderError):
    """网关明确未实现 /models 目录接口（仅 404/405/501），用于区分鉴权/限流/故障。"""
```
`LLMProvider` 新增：
- `async def generate_music(self, prompt: str, model: str, *, options: MusicOptions | None = None) -> GeneratedAudio`
- `async def generate_sfx(self, prompt: str, model: str, *, options: SfxOptions | None = None) -> GeneratedAudio`

**全链路可信登记与透传（缺一不可）**：
1. `backend/app/ai/providers/__init__.py`：`_PROVIDERS["elevenlabs"] = ElevenLabsAudioProvider`。
2. `backend/app/services/collaboration_ai_guard.py`：
   - `_PROVIDER_TYPES["elevenlabs"] = ElevenLabsAudioProvider`（第 66 行）；
   - `_BoundModelProvider`（真实类名）新增 `generate_music` / `generate_sfx`，均先执行 `self._check(model, "audio")` 再透传并走 `_database_failure_type` 包装。
3. `backend/app/services/ai_dispatch.py`：
   - 可信 provider 类型表（第 121–133 行）同步登记 `"elevenlabs": ElevenLabsAudioProvider`；
   - `_GuardedProvider` 新增 `generate_music` / `generate_sfx`，通过 `self._call(..., model=model, audio_context=...)` 透传计量上下文。
4. `backend/app/services/ai_usage_recording.py`：
   - `_MeteredProvider` 新增 `generate_music` / `generate_sfx`，通过 `self._call(model, ..., audio_context=...)` 透传计量上下文。

### 3.2 三家适配器协议细节与安全约束

| 厂商 (`provider`) | TTS (`synthesize_speech`) | BGM (`generate_music`) | SFX (`generate_sfx`) | `list_models()` / `test_config()` |
|---|---|---|---|---|
| `minimax` | `POST {base}/v1/t2a_v2`（流式 JSON 读取 ≤104MiB；解码前校验 hex 长度 ≤100M 字符；提取 `extra_info.audio_length`） | `POST {base}/v1/music_generation`，载荷含 `model`、`prompt`（由 `build_audio_payload_text` 统一拼接风格标签与时长描述）、`is_instrumental`、`lyrics`（非纯音乐传 `lyrics` 或开 `lyrics_optimizer: true`）、`output_format: "hex"`、`audio_setting`；流式读取并提取 `extra_info.music_duration` | 显式抛 `AIProviderError("MiniMax 音频接口暂不支持音效生成，请换用 ElevenLabs 或兼容网关音频模型")` | 属 `MANUAL_MODEL_PROVIDERS`；`test_config` 当 `"music" in model.lower()` 走零扣费密钥+SSRF 校验，其余保持极短 TTS 测试 |
| `elevenlabs` | `POST {base}/v1/text-to-speech/{voice_id}?output_format=...`（`xi-api-key` 头，body 仅含 `text`、`model_id`、`voice_settings`；`mp3` 用 `mp3_44100_128`，`wav` 用 `pcm_44100` 并本地封装标准 RIFF WAV 头且校验字节格式） | `POST {base}/v1/music?output_format=...`（body 含 `prompt`、`music_length_ms` 夹紧 `3000..600000`、`force_instrumental`、`model_id`；同上 query 格式映射与魔数校验） | `POST {base}/v1/sound-generation?output_format=...`（body 含 `text`、`duration_seconds` `0.5..30.0`、`prompt_influence` `0.0..1.0`、`loop`、`model_id`；同上 query 格式映射与魔数校验） | `list_models()` 调用 `GET {base}/v1/models`（零扣费，不计入用量）；`test_config` 调用 `list_models()` 校验密钥与模型存在性（零扣费） |
| `openai_compat` | `POST {base}/audio/speech`（流式读取 ≤50MiB，校验字节非空与上限） | `POST {base}/audio/music`，载荷 `{model, prompt, duration_seconds?, instrumental, style_tags?, lyrics?, response_format}`，流式读取二进制音频或受限 JSON（`data.audio` hex / `audio_base64` / `b64_json`）并做魔数与大小校验 | `POST {base}/audio/sound-effects`，载荷 `{model, text, prompt, duration_seconds?, prompt_influence?, loop?, response_format}`，流式读取二进制或受限 JSON 并做魔数与大小校验 | `list_models()` 仅在 HTTP `404`/`405`/`501` 时抛 `ModelListUnsupportedError`；`test_config` 全程共用单一 `asyncio.timeout(TEST_TIMEOUT_SECONDS)`：先 `list_models()`，**仅捕获 `ModelListUnsupportedError` 且模型名不含 `music`/`sfx`/`sound` 时**回退极短 TTS；401/403/429/超时/除 501 外的其他 5xx/策略拒绝直接失败 |

**安全与钩子铁律**：
- 所有自定义 `httpx.AsyncClient` 均使用零参 **`event_hooks=model_client_event_hooks()`** 与 `follow_redirects=self.follow_redirects`。
- 所有音频响应严禁先完整缓冲再检大小，一律通过 `stream_io.py` 分块流式累加、超限即关流；严禁自动下载未校验的第三方 URL。
- `elevenlabs` API Key 必填（不在 `EMPTY_KEY_ALLOWED_PROVIDERS`），默认 Base URL `https://api.elevenlabs.io`。

---

## 4. 音频计价、统一计量上下文与预算预检设计

### 4.1 价格与用量接口契约（`schemas/ai_usage.py` + `frontend/src/api/aiUsage.ts`）
- `ModelPrice`、`ModelOffPeakPrice`、`UsageRow` 扩展 `per_1k_chars`、`per_audio_second`、`per_audio_call`（`MoneyInput | None = None`）。
  - 同时在 `_price_payload`（`ai_usage_storage.py` `asdict` 路径）与 `_price_view`（`ai_usage_query.py` 版本指纹路径）中，非空时才保留音频字段、为 `None` 时显式省略，保证所有既有非音频价格的 `version` SHA-256 指纹 100% 不变！
- `UsageRow` 新增 `audio_chars: int | None = None`、`audio_duration_ms: int | None = None`、`audio_calls: int | None = None`；`UsageSummary` 新增 `audio_chars: int = 0`、`audio_duration_ms: int = 0`、`audio_calls: int = 0`。

### 4.2 统一计量上下文与生命周期结算（闭合 H-06 / M-01 / M-02 / M-03）
```python
@dataclass(frozen=True, slots=True)
class AudioCallContext:
    """仅含计量元数据，不含正文或凭据。"""
    mode: Literal["tts", "bgm", "sfx"]
    chars: int
    duration_seconds: float | None = None
```
1. **统一字符与时长来源**：
   - `build_audio_payload_text` 计算实际发送给厂商的规范化文本（覆盖 TTS 台词、BGM 描述 + `style_tags` + 歌词、SFX 描述 + `style_tags`），校验 `0 < chars <= MAX_AUDIO_CHARS`，构造 `AudioCallContext(mode, chars, duration_seconds)`。
   - 受理预检（`canvas_handler.py`）、真实适配器调用、`_GuardedProvider` / `_MeteredProvider`、`record_operation(..., audio_context=ctx)`、`observed_call(..., audio_context=ctx)` 共享同一构造结果，确保预检、真实调用与测试替身字符数完全一致。
2. **尝试生命周期与异常/取消边界**：
   - 进入 `model_attempt()` 后、**发出 HTTP 请求前**即注册已知请求计量 `attempt.set_usage(audio_chars=ctx.chars)`；
   - 收到有效音频响应并校验格式后，补充 `audio_calls = 1` 与 `audio_duration_ms = audio.duration_ms or await probe_audio_bytes_duration_ms(...)`；
   - 若发送前被拦截（`sent=False`）→ `status="not_sent"`, `pricing_status="not_sent"`, 不计费；
   - 若无响应头中断（`sent=None`）→ `pricing_status="unconfirmed"`, 保留缺口；
   - 若响应头已达（`sent=True`）后在读体时取消/失败 → 保留真实终态（`cancelled`/`failed`）与已知 `audio_chars`（按千字符计价可准确反映已发请求成本；`audio_duration_ms` 与 `audio_calls` 保持 `None`，对应按秒/按次计价记为 `missing_usage` 缺口，严禁伪造成功或静默归零）。
   - 完整数据传播链：`ModelAttempt` → `ModelUsage(audio_chars, audio_duration_ms, audio_calls)` → `UsageRecorder._persist_result` → `UsageMeasurement` → `ai_usage_storage._normalized` → `finish_call` → `ai_usage_query._visible_calls / _usage_summary`。
3. **`pricing_status` 与 `unknown_usage_calls` 解耦**：
   - `_price_measurement("audio", ...)`:
     - `audio_char_price_nano is not None` → 仅依赖 `audio_chars`，缺失才返 `missing_usage`；
     - `audio_second_price_nano is not None` → 仅依赖 `audio_duration_ms`，缺失才返 `missing_usage`；
     - `audio_call_price_nano is not None` → 仅依赖 `audio_calls`，缺失才返 `missing_usage`；
     - 均为空 → `(None, "missing_price")`。
   - `ai_usage_query._usage_summary` 中 `unknown_usage_calls` 对 `model_type == "audio"` **仅基于公开计量列判定**：`and_(c.model_type == "audio", c.audio_chars.is_(None), c.audio_duration_ms.is_(None), c.audio_calls.is_(None))`，绝不读取受 `can_price` 隐私遮蔽的单价列，确保协作者与作者看到的 `unknown_usage_calls` 完全一致。
4. **分时定价约束**：`_validate_rates` 要求 `audio` 高峰与空闲均互斥单选其一；`set_price` 额外校验高峰与空闲必须使用同一个音频计价单位，否则 `400`。

### 4.3 发起前预算预检（`ai_media_billing.py`）
`check_audio_budget(db, identity, *, chars: int, duration_seconds: float | None, now: datetime)`：
- 无单价或无 `payer_id` → 放行。
- `audio_char_price_nano` → 用 `UsageMeasurement(audio_chars=chars)` 预估拦截。
- `audio_call_price_nano` → 用 `UsageMeasurement(audio_calls=1)` 预估拦截。
- `audio_second_price_nano`：
  - `duration_seconds is not None` → 用 `UsageMeasurement(audio_duration_ms=round(duration_seconds * 1000))` 预估拦截；
  - `duration_seconds is None` → 仅当账号或适用作品的同币种预算已超额（`Decimal(budget.spent) >= Decimal(budget.limit)`）时拦截。
- `canvas_handler.py` 受理前调用一次；`record_operation` 在 `model_type == "audio"` 且 `kind != "model.test"` 时强制要求存在 `audio_context`（缺失按内部错误在出站前 fail-closed 拒绝，绝不静默跳过预检，并补零 HTTP 出站断言），通过后执行只读预算兜底复核（不重复扣费）。

---

## 5. 画布三模式音频节点、结果模式冻结、模型偏好、时间线与对口型隔离

### 5.1 严格节点参数校验与业务层时长隔离（闭合 H-07）
- `AudioNodeMode = Literal["tts", "bgm", "sfx"]`
- 自定义 `StrictFiniteDuration`（`BeforeValidator`）：在 Pydantic 类型转换前显式拒绝 `bool`、任何 `str`（如 `"3"`）与非有限浮点（`NaN`/`Inf`），仅接受原生 `int` 或 `float`。
- `validate_node_settings(node_type, raw)`：
  - `video`：`duration_seconds` 必须满足 `type(v) is int` 且在 `DRAMA_HARD_LIMITS.shot_duration_min_seconds..shot_duration_max_seconds`；
  - `audio`：读取 `mode = cleaned.get("audio_mode") or "tts"`：
    - `tts`：仅允许 `ai_config_id`、`audio_mode`、`voice`、`speed`、`emotion`（禁止 `duration_seconds`）；
    - `bgm`：仅允许 `ai_config_id`、`audio_mode`、`duration_seconds`（`3.0 <= v <= 300.0`）、`instrumental`、`style_tags`（≤10 项，每项清理控制字符后 1–32 字、去重保序）；
    - `sfx`：仅允许 `ai_config_id`、`audio_mode`、`duration_seconds`（`0.5 <= v <= 30.0`）、`style_tags`、`prompt_influence`（`0.0 <= v <= 1.0`）、`loop`。
- **服务层 `validate_duration_settings` 修复**（`backend/app/plugins/drama/services/canvas.py#L57`）：签名改为 `validate_duration_settings(node_type, settings, limits, *, previous=None)`，仅当 `node_type == "video"` 时校验剧级分镜时长范围；`node_type == "audio"` 走音频模式范围校验。同步更新 `canvas.py#L807`、`canvas_workflows.py#L96`、`agent_tools.py#L1077` 全部调用点。

### 5.2 结果模式冻结与共享解析（闭合 H-08 & M-07）
- 生成结果（`canvas_handler.py`）写入 `params["audio_mode"] = audio_mode`（`sfx` 同步冻结 `audio_options.loop`）；本地上传音频结果（`canvas_media.py#L207`）同样冻结写入 `params["audio_mode"] = (cur_node.settings or {}).get("audio_mode") or "tts"`（`sfx` 模式同步冻结 `loop`）。
- 前后端实现同逻辑纯函数 `resolve_audio_result_mode(result) -> AudioNodeMode`：优先读 `result.params.audio_mode`（仅采纳合法 `"tts"|"bgm"|"sfx"`），历史旧结果缺省返回 `"tts"`。
- **单一真相消费规则**：
  - 下次点击「生成」使用 `node.settings.audio_mode or "tts"`；
  - **一键加入时间线、时间线「+ 添加」、自动时间线编排、字幕过滤、以及对口型音频源校验**全部读取当前已选 `current_result` 的冻结模式 `resolve_audio_result_mode(cur)`！
- **对口型严格隔离（M-07）**：
  - 后端 `canvas_lip_sync_handler.py` `_resolve_ready_audio_result` 校验 `resolve_audio_result_mode(row) == "tts"`，若为 `"bgm"` 或 `"sfx"` 直接抛出 `BadRequestError("背景配乐与环境音效不能用于对口型，请选用配音（TTS）音频", extra={"code": "lip_sync_audio_mode_invalid"})`。
  - 前端 `CanvasPage.tsx#L1310` 自动识别对口型与整组/过期重跑仅在连入音频结果的冻结模式为 `"tts"` 时将其视为配音源；`CanvasVideoLipSyncModal.tsx` 下拉列表仅允许选择 `tts` 结果（对非 `tts` 音频展示禁用项/说明提示）。

### 5.3 画布分模式模型偏好
- 后端 `CanvasModelKind = Literal["text", "image", "video", "audio", "audio_bgm", "audio_sfx", "lip_sync"]`；`SLOT_MODEL_TYPE` 将 `audio_bgm` / `audio_sfx` 映射到 `"audio"`。
- `resolve_canvas_model_id(db, canvas_id, actor_id, model_type, *, audio_mode=None)`：`bgm` 优先 `audio_bgm_config_id` → 回退 `audio_config_id`；`sfx` 优先 `audio_sfx_config_id` → 回退 `audio_config_id`。
- 前端 `CANVAS_MODEL_TYPES` 保持 5 个主槽位渲染；`CANVAS_MODEL_SLOTS` 涵盖全部 7 槽状态同步、实例键核验与 `unavailable` 阻断；所有原有 `config.model_type === type` 比较统一改为 `config.model_type === slotModelType(slot)`。
- `CanvasModelBar.tsx` 在 `audio` 槽位旁提供「配乐/音效」Popover 按钮（带已配置/失配角标），避免顶栏横向溢出。

### 5.4 一键入轨时间线与并发 409 基线冲突守卫（闭合 H-03）
- **`CanvasAudioNode.tsx`**：就绪且可编辑时提供「加入时间线」按钮，按 `resolveAudioResultMode(cur)` 构造对应音轨（`bgm`: `volume=0.35, fade_in_ms=500, fade_out_ms=800, loop=true`；`sfx`: `volume=1.0, loop=Boolean(cur.params.audio_options?.loop ?? cur.params.loop ?? false)`，不回退读取可能已变更的当前 `node.settings.loop`；`tts`: `volume=1.0, loop=false`）。
- **重复点击与上限语义**：若当前时间线 `audio_tracks` 已包含同一 `node.id` 且同 `track_type` 的音轨，默认展开时间线面板、提示「该音频已在时间线中，如需再次叠加可在时间线音频轨点击「+ 添加」」并高亮定位，避免误点反复堆叠；达到 50 轨上限时阻止添加并提示。
- **并发 409 重放守卫（`frontend/src/plugins/drama/canvas/model.ts` & `controller.ts`）**：
  - `OpSetTimeline` 挂接本地队列基线比较（记录提交前的基线 `baseTimeline`）：在 409 `replayOpsOnServerCanvas` 时，比较 `serverCanvas.timeline` 与 `baseTimeline`：
    - 若服务端时间线相对基线未变更 → 安全自动重放 `set_timeline`；
    - 若服务端时间线相对基线也发生变更（如协作者同时修改了字幕或增删了音轨）：若本地变更可识别为单一纯追加音轨且服务端未超 50 轨且该操作 ID 尚未存在，可在保留服务端最新片段/字幕/其他音轨的前提下幂等合并追加；否则**显式记录 `timeline` 冲突并停止自动重放**，交由现有冲突弹窗让用户决策，彻底杜绝静默覆盖！
  - 撤销栈中的时间线变更经由同一 `set_timeline` 冲突检测通道保护。
- **样式与分包守卫**：零硬编码颜色（严格通过 `noHardcodedColors.test.ts`），保持 `@xyflow/react` 懒加载隔离。

---

## 6. 升级部署、业务回滚与验证策略（对齐项目规范）

严格遵循 `.trellis/spec/backend/database-guidelines.md#L288` 与 `.trellis/spec/backend/deployment-migrations.md#L5`：
- **在线升级**：结构迁移 `0096` 须停机排空全部后台任务后执行 `alembic upgrade head`，严禁 `0095` 旧实例与 `0096` 新实例混跑读写同一数据库。
- **业务回滚（已运行新版后的生产回退）**：
  1. 停止新请求与任务受理；
  2. 排空并停止全部 Web 与 Worker 写进程；
  3. 完整保留当前新版数据库与媒体目录现场（不执行删数据或线上 `alembic downgrade`）；
  4. 使用升级前备份快照恢复（PostgreSQL 恢复至全新空库；SQLite 按主库与租约文件配对执行冷恢复）并回切匹配的旧版应用镜像及原密钥环境。
- **迁移降级（`alembic downgrade 0095`）**：仅用于隔离测试库验证结构可逆性、JSON `null` 清理与有损保护守卫。
