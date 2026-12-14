# Design：画布图像工坊 SAM 智能选区（点击 / 框选）

> 依据：`prd.md`（D1、D2、R1–R6）与 `research/sam-segment-architecture.md`。零数据库迁移，保持 Alembic `0099` 与单书备份 `v28`。执行步骤见 `implement.md`。

---

## 1. 架构与边界总览

```
CanvasImageStudioModal（局部涂抹重绘 Tab 打开）
  │
  ├─(按需探测，仅本人有通用 image_tool 配置或作者授权回退时触发)
  │  GET /api/v1/plugins/drama/canvases/{cid}/image-segment/capabilities
  │     └─ canvas_image_segment.get_segment_capabilities
  │          ├─ 短事务读取：画布权限、ai.use、本人通用 image_tool 配置 + 抠图子槽位优先级（无本人配置时查作者默认）
  │          ├─ await db.rollback()（绝不在外呼期间持 DB 事务/锁）
  │          └─ 并发零成本 GET {base}/v1/images/capabilities（短超时 4s，SSRF 守卫）
  │               → 仅显式声明 segment 的配置进入可用列表；未声明一律 available=false（隐藏入口）
  │
  ├─(用户组合标记正/负样本点与框选矩形 → 点击「识别选区」/ Enter，D1)
  │  POST /api/v1/plugins/drama/canvases/{cid}/nodes/{nid}/segment-image
  │     └─ canvas_image_segment.segment_node_image
  │          ├─ 短事务：校验 EditorUser/写权限/ai.use、冻结源图字节、resolve_project_model("image_tool")、
  │          │         校验 instance_key（409）、validate_image_tool_capability("segment")、read_visibility_stamp
  │          ├─ await db.rollback()（释放事务与锁）
  │          ├─ guard = collaboration_ai_guard.for_http(...)
  │          ├─ bound = await guard.prepare_provider(..., usage_kind="drama.canvas_segment")
  │          │    └─ 三层包装：_BoundModelProvider → _GuardedProvider → _MeteredProvider（check_image_budget）
  │          ├─ await bound.provider.segment_image(ImageInput, model, options=SegmentOptions)
  │          │    └─ GenericImageToolClient → POST {base}/v1/images/segment（同步或 202 异步轮询）
  │          │       → finalize_segment_mask（严格同尺寸、单通道灰度、二值硬边、非空校验）
  │          ├─ 回库复验：require_project + revalidate_project_model + require_visibility_stamp（防中途撤权泄露）
  │          └─ 返回 200 CanvasImageSegmentOut { mask_data_url, width, height, input_downscaled, model_source }
  │
  └─ 前端解码单通道蒙版 → 追加到有序 MaskAction 栈（与画笔/橡皮混编、二值硬边覆盖合成）
       → 用户可用画笔/橡皮修补、撤销、反选、清空，并设置 feather_px
       → 提交原有 POST /canvases/{cid}/nodes/{nid}/edit-image（mode="inpaint"，硬边蒙版 + 服务端内侧羽化）
```

不变的部分：数据库结构（保持 `0099`）、`drama_canvas_model_preferences` 表列、单书备份 `v28`、`DramaCanvasResult` 与后台 `drama.canvas` 任务链路、`POST edit-image` 的硬边蒙版接收与 `composite_feathered_inpaint` 内侧羽化合成。

---

## 2. 协议与数据契约

### 2.1 提供方基类数据结构（`backend/app/ai/providers/base.py`）

- 扩展 `ImageToolOperation = Literal["remove_bg", "upscale", "segment"]`。
- 新增不可变数据类：
  ```python
  MAX_SEGMENT_PROMPTS = 32

  @dataclass(frozen=True)
  class SegmentPointPrompt:
      x: float              # 归一化 [0.0, 1.0]，有限数且拒收 bool
      y: float              # 归一化 [0.0, 1.0]
      label: Literal[0, 1]  # 1 = 正样本前景，0 = 负样本背景；拒收 bool

  @dataclass(frozen=True)
  class SegmentBoxPrompt:
      x: float              # 左上角归一化 x ∈ [0.0, 1.0]
      y: float              # 左上角归一化 y ∈ [0.0, 1.0]
      w: float              # 宽度 > 0 且 x + w <= 1.0
      h: float              # 高度 > 0 且 y + h <= 1.0

  SegmentPrompt = SegmentPointPrompt | SegmentBoxPrompt

  @dataclass(frozen=True)
  class SegmentOptions:
      prompts: tuple[SegmentPrompt, ...]
      output: Literal["mask"] = "mask"
  ```
  `__post_init__` 强校验有限浮点数、禁止 `bool`、`1 <= len(prompts) <= 32`、坐标越界与零面积框选抛 `ImageCapabilityError`。
