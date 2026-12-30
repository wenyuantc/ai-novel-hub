# AI 用量与费用管理

## 1. 范围与触发条件

适用于 Provider 调用计量、模型配置定价、作品与账号预算、批量费用预估和管理员全站读取。修改模型出站、费用归属、协作撤权、项目清理或角色目录时，检查本契约。

## 2. 签名与存储

- `0061` 新增 `ai_usage_calls`、`ai_model_prices`、`ai_usage_budgets`、`ai_usage_tracking`，并同步超管内置角色的 `ai_usage.read`。角色自定义权限和其他内置角色延续原授权。应用回退需使用兼容新权限目录的版本。降级检查用量、定价、预算和自定义角色授权，保护现存数据。
- `0062` 新增模型 `off_peak` 规则、用量 `pending_price_schedule` 和 `price_period`。迁移前的固定价和金额原样保留。分时计价需要支持 0062 的后端版本，滚动升级时先升级实例再启用分时价。存在分时配置、冻结规则或分时调用记录时，迁移拒绝丢失这些信息的降级。
- `ai_usage_recording.meter_provider(...)` 以服务端确定的使用者、费用承担方、模型、任务和作用域包装 Provider。`observe_model_usage` 绑定单个模型操作的计量观察器。`reserve_call`、`mark_call_sent`、`finish_call` 通过同一个 UUID 更新一次尝试。
- `GET /api/v1/ai-usage`、`/api/v1/projects/{id}/ai-usage`、`/api/v1/projects/{id}/chapters/{chapter_id}/ai-usage`、`/api/v1/admin/ai-usage` 返回 `UsagePage {items, total, page, page_size, tracking_since, summary}`。支持作用域、任务、模型、状态和时间范围筛选，管理员可筛发起账号与承担账号。
- `GET/PUT /api/v1/ai-configs/{id}/price` 使用 `ModelPriceOut {version, price, provider, model, model_type}`。更新提交 `{expected_version, price}`，`price: null` 清除配置。账号及作品的 `/ai-usage/budgets` 支持 GET，各币种子路径支持 PUT `{limit, threshold_percent}` 或显式 `null` 清除。
- `price.off_peak` 包含 `timezone`、首条时段的本地 `start/end`（`HH:MM`）、可选 `additional_windows: [{start, end}]` 和各时段共享的空闲档单价。省略整个 `off_peak` 时沿用既有规则，显式传 `null` 恢复固定价。省略 `additional_windows` 时保留已有附加区间，传 `[]` 清除附加区间。单条规则保持原 JSON 结构及版本指纹，每条附加区间进入版本指纹及待发送快照。用量明细和批量预览返回 `price_period: fixed | peak | off_peak | null`，预览另有 `price_timezone`。
- 多时段复用现有 JSON 字段。滚动发布时，所有后端实例支持附加时段后再启用该配置。回退到只支持单时段的应用版本前，将各模型改回至多一条空闲时段，并等待多时段价格快照所对应的调用收尾。模型定价或待发送快照仍含附加时段时，迁移 `0063` 拒绝降至 `0062`。
- 迁移 `0063` 为文本模型固定价、高峰价和空闲价增加可选 `cached_input_per_million`。模型表存储 `cached_input_price_nano`，空闲价和待发送快照 JSON 在配置命中价时写入同名字段。调用表保存 `cached_input_tokens` 和该次选定的 `price_cached_input_nano`。同币种更新省略命中价时沿用原值，显式 `null` 清除。明细返回 `cached_input_tokens` 及可见的 `cached_input_per_million`，汇总返回已知的命中量。
- `POST /api/v1/projects/{id}/batch-generate/preview` 返回 `BatchPreview.cost`，其中 `steps` 记录正文生成与分析的预计次数、用量及费用，`budgets` 返回对应币种的预计进度。

## 3. 契约

