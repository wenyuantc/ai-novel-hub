# Design：图像工坊专业模型升级

> 依据：`prd.md`（D1–D4）与 `research/model-type-wiring.md`、`research/image-edit-pipeline.md`、`research/vendor-protocols.md`。本文记录技术设计与取舍；执行顺序见 `implement.md`。

## 1. 边界与总体结构

```
AI 配置页 ──新增 model_type=image_tool（图像后处理）──► ai_configs（无 CHECK，无需改表）
                                    │  单价复用 image_price_nano（每次处理）
画布顶栏图片槽位旁「抠图 / 超分」细分 Popover ──► drama_canvas_model_preferences
                                    │  新列 image_remove_bg_config_id / image_upscale_config_id
图像工坊（抠图/超分 Tab：引擎切换；超分：倍率+保真度；Inpaint：羽化）
   └─ POST edit-image（CanvasImageEditRequest + engine/scale/fidelity/feather_px）
        └─ start_image_edit ── edit_spec.engine ∈ {"model","tool"} ──► 中央受理（KIND 仍为 drama.canvas）
             └─ CanvasHandler.run 图片分支：
                  engine=model → generate_image + Pillow 后处理（现状，泛化倍率）
                  engine=tool  → provider.remove_background / upscale_image（专有服务）
                  inpaint 且 feather_px>0 → 服务端羽化合成
前端等待任务完成 → 「源图 vs 结果」分屏对比；历史结果「对比源图」入口
```

不变的部分：任务 KIND `drama.canvas`、`node_type="image"`、结果行 `source="edited"`、输出方式（新版本/派生节点）、忙碌与引用保护、节点 settings 白名单、单书备份 `VERSION=27`。

## 2. 新模型类型 `image_tool`

### 2.1 命名与能力

- `ModelType` 增加 `"image_tool"`，中文标签「图像后处理」。`ai_configs.model_type` 为 `String(16)` 且无 CHECK（`backend/app/models/entities.py:185`），无需改表。
- 能力（operation）：`remove_bg`、`upscale`；协议预留 `segment`（D4，本期不实现调用与 UI）。
- 一个配置可同时提供两种能力；能力是否可用由**适配器声明**（`capabilities(model) -> ImageToolCapabilities`，含 `operations`、`scales`、`supports_fidelity`、`max_input_pixels`、`max_output_long_edge`），受理时显式校验，**不支持即拒收**（项目「零静默丢参」原则，同对口型）。

### 2.2 执行形态：沿用音频模式（提供方方法），而非对口型模式（独立结算通道）

**取舍**：对口型的视频处理是异步外部任务，所以要另开通道、自己结算；抠图和超分都是同步 HTTP 调用（或在单次调用内短轮询），形态和音频合成一样。因此：

- 在 `LLMProvider` 基类新增两个方法，默认抛「该提供方不支持……」：
  - `remove_background(image: ImageInput, model: str, *, options: RemoveBgOptions | None) -> GeneratedImage`
  - `upscale_image(image: ImageInput, model: str, *, options: UpscaleOptions) -> GeneratedImage`（`UpscaleOptions(scale: 2|4, fidelity: float|None)`）
- 在三层包装中各加同名方法，自动获得模型类型核对、可见性/发送租约、协作撤权围栏、计量与预算预检：
  - `collaboration_ai_guard._BoundModelProvider`（`_check(model, "image_tool")`，参照 `:222` `generate_image`）
  - `ai_dispatch` 的 guard 包装（参照 `:745`）
  - `ai_usage_recording._MeteredProvider`（参照 `:314`；未报告用量时 `observed_call` 兜底 `image_count=1`）
- 厂商实现放在新包 `backend/app/ai/providers/image_tool/`（`base.py` 通用 HTTP 工具与能力声明、各厂商文件），类继承 `LLMProvider` 并注册进 `ai/providers/__init__.py` 的 `_PROVIDERS`（同 `ElevenLabsAudioProvider` 先例）。`generate_stream` 等无关方法沿用基类默认的不支持错误。
- 因走 `prepare_provider` 正常路径，`collaboration_ai_guard.prepare_provider` **不**把 image_tool 列入拒绝集合（它只拒绝 video/lip_sync），`task_engine/admission.py` 默认分支 `ai_config_service.build_provider(..., ctx.factory)` 即可构造，无需新增对口型式分支。

