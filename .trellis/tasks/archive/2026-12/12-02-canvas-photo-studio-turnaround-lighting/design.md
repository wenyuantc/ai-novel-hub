# 技术设计：37. 专业摄影控制面板（一键角色三视图与电影灯光控制器）

## 1. 架构与分层边界

沿用短剧画布既有分层架构（`api/canvas.py` → `services/canvas_*.py` → `canvas_handler.py` / `canvas_models.py`），零数据库迁移、零重型外部依赖：

```
前端（懒加载画布 chunk）
├── theme/palette.ts                      ← 唯一颜色源：新增 canvasLighting 明暗配色 + kelvinToColor()
├── canvas/types.ts                       ← CharacterSheetMode / CanvasLightingSettings / ImageEditMode('lighting') / TaskOut 透传
├── canvas/lighting.ts                    ← 纯逻辑：5 大电影预设、色温/方位/俯仰中文描述、模型画幅能力提示
├── canvas/CanvasLightingControls.tsx     ← 可复用 2D 球面三灯拖拽台 + 预设/色温/光比面板（不可变状态更新）
├── canvas/CanvasLightingModal.tsx        ← 独立电影布光弹窗（Relight 与仅保存节点参数；提交期锁定关闭）
├── canvas/CanvasCharacterSheetModal.tsx  ← 一键角色三视图 / 2×2 多表情设定表弹窗（含模型画幅提示与自定义 4 表情）
├── canvas/CanvasImageStudioModal.tsx     ← 新增第 5 标签页 lighting（复用 CanvasLightingControls）
├── canvas/CanvasDirectorRigModal.tsx     ← 新增可选「叠加电影布光」折叠区（复用 CanvasLightingControls）
├── canvas/model.ts / history.ts / layout.ts / controller.ts ← 统一深拷贝、三方合并 reconcileServerCanvas、工作流抽取
├── canvas/useCanvasTasks.ts / taskState.ts                  ← 提交后显式登记 trackSubmittedTask + 终态防卡 pending
└── canvas/CanvasNodes.tsx / NodeDetails.tsx / CanvasContextMenu.tsx / CanvasPage.tsx / workflowPresets.ts

后端（backend/app/plugins/drama）
├── canvas_schemas.py                     ← 布光/三视图/切图 Schema 与严格跨字段校验
├── services/canvas_lighting.py           ← 5 预设常量 + describe_lighting + build_lighting_prompt(relight=True|False)
├── services/canvas_character_sheet.py    ← 角色默认造型图回退解析、设定表提示词、锁外预检与调用中央 create_task
├── services/canvas_image_edit.py         ← 源图比例推断、模型能力校验、锁外预检与调用中央 create_task
├── canvas_handler.py                     ← 单一受理事务原子创建派生节点/写 settings/递增 revision/预留 result + 重试复用目标节点
├── services/canvas.py                    ← 扩展 _active_node_task 与 delete_result 保护派生编辑任务的源节点与源结果
├── services/canvas_storyboard.py         ← 扩展 3×1 切图、result_id 锁内校验、auto_trim_border=False 零串栏与低分辨率告警
├── services/canvas_fingerprint.py & canvas_run.py ← generated + edited(lighting/character_sheet) 双源过期指纹与生图注入
├── agent_tools.py                        ← AgentNodeSettings 同步支持 lighting / sheet_mode / grid_rows=1..3
└── api/canvas.py                         ← 新增 POST /canvases/{cid}/nodes/{nid}/character-sheet
```

---

## 2. 数据契约与校验规则

### 2.1 结构化布光模型（`canvas_schemas.py`）