- 一次可观测的模型尝试使用一个 UUID。正文、逐场景调用、分析、重试、图片、向量分批、智能体轮次及无作品的模型请求按各自的执行归属计量。批量生成重试标记为 `chapter.generate.retry`。预检、应用内部缓存直接返回、仅关键词检索、模型列表和图片文件下载不产生额外调用记录。供应商提示词缓存命中量记在该次模型调用内。Gemini 采用可选 aiohttp 传输时，仍记录操作及其返回用量，独立的 SDK 内部重试依赖传输钩子的可观测性。
- 计量只含元数据。发送观察、权限租约和业务内容保存各自收尾。需要延期写入时先保留安全的归属及价格快照，待原业务事务释放后提交。计量失败不重发模型。遇到状态未知，保留记录和金额缺口。超时遗留的待确认记录由维护任务更新为中断。
- 用量按分项记录提供方返回、估算或未知，显式的 `0` 为已知值。调用快照以整数保存纳货币单位（`10^-9`），文本和向量按每百万 token、图片按张计价，金额以十进制字符串传输。定价与模型配置实例及模型信息匹配，换价只影响后续调用。
- `input_tokens` 是含命中的总输入。只有当供应商返回可信命中量且本次档位设有命中价时，费用才拆成未命中输入、命中输入和输出三项后统一舍入。无可用命中量时保留未知，按普通输入价估算。Claude 缓存写入量计入普通输入，缓存读取量计入命中。已配置命中价时，批量预览返回 `assumes_uncached_input` 以提示按普通输入价估算。
- 分时收费使用同一币种，默认 `Asia/Shanghai`。每天可设置多个空闲区间，每段含开始分钟、不含结束分钟，结束早于开始时跨零点。本地时间命中任一条时使用空闲档，其余时间使用高峰档。每次尝试预留时冻结两档单价与全部时段，收尾按该次记录的 UTC 发送时刻选择档位。缺少可观察的发送时刻时以该次尝试的记录时间作为回退，不能确认发送的尝试保持费用未知。收尾只保留命中档位与单价。批量预估按预览时刻调用同一选档函数，代付协作者的投影隐藏价格、档位、时区与预算。
- 账号费用按承担方、以 `Asia/Shanghai` 月界换算成 UTC 半开区间查询。作品预算是该作者承担费用的全书累计。同一作者授权调用可影响两个预算，全站金额只累计一次。删除项目、章或任务时保留已计量的费用并清空相应链接。单书备份继续保存既有生成日志的语义，计量表及预算不进入该格式。
- 个人接口只投影本人发起或承担的调用，查询条件、分页和汇总使用投影后的模型、金额与作品信息。协作者可看本人触发的用量和费用承担提示，作者的模型身份、单价与预算属于作者的费用视图。已失去作品访问资格时，本人历史的作品链接隐藏。管理员明细使用专门的只读权限和字段白名单。
- 预估重用批量范围、活动场景字数分配、模型选择和自动分析开关。正文步骤按场景估计，分析按章估计。提醒用于界面展示。任务预览、个人及全站页对切换身份和变更作用域后的迟到响应使用原会话、作品作用域和请求代次校验。

## 4. 校验与错误矩阵

| 条件 | 行为 |
| --- | --- |
| 缺少模型用量、价格或可确认的发送状态 | 保留调用状态和缺口，费用为空，合计包含已计价部分 |
| 调价时模型身份或价格版本已变化 | `409`，刷新并重新核对模型和价格 |
| 空闲时段两端相同、时钟格式或时区非法、区间重叠 | 请求校验错误，保留已有配置 |
| 分时定价已启用，旧请求省略 `off_peak` 且变更币种 | `400`，要求显式提供对应新币种的时段费率或恢复固定价 |
| 访问他人定价、作品预算或无权读取的个人作用域 | 按资源契约 `404` |
| 缺少 `ai_usage.read` 访问全站入口 | 后端 `403`，前端隐藏对应导航 |
| 时间范围、金额、币种或阈值非法 | 请求校验错误，保留已有配置 |
| 预估使用作者授权模型 | `author_paid`，仅返回可查看的步骤，不返回作者计价或预算数据 |

## 5. 正例、基准与反例

- 正例：协作者用本人文本模型生成正文，费用计入其账号。随后使用作者授权的向量模型，向量费用计入作者账号和当前作品。每次真实调用各有一条明细。
- 基准：未配置单价的老模型仍可调用，页面显示已拿到的用量和未计价次数。旧生成日志保留原入口及权限。
- 反例：把任务最终结果当费用数据源，重试消耗及已发送但取消的调用会丢失。把作者费用在聚合后过滤，会从汇总或筛选命中数泄露费用。

## 6. 必需测试