> 与 D1 字面「参照 #40 对口型」的差异：配置、白名单、画布槽位、迁移守卫参照对口型；**执行与计量**参照音频（同步方法），因为后者能直接复用协作计费与撤权围栏，代码量更小、风险更低。

### 2.3 厂商（provider）

| provider | 类型 | 说明 |
|---|---|---|
| `openai_compat` | 允许 image_tool | 按本项目「通用图像后处理协议」（§2.4）调用用户自填 Base URL 的网关；Base URL 必填 |
| `self_hosted_image`（新） | 仅 image_tool | 自托管服务（推荐 rembg + `birefnet-portrait`(MIT)、Real-ESRGAN x2plus/x4plus 包装），同一通用协议；Base URL 必填，允许空 API Key 或 `none`（同 `self_hosted_lipsync`），允许私网同源；手动填写模型名。rembg 原生 `/api/remove`、字段 `file` 与本协议不同，需部署方加一层薄代理（README 说明，本项目不内置代理） |
| `stability`（新） | 仅 image_tool | Stability AI 官方 v2beta 接口（§2.5），手动填写模型名 |

白名单改动：`schemas/ai_config.py` 新增 `IMAGE_TOOL_ONLY_PROVIDERS` / `IMAGE_TOOL_PROVIDERS`，`check_model_provider` 两组判定，`check_video_endpoint` 增加 image_tool 的 Base URL 必填分支，`MANUAL_MODEL_PROVIDERS` / `EMPTY_KEY_ALLOWED_PROVIDERS` 按上表补充；前端 `api/aiConfigs.ts`、`pages/AIConfigPage.tsx`、`utils/aiConfigs.ts` 同步。

### 2.4 通用图像后处理协议 v1（openai_compat / self_hosted_image 共用）

完整草案见 `research/vendor-protocols.md`「B. 通用协议草案」，此处为实现约束摘要：

- Base URL 规范化与视频擦除一致（`backend/app/ai/providers/video_erase.py:118-129`）：路径为空补 `/v1`，以 `/v1` 结尾直接拼资源路径，不允许查询参数。
  - `POST {base}/v1/images/remove-background`：`image`(file)、可选 `model`、`output_format=png`、`output=rgba`。输出必须与输入**同宽高**且带 Alpha，否则判失败。
  - `POST {base}/v1/images/upscale`：`image`、可选 `model`、`scale`(2|4)、可选 `fidelity`(0–1，省略=服务默认，协议默认 1.0 最保真)、可选 `prompt`、可选 `output_format`(`png|webp`)。输出必须为 `round(w×scale)×round(h×scale)`（±1px），否则判失败，不静默修正。
    - `output_format`（2026-12-05 收口审查补充）：平台在源图**无透明通道**时请求 `webp`、**有透明通道**时请求 `png`，避免 1080p 源 4x 的原生 PNG 超过 64MB 下载上限。该字段为可选提示，服务可忽略；平台始终按文件头嗅探真实格式（PNG/JPEG/WebP 均接受），再经 `encode_output_image` 规整为最终结果（有透明通道 → PNG，否则 PNG 超 10MB 改 WebP）。
  - 预留 `POST {base}/v1/images/segment`（D4，本期不调用）。