```python
LightingPresetKey = Literal[
    "custom", "rembrandt", "butterfly", "cyber_neon", "golden_hour", "low_key"
]
LightingContrastRatio = Literal["1:1", "2:1", "4:1", "8:1", "16:1"]
LightingGelColor = Literal["none", "warm_amber", "cool_blue", "cyan", "magenta", "red", "emerald"]
CharacterSheetMode = Literal["turnaround_3view", "expression_2x2"]
ImageEditMode = Literal["inpaint", "outpaint", "upscale", "remove_bg", "camera_angle", "lighting"]


class CanvasLightSource(StrictModel):
    enabled: bool = True
    azimuth: Annotated[float, Field(ge=-180.0, le=180.0, allow_inf_nan=False)] = 45.0
    elevation: Annotated[float, Field(ge=-30.0, le=85.0, allow_inf_nan=False)] = 35.0
    intensity: Annotated[int, Field(strict=True, ge=0, le=100)] = 85
    kelvin: Annotated[int, Field(strict=True, ge=2700, le=8000)] = 5600
    gel: LightingGelColor = "none"


class CanvasLightingSettings(StrictModel):
    preset: LightingPresetKey = "custom"
    contrast_ratio: LightingContrastRatio = "4:1"
    ambient_kelvin: Annotated[int, Field(strict=True, ge=2700, le=8000)] = 5600
    key: CanvasLightSource = Field(
        default_factory=lambda: CanvasLightSource(
            enabled=True, azimuth=45.0, elevation=35.0, intensity=90, kelvin=4500, gel="none"
        )
    )
    fill: CanvasLightSource = Field(
        default_factory=lambda: CanvasLightSource(
            enabled=True, azimuth=-50.0, elevation=15.0, intensity=40, kelvin=5600, gel="none"
        )
    )
    rim: CanvasLightSource = Field(
        default_factory=lambda: CanvasLightSource(
            enabled=True, azimuth=-135.0, elevation=45.0, intensity=70, kelvin=6800, gel="none"
        )
    )
    keep_subject: bool = True

    @model_validator(mode="after")
    def check_at_least_one_light(self):
        if not any(light.enabled and light.intensity > 0 for light in (self.key, self.fill, self.rim)):
            raise ValueError("电影布光至少需要启用一盏光强大于 0 的光源")
        return self
```

- **Gemini Schema 兼容**：全模型仅使用字符串 `Literal`、基础数值与嵌套模型（无整数 `Literal`），已验证可被当前 Gemini SDK 直接解析，供 `AgentNodeSettings` 复用。

### 2.2 `CanvasNodeSettings`、`AgentNodeSettings` 与合法网格规则

- 合法宫格/设定表尺寸集合：`VALID_GRID_SHAPES = {(3, 1), (2, 2), (2, 3), (3, 2), (3, 3)}`。
- `CanvasNodeSettings`（`image` 节点白名单）：`aspect_ratio`、`ai_config_id`、`candidate_count`、`grid_cols`（`Literal[2, 3]`）、`grid_rows`（`Literal[1, 2, 3]`）、`sheet_mode`（`CharacterSheetMode`）、`lighting`（`CanvasLightingSettings`）。
  - 校验：`grid_rows == 1` 时必须 `grid_cols == 3`；若同时提供 `grid_cols` 与 `grid_rows` 须属于 `VALID_GRID_SHAPES`。
  - 非 `image` 节点提交 `lighting` / `sheet_mode` / `grid_cols` / `grid_rows` 一律 422（备份导入 400）。
- `AgentNodeSettings` 同步扩展 `grid_rows: int | None = Field(default=None, ge=1, le=3)`、`sheet_mode: CharacterSheetMode | None = None`、`lighting: CanvasLightingSettings | None = None`。

### 2.3 HTTP 接口契约

1. **一键角色三视图 / 设定表**：`POST /api/v1/plugins/drama/canvases/{cid}/nodes/{nid}/character-sheet`（202）
   - 请求 `CanvasCharacterSheetRequest`：
     - `sheet_type: CharacterSheetMode = "turnaround_3view"`
     - `result_id: PositiveId | None = None`（仅普通图片节点可选指定源结果版本）
     - `prompt: Annotated[str, Field(max_length=4000)] = ""`
     - `expressions: list[Annotated[str, Field(min_length=1, max_length=32)]] | None = Field(default=None, min_length=4, max_length=4)`（仅 `expression_2x2` 可传，清理控制字符与首尾空白后须非空）
     - `aspect_ratio: ImageAspectRatio | None = None`（默认：`turnaround_3view` → `"16:9"`，`expression_2x2` → `"1:1"`）
     - `output_mode: Literal["new_node", "new_version"] = "new_node"`（引用节点强制 `"new_node"`）
     - `ai_config_id: PositiveId | None = None`
     - `expected_config_instance_key: UUID-pattern | None = None`
   - 响应 `CanvasCharacterSheetOut`：
     - `node_id: str`、`sheet_type: CharacterSheetMode`、`cols: Literal[2, 3]`、`rows: Literal[1, 2]`、`panel_labels: list[str]`
     - `task_id: int`、`task_key: str`、`task: TaskOut`（完整任务快照，供前端立即显式登记并处理短任务竞态）
     - `canvas: CanvasDetailOut`（任务提交后重读，含目标节点及 `pending latest_result`）