- `test_model_provider_usage.py`、`test_ai_usage_recording.py`、`test_ai_usage_entrypoints.py` 检查实际适配器用量、独立尝试、受控发送、取消、用量缺失、延期写入及不同业务来源。
- `test_ai_usage_storage.py`、`test_ai_usage_migration.py` 检查定价历史、终态幂等、SQLite 与 PostgreSQL 存储、删除保留、单书排除和现有管理员迁移。
- `test_ai_usage_api.py` 验证双预算、跨月、按币种统计、个人投影及全站权限。`test_batch_generate.py` 与 `test_collaboration_batch_entry_e4g2.py` 验证多场景、分析开关、预算投影和作者授权预估的可见字段。
- 分时价专项须验证 0061 数据升级、跨零点后的临界分钟、准备与发送跨档、重试独立档位、调用期间改价、旧客户端保存语义、预估和代付字段投影。
- 多时段专项须验证首条及附加区间、相邻边界、跨零点重叠、旧单段读写、旧请求省略附加字段、删除后再次报价，以及未结算的旧快照仍可读。
- 缓存价专项须验证 0062 数据升级、显式零值与未知、三类适配器的总量和命中量、SDK 重试隔离、高峰和空闲选价、历史价格快照、批量预估及代付价格投影。
- 前端权限、请求代次与接口字段用 Vitest 验证。使用隔离数据库和本地模型替身验证单价更改、批量预览、成功与失败调用明细及窄屏全站筛选。

## 7. 错误写法与正确写法

- 错误：读取 `GenerationLog` 中最新模型名再联表取当前单价，并按发起人汇总费用。
- 正确：从发送时的可信模型配置绑定写入独立 `AiUsageCall`，使用调用中保存的定价快照，按 `payer_id` 汇总账号金额，按 `project_id` 与 `author_paid` 汇总作品预算。

## 视频、对口型与视频后处理模型

视频（`model_type="video"`）、对口型（`model_type="lip_sync"`）与视频后处理（`model_type="video_tool"`）模型均按秒定价。价格接口复用 `per_video_second`（落库 `video_price_nano`），明细复用 `video_seconds`。图片、视频、对口型与视频后处理发送前均按相应价格检查账号预算，作者承担的作品调用也检查作品预算。收尾在台账成功的事务中写入用量，重入使用相同的调用 UUID。详见[媒体模型契约](./ai-media-models.md)。

## 音频模型三单位计价与毫秒精度结算（迁移 `0096`）

- 迁移 `0096`（`0096_audio_music_sfx_pricing.py`）在 `ai_model_prices` 新增三列互斥音频单价（`audio_char_price_nano` / `audio_second_price_nano` / `audio_call_price_nano`，接口字段 `per_1k_chars` / `per_audio_second` / `per_audio_call`，`off_peak` 与 `pending_price_schedule` 同名键仅在非空时序列化，保持非音频历史价格 SHA-256 `version` 指纹不变），并在 `ai_usage_calls` 新增 `audio_chars`、`audio_duration_ms`、`audio_calls` 与对应三列价格快照。
- 音频定价必须且只能启用 3 个计价单位之一；启用分时定价时高峰与空闲档位必须使用同一单位。毫秒精度结算：`per_audio_second` 按 `round(audio_duration_ms * rate / 1000)` 舍入，`per_1k_chars` 按 `round(audio_chars * rate / 1000)` 舍入，`per_audio_call` 按 `audio_calls * rate` 结算；越界用量（`MAX_AUDIO_CHARS=1_000_000`、`MAX_AUDIO_DURATION_MS=1_800_000`、`MAX_AUDIO_CALLS=1_000`）或布尔值在 `_price_measurement` / `_normalized` 中统一拒绝。
- 预算预检（`ai_media_billing.check_audio_budget`）与 `ai_usage_recording.record_operation` 共享纯元数据 `AudioCallContext(mode, chars, duration_seconds)`：音频非测试调用缺失 `audio_context` 时 fail-closed 直接报错且零出站；按字符、按次及显式时长按秒均精确预估拦截超预算调用，按秒且未指定目标时长时仅拦截已耗尽预算（`spent >= limit`）。阅读器云端多角色神经 TTS（`kind="reader.cloud_tts"`，前端标签「阅读器云端语音」）复用了三单位计费体系，并在批量合成与带补齐导出受理前通过 `check_audio_budget(..., calls=去重缺失句数)` 按未命中缓存的去重句段精确预检预算（已命中 `reader_tts_segments` 缓存的句段零模型调用、零扣费）。
- 终态与缺口语义：发送前被拦截记 `not_sent`；未收到响应头失败记 `unconfirmed`；收到响应头后失败或取消保留 `audio_chars`（按字符单价可正常 `priced`，按秒/按次记 `missing_usage`）；时长探测失败时按字符/按次仍正常 `priced`，按秒记 `missing_usage`；`unknown_usage_calls` 按隐私安全口径聚合，确保作者与协作者视图一致。
- 验证：`test_ai_usage_audio_pricing.py` 覆盖三单位互斥、分时同单位、历史指纹稳定、毫秒结算与最大合法乘积/越界边界、终态与隐私聚合、`check_audio_budget` 及 `record_operation` fail-closed；前端 `UsageLedgerViews.test.ts` 与 `AIConfigPage.test.ts` 覆盖音频三单位展示与定价入口。