- 鉴权 `Authorization: Bearer <key>`；Key 为空或 `none` 不发送。
- 响应：二进制图片 / JSON `data[].b64_json` / JSON `data[].url`（URL 过 SSRF 守卫、不跟随重定向、不带鉴权头）。可选异步：`202` + `{"id","status"}`，轮询 `GET {base}/v1/images/tasks/{id}`（下限 1s，总等待受 `ai_request_timeout` 约束），状态集合沿用 `video_erase.py:30-32`。
- 错误：400/422 参数错误或不支持的选项（如服务不支持某倍率/保真度，必须返回 422 而非忽略）→ 「该服务不支持所选超分选项」；401/403 鉴权；402 额度；413 过大；429/5xx 暂时不可用；3xx 直接拒绝；404/405 → 「该服务未实现抠图/超分接口」。
- 安全：每次请求 `ensure_endpoint_allowed`、`follow_redirects=False`、原生结果下载流式限额 64MiB（最终入库结果另受 `MAX_COVER_BYTES` 10MB 约束，见 §5.4）、按嗅探验证真实图片格式、HTML/JSON 误返回拒收、错误文案不回显密钥与完整 URL、私网 HTTP 日志脱敏（参照 `video_erase.py` 的 `_PrivateHttpLogFilter`）。
- 静态能力（不在受理时探测网络）：通用协议默认「抠图可用、超分 2/4 倍、保真度可用」；服务端不支持时依赖其 422 失败。可选 `GET {base}/v1/images/capabilities` 仅在连通测试中读取并展示，不持久化。

### 2.5 具名云厂商：Stability AI（`stability`）

依据 `research/vendor-protocols.md` §1（来源与查证日期见该文件）。Bearer 鉴权、multipart、请求体 ≤10 MiB；同一配置同时提供抠图与超分，配置的模型名决定超分端点：

| 模型名 | 用途 | 输入约束 | 输出 | 保真度映射 | 计价参考 |
|---|---|---|---|---|---|
| （任意，抠图忽略模型名） | `edit/remove-background` | ≤约 4.19 MP，超出先等比降采样，结果再放回源尺寸 | png，带 Alpha | 不适用 | 5 credits/次 |
| `fast` | `upscale/fast` | 单边 ≤1536 且 ≤1 MP，超出先降采样 | 固定 4 倍 | **不支持**：`fidelity` 非空即拒收 | 2 credits/次 |
| `conservative` | `upscale/conservative`（同步，prompt 必填） | ≤9.4 MP，宽高比 ≤2.5:1，超出拒收 | 约 4 MP | `creativity = 0.5 − 0.3 × fidelity`（空=1.0 → 0.2） | 40 credits/次 |
| `creative` | `upscale/creative`（异步，轮询 `/v2beta/results/{id}`，间隔 ≥10s） | ≤1 MP，超出先降采样 | 输出尺寸**未核实**，按约 4 MP 估算 | `creativity = 0.5 − 0.4 × fidelity` | 60 credits/次 |

- 倍率规整（需用户确认，见最终摘要 K2）：Stability 没有原生 2x，`fast` 固定 4x，`conservative/creative` 按约 4 MP 输出。适配器把服务原生输出用 Lanczos 规整到平台目标尺寸（源图 × scale，长边 ≤4096），即 2x 由 4x 结果下采样得到；结果 params 记录 `native_size`。
- 受理时能力校验（源图尺寸已知）：估算「降采样后输入 × 原生倍率」或「原生输出像素上限」，若低于目标像素的 90% 则拒收（如 conservative 做 1080p 的 4x：「该超分模型最多输出约 4MP，请改用 2x 或 fast」），**不做插值冒充 AI 放大**。
- prompt：conservative/creative 必填，发送固定英文引导词 `high quality, detailed, faithful to the original`；用户在 Tab 内填写的补充描述追加在后。
- 失败映射：`200` 但 `finish_reason=CONTENT_FILTERED` → 失败「结果被服务内容过滤」；`422 public_figure` → 「服务拒绝处理疑似公众人物图片」；其余同 §2.4 错误映射。
- 不支持的组合一律受理阶段显式拒收（零静默丢参）。

### 2.6 连通测试

`ai_config_service.test_config` 增加 `_test_image_tool_config`：只做解密、端点校验、适配器构造与能力声明检查，**不发真实计费请求**（同 `_test_lip_sync_config` 的零成本策略）。

## 3. 计价、计量与预算