2. **图像精修与重打光**：`POST /api/v1/plugins/drama/canvases/{cid}/nodes/{nid}/edit-image`（202，向后兼容）
   - `CanvasImageEditRequest` 新增 `mode="lighting"` 与 `lighting: CanvasLightingSettings | None = None`：
     - `mode == "lighting"` 必填 `lighting`；`mode == "camera_angle"` 可选 `lighting`；其他模式传非空 `lighting` 抛 422。
   - `CanvasImageEditOut` 保持既有字段（`node_id`, `task_id`, `task_key`, `mode`, `canvas`），新增可选 `task: TaskOut | None = None`（后端始终填充完整 `TaskOut`）。

3. **M2 宫格 / 设定表切图**：`POST /api/v1/plugins/drama/canvases/{cid}/nodes/{nid}/split-grid`（201，向后兼容）
   - `CanvasSplitGridRequest` 扩展：
     - `cols: Literal[2, 3] = 3`、`rows: Literal[1, 2, 3] = 3`（校验 `(cols, rows) in VALID_GRID_SHAPES`）
     - `result_id: PositiveId | None = None`（缺省取 `src.current_result_id`；指定时须属于 `src.id` 且 `status == "ready"`，防并发切换版本切错图）
     - `panel_labels: list[ShortTitle] | None = Field(default=None, max_length=9)`（提供时长度须等于 `cols * rows`）
     - `auto_trim_border: bool = True`（分镜接触表默认 `True`；无边框设定表前端显式传 `False`）
     - `trim_margin_ratio: Annotated[float, Field(ge=0.0, le=0.08)] = 0.02`（无边框设定表前端传 `0.0`）
   - `CanvasSplitGridOut` 保持既有字段，新增 `warnings: list[str] = Field(default_factory=list)`（当任一切片单边 `< 256px` 时给出清晰低分辨率提示）。

---

## 3. 核心架构：单一受理事务、锁序、忙碌保护与重试

### 3.1 原子受理流程（解决 C1 & W1，对齐 `canvas_video_erase_handler.py` 与中央锁序）

`start_image_edit` 与 `start_character_sheet` 严禁在 `task_service.create_task` 之前写入或提交任何画布节点/`settings`/`revision`！统一三段式协议：

1. **阶段 1 — 只读输入收集与静态校验（短只读事务，随后 `await db.rollback()` 释放）**：
   - 校验 `actor_snapshot`；只读加载 `series`、`canvas`、`source` 节点；校验权限（`content.edit` + `ai.use`）、节点类型与源图可用性；
   - 解析 `source_object_id`、`from_result_id`（普通节点）及角色默认造型回退（若 `ref_type="look"` 且非默认造型无图）；
   - 读取源图字节做模式前置校验（`inpaint` 蒙版对齐、`outpaint` 边距校验、`lighting` 读取真实像素 `(w, h)` 推断画幅）；
   - 构造纯数据 `edit_spec`（冻结 `mode`、`from_node_id`、`from_result_id`、`from_ref_type`、`from_ref_id`、`source_object_id`、`output_mode`、`prompt`、`aspect_ratio`、`lighting`、`sheet_type`、`cols`、`rows`、`panel_labels` 等），**释放只读事务 `await db.rollback()`**。
2. **阶段 2 — 锁外模型预检与受理证明（遵守 `admission.py:106` & `project_ai_config.py:775` 锁序）**：
   - `model = await project_ai_config.preflight_project_model(..., for_task_admission=True)`；
   - 核验 `expected_config_instance_key`（不符抛 409 `drama_model_changed`）；
   - 执行 **模型 × 参考图 × 画幅能力预检**（`validate_image_model_capability(model.config.provider, model.config.model, has_references=True, has_mask=..., aspect_ratio=resolved_ratio)`），不兼容立即抛 400（不进受理锁、不改画布）；
   - `proof = await prepare_task_admission(ctx, actor, KIND, params, model_preflight=model)`。