- `ImageToolCapabilities`：
  - `GENERIC_CAPABILITIES`（`openai_compat` / `self_hosted_image`）设 `operations = ("remove_bg", "upscale", "segment")`，用于静态规划校验源图尺寸（每边 1–16384、总像素 ≤80MP）；`StabilityImageToolProvider` 的 `_STABILITY_MODELS` / `_STABILITY_REMOVE_BG_ONLY` 保持仅含 `remove_bg` / `upscale`，静态拒绝 `segment`。
  - **关键区分**：静态 `GENERIC_CAPABILITIES` 允许在服务端执行路径调用 `segment`（防止受理层额外强制探测网络或阻断 mock 工厂测试），而前端「是否展示智能选区入口」严格取决于零成本 `GET /v1/images/capabilities` 的动态显式声明（见 §2.3）。
- `LLMProvider` 新增默认不支持方法：
  ```python
  async def segment_image(
      self, image: ImageInput, model: str, *, options: SegmentOptions
  ) -> GeneratedImage:
      raise AIProviderError(
          "该提供方不支持智能选区分割，请在「模型配置」中添加支持 segment 能力的图像后处理模型（OpenAI 兼容或自托管）"
      )
  ```

### 2.2 通用图像后处理协议 v1 `segment` 端点（`backend/app/ai/providers/image_tool/generic.py`）

- **地址**：`POST {base}/v1/images/segment`（`versioned_base_url` 同抠图 / 超分）。
- **请求**（`multipart/form-data`）：
  - `image`：源图文件（经 `prepare_input` 处理；`plan` 保持源图尺寸，若超服务声明上限可等比降采样并回放）
  - `prompts`：紧凑 JSON 字符串，字段格式：
    - 点：`{"type":"point","x":0.42,"y":0.31,"label":1}`（浮点最多保留 6 位小数去尾零）
    - 框：`{"type":"box","x":0.2,"y":0.1,"w":0.5,"h":0.7}`
  - `output`：固定 `"mask"`
  - `model`：可选，仅当配置 `model.strip()` 非空时发送
- **响应与轮询**：完全复用 `GenericImageToolClient._submit` / `_resolve` / `_materialize`，支持：
  - `200` 图片二进制（`image/png` / `image/webp` / `image/jpeg` / `application/octet-stream`）；
  - `200` JSON `data[0]` / `result` / `output` 中的 `b64_json` / `image_base64` / `image` / `url` / `image_url`；
  - `202` 异步任务轮询 `GET {base}/v1/images/tasks/{id}`（或 `status_url`）与 `…/content` 下载。
- **错误映射（`ImageToolHttp.status_error` & `_resolve`）**：
  - `_OPERATION_LABELS["segment"] = "智能选区分割"`
  - `404/405/501` → `"该服务未实现智能选区分割接口，请确认服务支持通用图像后处理协议"`
  - `400/422` → `"智能选区服务拒绝了分割提示参数，请检查点击或框选区域后重试"`
  - 异步失败且 `error.code` 含 `unsupported` → `"该服务不支持当前智能选区提示方式，请检查服务能力声明"`