## 场景：图像后处理按次计价（迁移 `0097`）

### 1. 范围与触发

为 `model_type="image_tool"`（专有抠图 / AI 超分，见 [媒体模型契约](./ai-media-models.md#场景图像后处理模型model_typeimage_tool专有抠图--ai-超分)）设置单价、记录用量、预检预算、汇总展示，或修改 `ck_ai_model_prices_rate_shape`、`ck_ai_usage_calls_model_type` 时检查本节。

### 2. 签名

- 价格接口复用 `per_image`（落库 `ai_model_prices.image_price_nano`），对 `image_tool` 的语义是「每次处理」；`GET/PUT /api/v1/ai-configs/{id}/price` 形状不变。
- 用量复用 `ai_usage_calls.image_count`、`image_source`、`price_image_nano`（这些列没有 `model_type` 约束）。
- `UsageSummary.image_tool_count: int = 0`：只累计 `model_type="image_tool"` 的 `image_count`；`image_count` 只累计 `model_type="image"`。
- 代码入口：`ai_usage_storage._price_measurement`（`model_type in ("image", "image_tool")`）、`_validate_rates`（`case "image" | "image_tool"`）、`ai_usage_query._usage_summary`（`missing_usage` 覆盖两类，`total_image_count` 与 `total_image_tool_count` 用 `CASE` 分开求和）、`ai_usage_recording.record_operation`（两类都在发送前 `check_image_budget`）、`canvas_handler.validate_and_claim`（受理锁内 `UsageCallIdentity(model_type="image_tool")` + `check_image_budget(count=1)`）。
- 迁移 `0097`：rate_shape 的图片子句改为 `((model_type = 'image' OR model_type = 'image_tool') AND image_price_nano IS NOT NULL AND input_price_nano IS NULL AND output_price_nano IS NULL)`；`ck_ai_usage_calls_model_type` 增加 `'image_tool'`。ORM `models/ai_usage.py` 两条 CHECK 与迁移逐字一致。

### 3. 契约

- 一次专有处理对应一条 `AiUsageCall(model_type="image_tool")`，费用 = `image_count × price_image_nano`。2x 与 4x 不分档，倍率不进入价格；分时定价、币种和价格快照沿用图片规则。
- 任务类型区分：后台专有抠图与 AI 超分沿用 `kind="drama.canvas"`（关联 `task_id`），画布同步智能选区分割独立记为 `kind="drama.canvas_segment"`（`task_id=None`，前端 `USAGE_KIND_LABELS` 展示「画布智能选区分割」），账本明细支持按 `kind` 筛选区分，汇总共同计入 `UsageSummary.image_tool_count`（与 `image_count` 分开）。
- `image_count` 语义：发送前被端点或能力校验拒绝时不建尝试；服务返回非 2xx 时为 `0`；已取得结果（同步图片、内联、结果地址或成功状态）时为 `1`，即使随后下载、解码、尺寸或透明通道校验失败也计 1 次；异步任务报告失败且没有结果时保持未知（费用缺口，不臆测）；Stability `CONTENT_FILTERED` 计 1 次。
- 预算：按一次图片单价预估，账号预算与作者承担的作品预算都检查，超限时零出站拒绝。协作者使用作者授权的图像后处理模型时付费人为作者，并计入该作品。
- 生成模型引擎（画布 `engine="model"`）仍记 `model_type="image"`，与图像后处理分开计价、分开汇总。
- 前端：`UsagePriceModal.priceFields.image_tool = [{ name: 'per_image', label: '每次处理' }]`；明细行 `imageToolUsageLabel` 显示「处理 N 次」或「处理次数未知」，单价标签显示「每次处理」；汇总 `imageSummaryLabel` 显示「已记录图片 N 张，图像后处理 M 次」，旧后端缺少 `image_tool_count` 时按 0 处理。

### 4. 校验与错误矩阵

| 条件 | 行为 |
| --- | --- |
| `image_tool` 价格缺 `per_image`，或同时填写输入、输出、视频、音频单价 | `_validate_rates` 请求校验错误；绕过服务层时数据库 CHECK 拒绝 |
| 预计费用超过账号或作品预算 | 发送前拒绝，不出站，不留发送记录 |
| 服务返回 4xx/5xx | 失败调用，`image_count=0`，已计价为 0 |
| 已取得结果后校验或下载失败 | 失败调用，`image_count=1`，按单价计费 |
| 异步任务报告失败且无结果 | `image_count` 未知，计入用量缺口 |
| SQLite 快照 `revision >= 97` 但 rate_shape 无 `model_type = 'image_tool'` 或用量 CHECK 不含 `'image_tool'`；`< 97` 却含有 | `_snapshot_revision` 拒绝恢复「图像后处理模型计费约束和迁移版本不一致」 |

### 5. 正例、基准与反例

- 正例：单价 0.04 元/次，执行一次专有抠图，账本新增 1 条 `image_tool` 记录，金额 0.04，行显示「处理 1 次」，汇总图片张数不变。
- 基准：未设单价时仍记录处理次数，费用显示缺口；生成模型重绘的超分照常计入图片张数。
- 反例：把 `image_tool` 的 `image_count` 并入 `total_image_count`，汇总会把「次」算成「张」。

### 6. 必需测试

- `test_image_tool_config_and_pricing.py::test_image_tool_price_shape`（单价形状与 `_validate_rates`）、`test_image_tool_metered_call_budget_and_ledger`、`test_image_tool_segment_metered_guard_and_budget`（预算拒绝零出站、计量 1 次、`drama.canvas_segment` 独立 `kind` 与 `image_tool_count` 汇总）。
- `test_drama_canvas_image_segment.py`：验证同画布内专有抠图（`drama.canvas`）与智能选区分割（`drama.canvas_segment`）账本区分及协作者作者代付归属；前端 `usagePresentation.test.ts` 验证 `drama.canvas_segment` 文案与筛选条件。
- `test_image_tool_providers.py`：0 次、1 次与未知三种计量结果。
- `test_image_tool_migration.py::test_rate_shape_or_form_keeps_lip_sync_literal_check`、`test_sqlite_restore_rejects_revision_mismatch_both_ways`。
- 前端 `UsageLedgerViews.test.ts`：行级「处理 N 次」、汇总分开、旧后端缺字段兼容。

### 7. 错误写法与正确方式

```sql
-- 错误：整库恢复的 _check_allows_literal 只解析 CHECK 中第一个 model_type IN (...)。
-- 图片子句排在视频子句之前，lip_sync 字面量检查会读到这里而判定失败，拒绝所有 >=0095 的快照。
(model_type IN ('image', 'image_tool') AND image_price_nano IS NOT NULL ...)

-- 正确：用 OR 等式，让第一个 IN 仍是 model_type IN ('video', 'lip_sync')；
-- 恢复校验另用 _check_has_image_tool_rate_shape 匹配 model_type = 'image_tool'。
((model_type = 'image' OR model_type = 'image_tool') AND image_price_nano IS NOT NULL ...)
```

## 场景：视频后处理按秒计价（迁移 `0099`）

### 1. 范围与触发

为 `model_type="video_tool"`（视频 AI 超分 / 云端 60fps 插帧）设置单价、记录用量、预检预算、汇总展示，或修改 `0099_ai_config_video_tool.py` 中的 `ck_ai_model_prices_rate_shape`、`ck_ai_usage_calls_model_type` 时检查本节。

### 2. 签名与契约

- **价格与用量列**：复用 `ai_model_prices.video_price_nano`（接口字段 `per_video_second`，前端文案「每秒视频后处理」）与 `ai_usage_calls.video_seconds`；支持固定价与分时定价。
- **独立汇总字段**：`UsageSummary.video_tool_seconds: int = 0` 仅累计 `model_type="video_tool"` 的秒数，`video_seconds` 仅累计 `model_type IN ('video', 'lip_sync')`，前端汇总通过 `videoSummaryLabel` 分开展示（「已记录视频 N 秒，视频后处理 M 秒」），兼容旧后端省略 `video_tool_seconds`。
- **免费本地路径**：本地 FFmpeg 60fps 插帧（`engine="local_ffmpeg"`）免费执行，不创建 `AiUsageCall`，不触发预算预检。
- **CHECK 约束兼容**：`0099` 保留 `0097` 图片子句的 `OR` 等式写法，仅将视频子句扩为 `model_type IN ('video', 'lip_sync', 'video_tool')`，确保 `sqlite_restore` 的所有版本约束检测互不干扰。
- **验证**：`test_video_tool_migration.py`、`test_drama_canvas_video_enhance.py`（预算拒绝、按秒入账、`video_tool_seconds` 独立汇总、协作者作者代付脱敏）与前端 `UsageLedgerViews.test.ts`。