3. **阶段 3 — 中央单一受理事务（`task_service.create_task` → `CanvasHandler.validate_and_claim`）**：
   - 中央 `create_task` 按 `User → visibility → project → config` 完成认证、维护态、插件启用与模型绑定消费后，调用 `CanvasHandler.validate_and_claim`；
   - 在 `require_project(..., for_update=True, visibility_write=True, grant_identity=...)` 写锁内原子执行：
     1. 重读 `series`、`canvas`、`source` 节点，校验归属、`source.ref_type`/`source.ref_id` 未变；
     2. 重验源媒体有效：普通节点验证 `from_result_id` 仍属 `source.id` 且 `status == "ready"` 且 `media_object_id == source_object_id`；引用节点重验引用未删且选定媒体仍为 `source_object_id`；均通过 `videos.require_object` 核验媒体归属；
     3. 重验模型能力（以 `admission.config` 实态为准）与 `ai_media_billing.check_image_budget(db, identity, now=now, count=1)`；
     4. 决定目标节点：
        - 若 `output_mode == "new_version"`（且 `source.ref_type is None`）：校验 `require_nodes_idle(db, project.id, [source.id])`、校验 `max_results_per_node`；若携带 `lighting` 则原子更新 `source.settings = {**(source.settings or {}), "lighting": lighting_dict}`（或 `character_sheet` 更新 `grid_cols/grid_rows/sheet_mode`）并 `canvas.revision += 1`；
        - 若 `output_mode == "new_node"`（或 `source.ref_type is not None`）：校验 `max_nodes_per_canvas`，在**当前事务内**创建 `fork_node`（带初始 `settings`：`aspect_ratio`、`ai_config_id`、`lighting` 或 `grid_cols/grid_rows/sheet_mode`）+ `DramaCanvasEdge(source_id=source.id, target_id=fork_node.id, role="reference")` 并 `canvas.revision += 1`；
     5. 在目标节点上创建 `DramaCanvasResult(kind="image", status="pending", source="edited", params=frozen_snapshot)`，返回 `TaskSpec(project.id, None, f"drama.canvas_node:{target.id}", title, payload)`；
     6. `create_task` 写入 `Task`、回调 `bind_queued` 写 `row.task_id = task.id` 后统一 `commit`！
   - 任何一步抛异常，SQLAlchemy 整事务回滚：**绝对零孤儿节点、零残留 `settings` 修改、并发双请求严格串行化（后者 409 `canvas_node_busy` 且零写入）**。
4. **阶段 4 — 响应读取**：`create_task` 返回 `task_out` 后，调用 `canvas_svc.read_canvas(db, actor_id, canvas_id)`，返回包含 `task=task_out`、`node_id=target_node_id` 与最新 `canvas` 的响应。

### 3.2 重试契约（`CanvasHandler.validate_retry`）

- 当用户重试失败/取消的派生 `edit_spec` 任务（`task.input` 中已存在 `target_node_id`）：
  - 在 `validate_retry` 中复用原 `target_node_id`（不再次 `output_mode="new_node"` 克隆第二个节点！）；
  - 锁内重验 `target` 节点仍存在同画布且空闲、原 `source_object_id` 及来源结果仍有效、预算与模型绑定未变，直接在原 `target` 上预留新 `pending` 结果，不递增 `canvas.revision`。

### 3.3 源节点与源历史忙碌保护（解决 W2）

- **扩展 `backend/app/plugins/drama/services/canvas.py:_active_node_task`**：
  - 查询活动 `Task`（`status IN ('queued','running','paused')`）时，除 `Task.resource_key.in_(keys)`（锁定目标节点）与既有 `drama.canvas_video_erase` 源节点分支外，新增 `drama.canvas` 编辑源保护条件：
    `and_(Task.kind == "drama.canvas", Task.input["edit_spec"]["from_node_id"].as_string().in_(node_ids))`（当参数 `include_edit_sources=True` 时生效）。
- **调用策略**：
  - `delete_node` / `delete_canvas`（经 `require_nodes_idle`）传入 `include_edit_sources=True`：只要源节点存在任何排队/运行中的派生图像精修、重打光或三视图任务，禁止删除源节点（409 `canvas_node_busy`）。
  - `delete_result`（`canvas.py:867`）：检查目标结果所属节点是否存在活动 `drama.canvas_video_erase` 或活动 `drama.canvas` 编辑任务引用了该结果（`from_result_id == row.id` 或当 `from_result_id` 为空时匹配 `from_object_id == row.media_object_id`），命中则拒绝删除（409 `canvas_node_busy`）；终态或取消后立即可删。
  - 发起普通 `new_node` 派生编辑本身不把源节点视为“不可读取”（同一只读造型节点可连续派生不同视角，但排队/运行期间不可删除源节点或源图）。