- **单通道硬边蒙版规整（`finalize_segment_mask(raw: bytes, plan: ImageToolPlan) -> ProcessedImage`）**：
  1. `open_image(raw, label="智能选区服务返回的蒙版")`：先按魔数嗅探 PNG/JPEG/WebP，再校验 `<= 80MP` 后解码。
  2. 尺寸校验：`(native_w, native_h) == (plan.expected_native_width, plan.expected_native_height)`，不符即抛 `AIProviderError("智能选区服务返回的蒙版尺寸 … 与输入 … 不一致")`。
  3. 单通道灰度校验与提取：
     - `mode in ("1", "L")`：直接取 `L` 通道；
     - `mode == "LA"`：若 `L` 通道存在变化（`lo != hi`）取 `L`，否则若 `A` 通道存在变化取 `A`，否则视为空蒙版；
     - `mode in ("RGB", "RGBA", "P")`：转 `RGBA` 后检查是否为灰度图（对 `R/G/B` 通道差异 `ImageChops.difference(R, G)` 与 `ImageChops.difference(G, B)` 最大值均 `<= 8`）；若彩色偏差 `> 8` 拒绝「智能选区服务未返回单通道灰度蒙版」；灰度通过后若 `L` 通道有变化取 `L`，否则若带 Alpha 且 `A` 有变化取 `A`。
  4. 二值硬边化：`mask_l.point(lambda p: 255 if p >= 128 else 0, mode="L")`。
  5. 非空校验：若 `mask_l.getextrema()[1] < 255`（全黑零选区），抛 `AIProviderError("未识别到有效选区，请调整正负样本点或框选范围后重试")`。
  6. 若 `plan.input_downscaled` 为真，以 `Image.Resampling.NEAREST` 恢复到 `(plan.source_width, plan.source_height)`。
  7. 编码为 8 位单通道 `L` 模式 PNG（`optimize=True`），体积校验 `<= MAX_RESULT_BYTES`（10MB），返回 `ProcessedImage(data=..., mime_type="image/png", width=plan.target_width, height=plan.target_height, native_width=native_w, native_height=native_h, input_downscaled=plan.input_downscaled)`。
- **接入提供方**：
  - `SelfHostedImageToolProvider.segment_image` 委托 `generic_client(self, "self_hosted_image").segment_image(...)`；
  - `OpenAICompatProvider.segment_image` 委托 `generic_client(self, "openai_compat").segment_image(...)`；
  - `StabilityImageToolProvider` 不覆写，继承 `LLMProvider.segment_image` 默认不支持报错。

### 2.3 `/v1/images/capabilities` 的 `segment` 解析（`backend/app/ai/providers/image_tool/capabilities.py`）

新增纯函数 `parse_segment_capability(declared: dict | None) -> SegmentDeclaredCapability`：

```python
SegmentPromptKind = Literal["point", "box"]

@dataclass(frozen=True)
class SegmentDeclaredCapability:
    available: bool = False
    prompts: tuple[SegmentPromptKind, ...] = ()
```

解析规则（容忍畸形外部声明，永不 500）：
- `declared` 非 `dict` 或 `declared.get("segment")` 为缺失 / `None` / `False` → `SegmentDeclaredCapability(available=False)`；
- `declared.get("segment") is True` → `SegmentDeclaredCapability(available=True, prompts=("point", "box"))`；
- `declared.get("segment")` 为 `dict`：
  - 未提供 `"prompts"` 键 → 默认 `("point", "box")`；
  - `"prompts"` 为 `list` → 过滤保留按顺序去重后的 `"point"` / `"box"`；若为空列表或无有效项 → `available=False`；
  - `"prompts"` 为非 `list`（畸形） → `available=False`。
- `_describe_image_tool_capabilities`（`backend/app/services/ai_config_service.py:564`）同步追加：当 `seg.available` 时展示 `智能选区（点击/框选）`（或按实际声明只展示 `点击` / `框选`）。未提供能力声明时**不**列出智能选区（与默认能力不包含自动开放 `segment` 入口一致）。

---

## 3. 三层包装、计量与账本区分

### 3.1 三层包装同步穿透
1. `backend/app/services/collaboration_ai_guard.py` `_BoundModelProvider.segment_image`：执行 `self._check(model, "image_tool")`，透传 `self._provider.segment_image(image, model, options=options)`，并沿用 `_database_failure_type` 映射。
2. `backend/app/services/ai_dispatch.py` `_GuardedProvider.segment_image`：通过 `self._call(lambda provider: provider.segment_image(image, model, options=options), model=model)` 获取可见性校验、协作撤权围栏与发送租约。
3. `backend/app/services/ai_usage_recording.py` `_MeteredProvider.segment_image`：通过 `self._call(model, lambda: self._provider.segment_image(image, model, options=options))` 执行 `record_operation`（自动触发 `check_image_budget`）与 `observed_call`（真实适配器 `reports_model_usage=True` 自报用量；测试替身由 `isinstance(result, GeneratedImage)` 自动兜底 `image_count=1`）。