- 单价：复用 `ai_model_prices.image_price_nano`，语义为「每次处理」；前端 `UsagePriceModal.priceFields.image_tool = [{ name: 'per_image', label: '每次处理' }]`。倍率（2x/4x）不分档，文档注明。
- 约束（迁移 0097）：
  - `ck_ai_model_prices_rate_shape` 中 image 子句改写为 `((model_type = 'image' OR model_type = 'image_tool') AND image_price_nano IS NOT NULL ...)`。**不写成 `IN ('image','image_tool')`**：`sqlite_restore._check_allows_literal`（`backend/app/services/backups/sqlite_restore.py:41`）只取第一个 `model_type IN (...)`，若排在 video 子句前会让 lip_sync 校验误判、拒绝 ≥0095 的快照。
  - `ck_ai_usage_calls_model_type` 增加 `'image_tool'`。`image_count` / `image_source` / `price_image_nano` 列无 model_type 约束，直接复用。
- 代码：`ai_usage_storage._price_measurement`（`:300`）、`_validate_rates`（`:389`）、`ai_usage_query._usage_summary.missing_usage`（`:154`）把 `"image"` 扩为 `("image","image_tool")`；`ai_usage_recording.record_operation`（`:182`）的图片预算预检覆盖 image_tool（复用 `check_image_budget`）。受理锁内 `validate_and_claim` 以 `UsageCallIdentity(model_type="image_tool")` 调 `check_image_budget`。
- 账本展示分开：`UsageSummary` 增加 `image_tool_count`（仅统计 image_tool），`image_count` 只统计 image；`UsageLedgerViews` 行级 image_tool 显示「处理 N 次」，汇总显示「已记录图片 N 张，图像后处理 M 次」。
- 生成模型引擎（engine=model）仍按原图片模型计量，不变。

## 4. 画布模型槽位

- 偏好表新列 `image_remove_bg_config_id`、`image_upscale_config_id`（FK `ai_configs.id` ON DELETE SET NULL + 单列索引，命名符合 `f"{kind}_config_id"`）。
- `CanvasModelKind` / `CanvasModels` 增加 `image_remove_bg`、`image_upscale`；`SLOT_MODEL_TYPE` 映射到 `image_tool`。**不**新增独立主槽位，不进入 `CANVAS_MODEL_TYPES` 主列表（避免 `TYPE_ICONS` 等以主类型为键的表出错）。
- `resolve_canvas_model_id` 增加 image_tool 分支：按 `edit_mode` 取对应子槽位，**不回退**图片主槽位（类型不同）。
- 前端 `CanvasModelBar.tsx` 在图片槽位旁照 `AUDIO_SUB_SLOTS` / `AudioSubSlotSelector`（`:30-217`）加「抠图 / 超分」Popover，`configs` 单独按 `model_type === 'image_tool'` 过滤；失配态（配置待确认/重读/清除）沿用。
- 偏好表 `not_exported`（`backend/app/plugins/drama/manifest.py:44`），不影响单书备份。

## 5. 精修请求、受理与执行分叉

### 5.1 请求字段（`CanvasImageEditRequest`，`canvas_schemas.py:990`，extra=forbid）

| 字段 | 类型/范围 | 适用模式 | 默认 |
|---|---|---|---|
| `engine` | `"model" \| "tool"` | 仅 `upscale`、`remove_bg` 可为 `tool` | `"model"` |
| `scale` | `2 \| 4` | 仅 `upscale` | `2` |
| `fidelity` | `0.0–1.0` 或 `null` | 仅 `upscale`；`null`=服务/默认 | `null` |
| `feather_px` | 整数 `0–64` | 仅 `inpaint` | `0` |

模型校验器仿 `check_lighting_mode`（`:1017`）：非适用模式携带非默认值 → 422。`ai_config_id` 在 `engine=tool` 时指向 image_tool 配置。

### 5.2 受理（`start_image_edit`，`canvas_image_edit.py:399`）