---

## 4. 关键算法与规则细节

### 4.1 画幅推断与“模型 × 参考图 × 画幅”能力矩阵（解决 W7 & W8）

1. **像素比例推断（`canvas_image_edit.py`）**：
   - `SUPPORTED_RATIOS = {"1:1": 1.0, "16:9": 16/9, "9:16": 9/16, "4:3": 4/3, "3:4": 3/4}`。
   - `infer_aspect_ratio_from_size(w, h, rel_tol=0.04)`：按实际像素比 `w / h` 查找最接近标准画幅；误差 `<= 4%` 返回对应标准画幅，否则返回 `None`。
   - 对 `mode == "lighting"`：若请求省略 `aspect_ratio`，取源图真实像素 `(w, h)` 的推断值；若返回 `None`，抛 400 `"源图片尺寸（{w}×{h}）不符合标准画幅比例，请在重打光面板中显式选择目标画幅"`，绝不以 `None` 回退到 OpenAI 兼容的 `1024×1536` 竖图！
2. **模型能力前置矩阵（`backend/app/ai/image_capabilities.py` 或 `canvas_run.py` 共享纯函数，复用 `openai_compat.py:30-38, 192-204` 与 `gemini.py:252-258` 规则）**：
   - `provider == "openai_compat"`：
     - `model.lower() in ("dall-e-2", "dall-e-3")` 且 `has_references` → 拒绝（请换用支持参考图的图片模型）；
     - `model.lower() == "dall-e-3"` 且 `has_mask` → 拒绝；
     - `aspect_ratio not in (None, "1:1")` 且 `model.lower().startswith(("gpt-image-1", "dall-e-"))` → 拒绝并明确提示切换 `1:1` 或支持多画幅的参考图模型（如 Gemini 原生生图模型）。
   - `provider == "gemini"`：
     - `"imagen" in model.lower()` 且 `(has_references or has_mask)` → 拒绝（请换用 Gemini 原生生图模型）。
   - 前端在 `CanvasCharacterSheetModal` 与 `CanvasLightingModal` 复用同等判定函数，在用户选定模型与画幅时实时显示内联提示与一键切 `1:1` 按钮。

### 4.2 无边框设定表零串栏切图与分辨率检查（解决 W9 & S2）

- `slice_grid_image(image_bytes, *, cols=3, rows=3, trim_margin_ratio=0.02, auto_trim_border=True)`：
  - 校验 `(cols, rows) in VALID_GRID_SHAPES`。
  - 仅当 `auto_trim_border=True` 时执行 `_auto_trim_outer_border`；当 `auto_trim_border=False`（设定表无边框直切）时，保留原图完整画布坐标，严格按 `x0 = round(c * w / cols) + pad_x`、`x1 = round((c + 1) * w / cols) - pad_x` 切分。
  - 当 `auto_trim_border=False` 且 `trim_margin_ratio=0.0` 时，对 `600×200` 白底无框三视图产出三张严格 `[0,200)`、`[200,400)`、`[400,600)` 切片，零串栏像素。
  - 分辨率检查：保留每格硬下限 `>= 16px`（兼容既有 M2 轻量测试）；若 `spawn_videos=False` 且切出图片存在宽或高 `< 256px`，在 `CanvasSplitGridOut.warnings` 中追加清晰提示 `"部分切分参考图分辨率较低（W×H），建议放大或更换更高清底图后再作角色参考"`。

### 4.3 `generated` 与 `edited` 双源依赖指纹（解决 W6）