### 3.2 计量与账本
- **单价与预算**：完全复用 `model_type="image_tool"` 的 `per_image`（「每次处理」）单价、`check_image_budget` 预算预检（个人月预算 + 作品累计预算）及 `image_tool_count` 汇总计数。
- **计量边界**：
  - `await self.guard(url)` 在 `model_attempt()` 之前：SSRF 拦截零记录；
  - 服务返回非 2xx：`attempt.set_usage(image_count=0)`；
  - 服务返回同步图片 / 内联结果 / URL / `succeeded` 状态：`attempt.set_usage(image_count=1)`（此后下载失败、尺寸不符、彩色非灰度图、空选区仍如实记 1 次）；
  - 异步任务 `failed` 且无结果：不写用量（保持未知，与抠图 / 超分一致）。
- **账本区分**：
  - 同步分割调用传入 `usage_kind="drama.canvas_segment"`，`AiUsageCall.task_id` 为 `None`，`kind = "drama.canvas_segment"`；
  - `frontend/src/components/aiUsage/usagePresentation.ts` 的 `USAGE_KIND_LABELS` 新增 `'drama.canvas_segment': '画布智能选区分割'`；
  - 既有专有抠图与超分保持 `kind = "drama.canvas"`（不破坏现有测试 `test_drama_canvas_image_tool.py:194`），从而在账本明细与筛选中与智能选区分割清晰区分。

---

## 4. 画布后端接口与服务（`canvas_image_segment.py`）

新建独立服务模块 `backend/app/plugins/drama/services/canvas_image_segment.py`（避免 `canvas_image_edit.py` 过度膨胀），并从 `canvas_image_edit.py` 复用或抽出公共源图读取辅助函数 `load_canvas_image_source(db, series, src, result_id)`，消除重复代码。

### 4.1 能力探测接口：`GET /api/v1/plugins/drama/canvases/{cid}/image-segment/capabilities`

- 路由挂在 `backend/app/plugins/drama/api/canvas.py`，响应头设 `Cache-Control: private, no-store`，鉴权 `CurrentUser`。
- Schema（`backend/app/plugins/drama/canvas_schemas.py`）：
  ```python
  class CanvasImageSegmentModelOut(StrictModel):
      id: int
      name: str
      provider: str
      model: str
      instance_key: str
      prompts: list[Literal["point", "box"]]
      is_default: bool = False

  class CanvasImageSegmentCapabilitiesOut(StrictModel):
      available: bool = False
      default_config_id: int | None = None
      using_owner_default: bool = False
      prompts: list[Literal["point", "box"]] = Field(default_factory=list)
      models: list[CanvasImageSegmentModelOut] = Field(default_factory=list)
  ```
- 服务逻辑（D2 零迁移候选探测）：
  1. 短只读事务：校验画布访问（`canvas_svc.get_canvas(..., write=False)`）；检查 `project_access.require_project(db, actor_id, series.project_id, "ai.use")`（查看者或无 AI 权限直接返回 `available=False`）。
  2. 查询操作人全部 `AIConfig(user_id=actor_id, model_type="image_tool")`：
     - 若操作人**有**本人 `image_tool` 配置：过滤出 `provider in GENERIC_PROVIDERS`（跳过 `stability`）；读取 `DramaCanvasModelPreference.image_remove_bg_config_id`（仅作排序优先键，不新增列），按 `(id == remove_bg_pref_id, is_default, -id)` 降序排列，最多探测前 8 个配置；在释放事务前把必要只读字段与密文取出。
     - 若操作人**完全没有**本人 `image_tool` 配置：检查 `resolve_access` 的 `allow_owner_ai`，若作者已授权则查作者默认 `image_tool` 配置（`order_by(is_default.desc(), id.desc()).limit(1)`）；若其 `provider in GENERIC_PROVIDERS` 则纳入单一作者候选探测。
  3. **`await db.rollback()`**（绝不在网络探测期间持有 DB 事务或连接锁）。
  4. 并发调用 `GenericImageToolClient(..., timeout=min(4.0, settings.ai_request_timeout)).probe_capabilities()`（逐个捕获 `AIProviderError` / `ValueError` / `AIEndpointError`，单点故障视为未声明，不致整接口报错）。
  5. 组装返回：
     - 本人路径：`models` 仅保留 `parse_segment_capability(declared).available == True` 的配置（按步骤 2 优先级保序）；若非空，`available=True`、`default_config_id=models[0].id`、`prompts=list(models[0].prompts)`。
     - 作者授权回退路径：若作者默认配置声明了 `segment`，返回 `available=True, default_config_id=None, using_owner_default=True, prompts=list(cap.prompts), models=[]`（**零泄露**作者配置 ID、名称、厂商、模型名、地址）。