- `edit_spec` 写入 `engine`、`scale`、`fidelity`、`feather_px`（仅非默认/适用时）。
- `engine=tool`：
  - 模型解析：显式 `ai_config_id` → 画布对应子槽位 → 账号默认或作者授权的 image_tool 模型（与对口型一致，保证协作者可用作者授权模型）；完全没有配置 → `BadRequestError("尚未配置图像后处理模型…")`。**不读取、不写回**节点 `settings.ai_config_id`（`:509`、`:531`），避免把 image_tool 配置绑到图片节点、污染后续普通生成。（实现偏差，原设计为「子槽位为空即报错」。）
  - 描述词零静默丢参：专有抠图带描述词 → 请求校验阶段 422「专有抠图不使用描述词，请清空后再提交」（执行计划构建处另有 400 兜底）；不接收描述词的超分模型（Stability `fast`）带描述词 → 受理阶段 400「所选超分模型不支持补充描述」，错误码 `image_tool_capability`（受理与锁内各校验一次）；前端对这两种组合禁用描述词输入（§7.5）；通用协议 `prompt` 为可选字段，照常发送。
  - 源图长边已达 4096 时，超分在受理阶段拒收（两种引擎）。
  - 预检 `preflight_project_model(..., "image_tool", ...)`；能力校验改为 `validate_image_tool_capability(provider, model, operation, *, width, height, scale=None, fidelity=None) -> ImageToolPlan`（替代 `validate_image_model_capability`；按源图宽高算出 `target_width/target_height/effective_scale/input_downscaled`，不支持的组合抛 `BadRequestError`，`extra={"code": "image_tool_capability"}`）。
  - `build_edit_prompt` 仍产出非空描述（`validate_and_claim` 要求非空），专有路径不发送给服务。
- `engine=model`：现状；upscale 提示词按 `scale` 与 `fidelity` 调整措辞（高保真＝严格忠实；低保真＝允许重绘补充纹理细节）。
- `character_sheet`、`camera_angle`、`lighting`、`inpaint`、`outpaint` 恒为 `model`。

### 5.3 锁内与执行（`canvas_handler.py`）

按 `edit_spec.engine` 分叉的 5 处（证据见 `research/image-edit-pipeline.md` §1.2）：

1. `admission_model_type_for`（`:294`）：`edit_spec.engine=="tool"` → `"image_tool"`，否则按 `node_type`。不改会导致重试 409 `task_admission_changed`。
2. `validate_and_claim` 类型等式（`:321-329`）、能力复核（`:363`）、预算（`:370-381`）按 engine 选择；snapshot params（`:511-541`）追加 `engine`、`scale`、`fidelity`、`feather_px`、`effective_scale`（如有）。
3. `build_job` 类型等式（`:961-969`）；`CanvasJob` 携带 `engine/scale/fidelity/feather_px/mask(羽化需)`。
4. `run._gen_one`（`:1300-1333`）：
   - `tool` + `remove_bg` → `provider.remove_background(source)`；输出必须带 alpha 通道（RGBA/LA/PA），否则失败「抠图服务未返回透明通道」，**不**回退泛洪抠图。
   - `tool` + `upscale` → `provider.upscale_image(source, scale, fidelity)`，再走 §5.4 尺寸规整。
   - `model` → 现状；`postprocess_upscale_2x` 泛化为 `postprocess_upscale(source, ai, scale)`。
   - `inpaint` 且 `feather_px>0` → §6 羽化合成。
5. `service.store`、`final_payload`、`verify_finalization`、`finalize_failure` 完全复用。

### 5.4 超分尺寸与编码

- 目标尺寸 = 源图 × `scale`，长边上限 4096px；超限按比例收敛，结果 params 记录 `effective_scale`（如 4x 的 720p → 长边 4096，`effective_scale≈3.2`），前端在提交前预览目标尺寸并提示。
- 生成模型引擎（engine=model）：输出不足目标 → Lanczos 补足（现状行为的倍率泛化）；超过目标 → Lanczos 收敛。
- 专有引擎（engine=tool）：通用协议严格校验原生输出尺寸（§2.4），校验通过后若超过 4096 上限再 Lanczos 收敛；Stability 按 §2.5 规整。专有路径**不做向上插值**（不足即在受理阶段拒收或运行时失败）。
- 编码：有透明通道 → PNG；否则先 PNG，超过 `MAX_COVER_BYTES`（10MB）改 WebP（quality 92），仍超限 → 失败「超分结果超过 10MB，请改用 2x」。
- 专有服务的输入上限（`max_input_pixels`）由适配器声明，超限时适配器先等比缩小输入再调用，并在结果 params 记录 `input_downscaled=true`。

## 6. Inpaint 蒙版羽化