- `canvas_fingerprint.py`：
  - `_STALE_RELEVANT_SETTINGS` 新增 `"lighting"`（`generated` 图片结果修改布光立即过期）。
  - 新增纯函数 `compute_edit_lighting_fingerprint(source_object_id: str | None, lighting: dict | None, *, include_source: bool)` 与 `compute_character_sheet_fingerprint(source_object_id: str | None)`。
  - `DramaCanvasResult.params` 写入：
    - `lighting` / `camera_angle+lighting` 结果：`fingerprint_kind = "edit_lighting"`、`lighting = lighting_dict`、`from_node_id`、`from_object_id`；
    - `character_sheet` 结果：`fingerprint_kind = "edit_character_sheet"`、`from_node_id`、`from_object_id`、`sheet_type`、`cols`、`rows`、`panel_labels`。
  - `compute_canvas_stale_map` 对 `cur.source == "edited"` 的处理：
    - `fingerprint_kind == "edit_lighting"`：
      - 对比 `cur.params.get("lighting")` 与当前 `node.settings.get("lighting")`（规范化 JSON 相等）；若不一致 → `(True, "电影布光参数已变更，建议重新打光")`；
      - 若 `from_node_id != node.id`（派生节点）且 `from_node_id` 仍在上游入边中，对比上游有效 `media_object_id` 与冻结 `from_object_id`；若变化 → `(True, "上游参考图已变更，建议重新打光")`；
      - 当 `from_node_id == node.id`（`new_version` 覆盖），绝不拿节点自身新生成的 `current_result.media_object_id` 对比 `from_object_id`，避免任务完成瞬间自标过期！
    - `fingerprint_kind == "edit_character_sheet"`：
      - 若 `from_node_id != node.id` 且上游入边中存在 `from_node_id`，对比上游有效 `media_object_id` 与冻结 `from_object_id`；若上游角色默认造型图已更新 → `(True, "角色参考造型图已更新，建议重新生成设定表")`。

### 4.4 5 套电影布光预设参数与提示词映射

坐标系与 `CanvasDirectorRigModal` 一致（`0°` = 正前镜头侧、`-90°` = 左侧、`+90°` = 右侧、`±180°` = 背面）：

| 预设 | `preset` | 光比 | 主光 Key (az/el/int/K/gel) | 补光 Fill (az/el/int/K/gel) | 轮廓光 Rim (az/el/int/K/gel) |
| --- | --- | --- | --- | --- | --- |
| 伦勃朗光 | `rembrandt` | `4:1` | `+45° / +45° / 90% / 4200K / none` | `-55° / +15° / 25% / 5600K / none` | `-145° / +40° / 35% / 5200K / none` |
| 蝴蝶光 | `butterfly` | `2:1` | `0° / +55° / 90% / 5200K / none` | `0° / -15° / 50% / 5400K / none` | `180° / +45° / 45% / 5600K / none` |
| 赛博双色霓虹 | `cyber_neon` | `8:1` | `+70° / +20° / 90% / 3200K / magenta` | `-45° / 0° / 20% / 7600K / cool_blue` | `-115° / +30° / 95% / 8000K / cyan` |
| 黄金时刻逆光 | `golden_hour` | `4:1` | `+35° / +20° / 75% / 3200K / none` | `-40° / +10° / 40% / 4800K / none` | `-150° / +18° / 100% / 2800K / warm_amber` |
| 低调悬疑 | `low_key` | `16:1` | `+85° / +30° / 95% / 5800K / none` | 关闭 (`enabled=False`) | `-130° / +50° / 65% / 7800K / cool_blue` |

---

## 5. 前端数据一致性、任务订阅与 UI 交互设计

### 5.1 统一深拷贝、历史隔离与三方快照合并（解决 W3 & W10）

1. **统一克隆与规范化比较（`model.ts`）**：
   - 导出 `cloneNodeSettings(s)`（深拷贝 `lighting` 及 `key`/`fill`/`rim`）、`cloneCanvasOp(op)`（按 op 类型深拷贝 `settings`/`timeline`）与 `canonicalSerialize(v)`（递归键排序，供 `sameSettings` 使用）。
   - 全部 6 处边界切换为深拷贝：`model.ts`（`cloneCanvas`/`applyOpLocally`/`coalesceOps`/`buildForceOverwriteOps`）、`history.ts`（`buildInverseOps:108,128` 与 `CanvasHistory.record:351,373`）、`layout.ts`（`captureSubgraphClipboard:530`、`buildPasteClipboardOps`、`extractWorkflowGraph`、`buildWorkflowInsertOps`）以及 `controller.ts`（`enqueue` 入队即克隆）。