### 4.2 同步分割接口：`POST /api/v1/plugins/drama/canvases/{cid}/nodes/{nid}/segment-image`

- 路由挂在 `backend/app/plugins/drama/api/canvas.py`，鉴权 `EditorUser`，注入 `DbDep, CipherDep, FactoryDep, SettingsDep`。
- 请求 Schema（`CanvasImageSegmentRequest`, `StrictModel`）：
  - `prompts: list[CanvasSegmentPointPrompt | CanvasSegmentBoxPrompt]`（`min_length=1, max_length=32`，discriminated union by `type`，严格校验有限数、禁 `bool`、`[0, 1]` 范围、`w > 0, h > 0, x + w <= 1, y + h <= 1`）；
  - `result_id: PositiveId | None = None`；
  - `ai_config_id: PositiveId | None = None`；
  - `expected_config_instance_key: UUIDStr | None = None`。
- 响应 Schema（`CanvasImageSegmentOut`, `StrictModel`）：
  - `mask_data_url: str`（`data:image/png;base64,...`，8 位单通道 `L` PNG，与源图同宽高）
  - `width: int`
  - `height: int`
  - `input_downscaled: bool = False`
  - `model_source: Literal["actor", "owner"] = "actor"`
- 执行步骤与安全守卫：
  1. 校验 `authz.actor_snapshot`（防陈旧身份）。
  2. 短事务：`canvas_svc.get_canvas_node(db, actor_id, canvas_id, node_id, write=True)`（查看者 403、非成员 404），校验 `src.type == "image"` 与 `project_access.require_project(..., "ai.use")`。
  3. 调用公共 `load_canvas_image_source` 读取冻结源图字节（兼容普通节点指定 `result_id` / `current_result_id` 与引用节点 `look/scene/prop`，拒收引用节点携带 `result_id`），读取 `(src_w, src_h)` 与真实 `mime`。
  4. `resolve_project_model(db, actor_id, project_id, "image_tool", cipher=cipher, config_id=body.ai_config_id, allow_private=settings.allow_private_ai_endpoints, for_update=True)`；若传了 `expected_config_instance_key` 且与 `binding.config_instance_key` 不符，抛 `409 ConflictError(..., extra={"code": "drama_model_changed"})`。
  5. `validate_image_tool_capability(binding.provider, binding.model, "segment", width=src_w, height=src_h)`（Stability 等不支持厂商在零出站前即 400 `image_tool_capability` 拒收）。
  6. 读取 `stamp = await ai_dispatch.read_visibility_stamp(db, project_id)`，构建 `guard = collaboration_ai_guard.for_http(...)`，提取 `maker = ai_dispatch.visibility_sessionmaker(db)` 后立即 **`await db.rollback()`**。
  7. `bound = await guard.prepare_provider(maker, factory, request_timeout=settings.ai_request_timeout, usage_kind="drama.canvas_segment")`，调用 `await bound.provider.segment_image(ImageInput(src_bytes, src_mime), bound.model, options=segment_options)`。
  8. 对返回值执行 `verify_segment_mask_output(result, (src_w, src_h))`（再次验证字节上限、单通道灰度、尺寸与源图一致、非空，并规整为单通道 `L` PNG，确保替身与真实提供方行为一致）。
  9. 返回前重新校验原权限、协作授权、配置身份与可见性戳（`require_project(..., for_update=True, grant_identity=...)` + `revalidate_project_model(..., lock_config=True)` + `require_visibility_stamp`），随后返回 `CanvasImageSegmentOut`。