- 前端仍导出硬边蒙版（`exportMaskDataUrl`，涂抹区 alpha=0），另传 `feather_px`；发给生成模型的仍是硬蒙版，避免各厂商对半透明 alpha 解释不一。
- 服务端在模型返回后合成：把模型输出缩放到源图尺寸（宽高比偏差 ≤4%），权重只在**涂抹区内侧**过渡（区外权重恒为 0，区内距边界 `feather_px` 以内从 0 渐变到 1），`result = source·(1-m) + output·m`。效果：涂抹区外像素与原图逐像素一致（AC7），边界平滑过渡。细笔触遇大半径时逐级减半半径，避免重绘被抹掉，params 记录 `feather_effective_px`。（实现修正：原设计的对称高斯模糊会改动区外像素，与 AC7 冲突。）
- 宽高比偏差 >4% → 跳过合成，保留模型输出，params 记录 `feather_applied=false`（前端历史标签提示）。
- `feather_px=0` → 不合成，行为与现状完全一致。
- 前端预览：蒙版叠加层按显示比例应用 CSS `blur()`，直观看到羽化宽度。

## 7. 前端交互

### 7.1 工坊弹窗状态机（`CanvasImageStudioModal.tsx`）

`editing` →（提交成功）→ `running` →（成功）`compare` /（失败/取消）`failed`。
- `running`：显示阶段文案与进度；按钮「后台运行并关闭」（关闭弹窗，任务继续，现有任务托盘与节点状态照常更新）。
- `compare`：分屏对比 + 尺寸信息（如 `1280×720 → 2560×1440`）；按钮「关闭」「调整参数再来一次」（回到 `editing`，保留原参数；源图仍是本次提交的源图）。
- `failed`：显示错误，可回到 `editing`。
- 弹窗卸载后不再更新自身状态（忽略迟到的完成回调），不影响任务。

### 7.2 等待任务完成的取数链

最小改动路径（`research/image-edit-pipeline.md` §5.3 方案 1）：
- `useCanvasTasks.followTask` 返回 `{ status, result }`（保留 `end.result`）；`trackSubmittedTask` 返回该 Promise（响应时已终态则从 `task.result` 构造，若前端 `Task` 类型缺 `result` 字段则补类型或刷新后按 `out.node_id` 的结果列表匹配本任务结果）。
- `handleSubmitImageEdit` 返回 `{ out, completion }`；导演机位台、重打光弹窗忽略返回值，行为不变。
- 结果图 = `result.media_object_id`；源图 = 弹窗的 `mediaObjectId`。

### 7.3 分屏对比组件

- 新组件 `ImageCompareSlider.tsx`（纯展示，可在工坊与独立对比弹窗复用）：两层图片同框，顶层按分割线 `clip-path` 裁切；分割线可拖拽，支持键盘左右键（`role="slider"`、`aria-valuenow`）。
- 缩放：「适应 / 100% / 200%」，以结果图像素为基准，源图拉伸到同尺寸（超分前后清晰度差异在 100% 下可见）；非拖拽分割线时拖动画面同步平移两层。
- 透明图（抠图结果）背景用棋盘格，颜色取自 `frontend/src/theme/palette.ts`（遵守 `noHardcodedColors` 守卫）。
- 独立弹窗 `CanvasImageCompareModal.tsx` 包装上述组件，用于历史入口。

### 7.4 历史结果「对比源图」

- 位置：`NodeDetails.tsx` 历史结果操作行（`:1493-1527`）附近，但放在 `capabilities.canEdit` 判断之外，查看者也可对比。
- 显示条件：`item.status==='ready' && item.kind==='image' && item.media_object_id && typeof item.params.edit_mode==='string' && typeof item.params.from_object_id==='string'`。
- 标签：精修结果按 `params.edit_mode` 显示中文模式标签，`engine==='tool'` 加「专有引擎」标签，`feather_applied===false` 提示未羽化。
- 源图已被删除（媒体 404）→ 对比区显示「源图已删除，无法对比」。

### 7.5 工坊 Tab 改动