2. **带基线的服务端快照三方合并（`controller.ts`）**：
   - 新增 `reconcileServerCanvas(fresh: CanvasDetail, baseBeforeRequest: CanvasDetail)`：
     - 若本地无 `inFlightOps` 且无 `pendingOps`，直接接受 `fresh`；
     - 否则调用 `replayOpsOnServer(fresh, allOps, baseBeforeRequest, this.sources, this.limits)`：
       - 若 `replay.canAutoReplay` 为真，更新 `serverCanvas = fresh` 并保留未冲突的 `validOps`；
       - 若存在 `conflicts` 或 `droppedOps`（例如 `new_version` Relight 在途期间同节点又修改了 `settings`），进入既有 `CanvasConflictState` 冲突处理弹窗，绝不静默覆盖布光或画幅参数！
3. **弹窗提交期关闭锁定与两层快捷键阻断**：
   - `CanvasLightingModal`、`CanvasCharacterSheetModal`、`CanvasImageStudioModal`、`CanvasDirectorRigModal` 在 `submitting` 时统一设置 `closable={!submitting}`、`maskClosable={!submitting}`、`keyboard={!submitting}` 与 `cancelButtonProps={{ disabled: submitting }}`。
   - `CanvasPage.tsx` 将新弹窗开关状态同时接入 `CanvasPage.tsx:1592` 键盘监听与 `CanvasPage.tsx:2199` 传给 `CanvasGraph` 的 `shortcutsBlocked`（同步阻断 React Flow 的 `Backspace`/`Delete` 删除快捷键）。

### 5.2 显式任务登记与短任务防卡 `pending`（解决 W4）

- `useCanvasTasks.ts` 新增导出 `trackSubmittedTask(task: Task, nodeId: string, aliases?: readonly string[])`：
  - 若 `task.status` 已是终态（`succeeded`/`failed`/`cancelled`/`interrupted`），直接调用 `refreshRef.current()` 并提示失败原因（不卡在 pending）；
  - 若为活动任务（`queued`/`running`），立即 `useTasksStore.getState().track(task)` 并调用 `followTask(task, nodeId, aliases)` 建立 SSE 订阅；`followTask` 结束时自动 `refreshRef.current()`。
- `CanvasPage.tsx` 中 `handleSubmitImageEdit` 与 `handleSubmitCharacterSheet` 在发起前抓取 `baseCanvas = controller.getSnapshot().serverCanvas`，返回后先调用 `controller.reconcileServerCanvas(out.canvas, baseCanvas)`，再立即调用 `trackSubmittedTask(out.task, out.node_id)`！

### 5.3 结果驱动的一键设定表切图（解决 W5）

- 在 `model.ts` 新增纯函数 `resolveCurrentSheetMeta(node: CanvasNode)`：
  - 仅检查 `node.ref_type == null && node.type === 'image' && node.current_result?.status === 'ready' && Boolean(node.current_result.media_object_id)`；
  - 从 `node.current_result.params` 读取有效 `sheet_type`（`turnaround_3view` | `expression_2x2`）、`cols`、`rows`、`panel_labels`；无效则返回 `null`。
- `ImageCanvasNode` 与 `CanvasContextMenu` 仅在 `resolveCurrentSheetMeta(node)` 非空时渲染「拆分为 3 张参考图」/「拆分为 4 张表情图」，点击时传入 `{ cols, rows, result_id: node.current_result_id, spawn_videos: false, auto_trim_border: false, trim_margin_ratio: 0, panel_labels, group_title }`！

### 5.4 主题配色（`palette.ts`，严格零硬编码）

- `frontend/src/theme/palette.ts` 新增 `CanvasLightingPalette`（明暗两套）及导出 `kelvinToColor(kelvin: number, resolved: ResolvedTheme): string`，所有光源色标、色温渐变、色纸色块均来自 `palette.ts` 或 CSS token。

---

## 6. 兼容性、风险与回滚策略

- **零迁移、可秒级回滚**：无 DDL/Alembic 变更；按切片提交，可干净 `git revert`。
- **模型兼容与能力退化**：通过前置“模型 × 参考图 × 画幅”矩阵把能力错误前移到受理前与弹窗内联提示，避免空排队与静默裁图。
- **验收诚实边界**：严格区分自动化合同测试（FakeLLM + 真实 Provider 适配器合同 + Pillow 像素切片 + 前端单测）与真实视觉成图/浏览器人工验收，不在未跑真实模型成图时将真实视觉一致性标为已实测。