---

## 5. 前端交互与蒙版合成设计

### 5.1 主题配色（`frontend/src/theme/palette.ts`）
在 `ThemePalette` 新增 `canvasSegment: CanvasSegmentPalette`（浅色与暗色两套完整配置，零硬编码色值，保证 `noHardcodedColors.test.ts` 通过）：
- `positiveFill` / `positiveStroke`（正样本绿系高对比色）
- `negativeFill` / `negativeStroke`（负样本红系高对比色）
- `boxStroke` / `boxFill`（框选虚线与半透明填充）
- `markerText` / `markerRing`（点标记内 `+`/`−` 符号与高对比描边环）

### 5.2 纯函数与状态模块（新建 `frontend/src/plugins/drama/canvas/imageSegment.ts`）
无 React / DOM 依赖，便于 Vitest 全覆盖单测：
- 提示坐标归一化与校验：`pointerToNormalized(clientX, clientY, rect)`、`normalizeDragBox(start, end, rect)`（最小有效拖拽尺寸过滤微抖，防零面积框）、`formatSegmentPromptSummary(prompts)`、`canSubmitSegment(prompts, segmenting)`。
- 提示编辑操作：`addPointPrompt`、`setBoxPrompt`（同一轮标记中重新拖拽新框自动替换待识别框，保留已有正/负点；`undoLastPrompt` 按操作顺序撤销最近一个点或框；`clearPrompts`）。
- 蒙版动作栈与二值覆盖状态模型：
  ```ts
  export type MaskAction =
    | { kind: 'stroke'; tool: 'brush' | 'eraser'; radius: number; points: Array<{ x: number; y: number }> }
    | { kind: 'segment_mask'; id: string; width: number; height: number; pixels: Uint8ClampedArray }
  ```
  - `hasMaskCoverage(actions, inverted)`: `actions.length > 0 || inverted`（修复当前 `strokes.length === 0` 无法导出纯智能选区或纯反选蒙版的限制）。
  - `maskImageDataToAlpha(rgbaData: Uint8ClampedArray): Uint8ClampedArray`: 从解码后的单通道灰度 PNG（`R >= 128`）提取二值选区掩码（`255` = 选中，`0` = 未选）。
  - `hasSelectedPixel(alpha: Uint8ClampedArray): boolean`: 导出前二次确认非空选区（避免用户用橡皮全擦光后才由后端报 400）。
- 能力辅助：`activeSegmentPrompts(caps, selectedConfigId)`、`selectedSegmentModel(caps, selectedConfigId)`。

### 5.3 二值硬边双阶段蒙版合成（`CanvasImageStudioModal.tsx`）
将当前直接用 `globalAlpha = 0.48` 叠画到 `maskCanvasRef` 的渲染改造为**离屏二值覆盖层 → 可见半透明展示 / 硬边导出**：
1. 离屏 `coverageCanvas`（尺寸 `naturalSize.w × naturalSize.h`）：
   - 按 `maskActions` 顺序严格以不透明 `alpha=1` 合成：
     - `brush`：`source-over` 绘制实心圆角路径；
     - `segment_mask`：将其二值位图以 `imageSmoothingEnabled = false`（最近邻，保持硬边）用 `source-over` 叠加；
     - `eraser`：`destination-out` 实心擦除（可擦掉任意先前画笔或智能选区区域）。
   - 若 `inverted === true`，末尾以 `globalCompositeOperation = 'xor'` 覆盖整幅不透明矩形，翻转选中与未选中区域。
2. 可见展示画布 `maskCanvasRef`：
   - 清空后把 `coverageCanvas` 按 `palette.danger` 着色、`globalAlpha = 0.48` 一次性绘制出来（彻底消除笔触与智能选区重叠处的双倍透明度色块，且 `style.filter = blur(...)` 羽化预览照常工作）。
3. 导出 `exportMaskDataUrl()`：
   - 检查 `coverageCanvas` 存在至少 1 个选中像素（否则提示「请先标记需要重绘的区域」）；
   - 新建输出画布，先铺不透明保护色，再以 `destination-out` 绘制 **100% 不透明的 `coverageCanvas`** → 严格产出选区 `alpha = 0`、保留区 `alpha = 255` 的硬边 PNG（完美对齐 `TODOS.md:519`「模型仍收到硬边蒙版」与服务端 `composite_feathered_inpaint`）。