- 抠图/超分 Tab：「处理引擎」Radio（专有后处理模型 / 图片生成模型重绘）。有可用 image_tool 配置时默认「专有」，模型选择器复用 `CanvasImageModelPicker`（传 image_tool 配置列表、`label="后处理模型："`、`canvasImageConfigId`=对应子槽位）；选「专有」时隐藏图片模型能力警告。无 image_tool 配置时只显示「生成模型重绘」，并提示可在 AI 配置页添加图像后处理模型。
  - 例外（2026-12-05 收口审查补充，对齐 §5.2）：协作者本人没有 image_tool 配置、但作品授权回退作者模型（`useAIModelSource('image_tool') === 'owner'`）时，仍提供「专有后处理模型（作者授权）」引擎，但默认引擎保持「生成模型重绘」（作者可能未配置 image_tool，且费用归作者，需主动切换）；请求 `ai_config_id: null`，由服务端解析作者授权的 image_tool 默认模型并按作者计费。前端不知作者模型型号，能力按通用默认放开（`AUTHOR_DEFAULT_TOOL_CAPABILITY`），不支持的组合由服务端以 `image_tool_capability` 显式拒收。前端解析顺序：显式 → 子槽位 → 本人默认 → 作者授权（仅本人无任何 image_tool 配置时）。
  - 描述词：专有抠图一律禁用描述词输入（显示为空、提交空串），不接收描述的超分模型（能力矩阵 `supportsPrompt=false`，即 Stability `fast`）同样处理，与服务端两条拒收规则对齐；生成模型引擎不变。
- 超分 Tab：倍率 `2x/4x` 分段选择、保真度滑杆（0–100%，专有服务不支持时禁用并说明），显示目标尺寸与 4096 上限提示；Tab 名改为「AI 超分」。
- Inpaint Tab：羽化半径滑杆 0–64px，实时预览。

## 8. 迁移 0097 与兼容

- upgrade（照 0095/0096 骨架：`_sqlite_fk_guard`、`_usage_table_batch`）：改 rate_shape、usage model_type CHECK；偏好表加两列 + FK + 索引。
- downgrade 有损守卫（任一命中即拒绝）：`ai_configs.model_type='image_tool'`、`ai_model_prices.model_type='image_tool'`、`ai_usage_calls.model_type='image_tool'`、偏好新列非空、`tasks` 中 `kind='drama.canvas'` 且状态为 queued/running/paused 且 `input.edit_spec.engine='tool'`（JSON 扫描）。已完成结果 params 中的新键对旧代码无害，不拦。
- ORM 同步：`models/ai_usage.py` 两条 CHECK、`plugins/drama/canvas_models.py` 两列。
- `sqlite_restore.py`：`revision >= 97` 时新列存在、FK SET NULL、索引、`ck_ai_usage_calls_model_type` 允许 `image_tool`、rate_shape 含 image_tool；反之不存在/不允许。
- 单书备份：`APP_SCHEMA = "0097"`，`VERSION` 保持 27（图片结果与 params 不导出，偏好表不导出，节点 settings 不新增键）。约 25 个测试文件的 `"0096"` 断言同步更新。

## 9. 风险与回滚

| 风险 | 缓解 |
|---|---|
| 厂商接口变动或真实效果未知 | 适配器契约测试（mock HTTP）覆盖请求形态；真实效果待配置 Key 后现场复核，交付报告如实标注 |
| 4x 输出体积/像素过大 | 4096 长边上限 + WebP 降级 + 明确失败文案 |
| 羽化合成导致色差或尺寸不匹配 | 仅 `feather_px>0` 时生效；宽高比偏差 >4% 跳过并标注 |
| 协作者用作者授权模型时计费归属 | 走 `prepare_provider` 既有链路，与图片/音频一致；新增协作计费用例 |
| 迁移约束写法踩 `_check_allows_literal` | 用 `OR` 写法 + sqlite_restore 正反用例 |
| 默认行为回归 | `engine` 默认 `model`、`feather_px` 默认 0；现有 m3/photo_studio 用例必须原样通过 |

回滚：代码回退 + `alembic downgrade 0096`（有 image_tool 数据时守卫会拒绝，需先删除相关配置与价格）。前端无持久化状态需要清理。