### 5.4 局部重绘页智能选区 UI（`CanvasImageStudioModal.tsx`）
- **能力探测时机**：弹窗挂载（`open` 为真）且 `(imageToolConfigs.some(generic) || imageToolOwnerFallback)` 时异步请求 `canvasApi.imageSegmentCapabilities(canvasId)`（带 `AbortController` 与 `aliveRef`，弹窗卸载自动取消）；探测期间不阻塞画笔涂抹；`available === false` 时不渲染任何智能选区入口。
- **工具栏扩展**：
  - `inpaint` 模式主工具栏 `Radio.Group`：
    - 始终展示：`画笔涂抹`、`橡皮擦`；
    - 当当前选定分割模型声明包含 `point` 时追加：`点击选区`；
    - 当当前选定分割模型声明包含 `box` 时追加：`框选选区`。
  - 当切换到 `点击选区` / `框选选区` 或存在待识别提示时，在工具栏下方展开紧凑智能选区操作条：
    - 点击模式极性切换：`+ 正向点` / `− 负向点`（支持左键正向、右键或 `Alt+左键` 负向快捷打点，右键在画布上 `preventDefault`）；
    - 待识别提示计数与快捷操作：`撤销标记`、`清空标记`、`识别选区`（主按钮，loading 态，支持回车触发）；
    - 多模型切换：若 `segmentCaps.models.length > 1`，展示紧凑 `分割模型` `<Select>`；若 `using_owner_default`，展示 `作者授权` 标签；
    - 独立错误 `<Alert type="error">`（紧邻操作条，失败时清晰提示原因，保留现有 `maskActions` 与待识别提示，切回画笔不丢稿）。
- **交互叠加层**：
  - 在 `.drama-canvas-inpaint-layer` 内叠加 `<svg className="drama-canvas-segment-overlay">`（`viewBox="0 0 1000 1000"` + `preserveAspectRatio="none"` 或像素级 `naturalSize` 坐标系），绘制正/负圆点标记（含 `+`/`−` 符号）、已放置框选矩形与实时拖拽选框，全部颜色取自 `palette.canvasSegment`。
- **请求并发与防乱序**：
  - `segmenting === true` 时禁用重复点击「识别选区」、禁用切模型与提交精修任务；持有 `segmentAbortRef` 与递增请求代次，弹窗关闭时中止请求并忽略迟到响应。
- **CanvasPage.tsx 接入**：
  - 给 `CanvasImageStudioModal` 新增传入 `canvasId={cid}`（并确保 `CanvasPage` 传递 `imageToolConfigs` 与 `imageToolOwnerFallback` 现状不变）。

---

## 6. 兼容性、安全与回滚

| 维度 | 保障措施 |
| --- | --- |
| 数据库与单书备份 | 零迁移（保持 `0099` / 备份 `v28`），无表结构变更，零回滚数据风险 |
| SSRF 与密文安全 | 能力探测与分割执行均强制 `ensure_endpoint_allowed` / `guard_target`、`follow_redirects=False`、`trust_env=False`、流式限额、`private_http_logging()`、错误文案零回显密钥/URL/厂商原文 |
| 协作权限与计费隔离 | 探测与执行分别校验 `ai.use` / 画布写权限；执行采用 `for_http` + 外呼前 `db.rollback()` + 返回前复验授权与可见性戳；作者授权回退在能力接口零泄露作者配置详情，用量归属作者 |
| 已有能力零回归 | 仅扩展 `image_tool` `segment` 路径；未声明 `segment` 的服务与无 `image_tool` 账号界面与现网完全一致；既有抠图/超分 `kind="drama.canvas"` 与 `inpaint` 羽化逻辑零回归 |
| 前端包体与主题规范 | 不新增第三方依赖，全部代码留在画布懒加载分包；全部新配色入 `palette.ts`（明暗双主题），通过 `noHardcodedColors.test.ts` |

回滚策略：直接回退代码提交即可，无需执行任何 Alembic 降级或数据清理。
