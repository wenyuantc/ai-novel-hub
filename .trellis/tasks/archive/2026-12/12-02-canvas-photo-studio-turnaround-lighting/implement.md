# 实施计划：37. 专业摄影控制面板（一键角色三视图与电影灯光控制器）

> 执行原则：按薄切片（S1–S6）增量落地，**每个切片同步编写并运行对应单元测试与契约验证**（风险测试前移，不堆到末尾），最后执行全量门禁、浏览器验收清单与文档/规范同步。

---

## 实施切片清单

### S1. 后端契约、布光引擎、能力矩阵与双源指纹（含同期单测）
- [ ] 更新 `backend/app/ai/providers/base.py`：`ImageEditMode` 扩展支持 `"lighting"` 与 `"character_sheet"`。
- [ ] 更新 `backend/app/plugins/drama/canvas_schemas.py`：
  - 新增 `LightingPresetKey`、`LightingContrastRatio`、`LightingGelColor`、`CharacterSheetMode`、`CanvasLightSource`、`CanvasLightingSettings`（至少启用 1 盏光强 `> 0` 光源）；
  - 扩展 `ImageEditMode` 含 `"lighting"`、`CanvasNodeSettings`（`grid_rows: Literal[1, 2, 3]`、`sheet_mode`、`lighting` 与 `VALID_GRID_SHAPES` 校验）；
  - 扩展 `CanvasSplitGridRequest`（`rows: Literal[1, 2, 3]`、`result_id`、`panel_labels`、`auto_trim_border`）与 `CanvasSplitGridOut`（`warnings`）；
  - 扩展 `CanvasImageEditRequest`（`lighting` 与模式关联校验）与 `CanvasImageEditOut`（`task: TaskOut | None`）；
  - 新增 `CanvasCharacterSheetRequest` 与 `CanvasCharacterSheetOut`（含完整 `task: TaskOut`）。
- [ ] 新增 `backend/app/plugins/drama/services/canvas_lighting.py`：5 套电影布光预设、`describe_lighting`、`build_lighting_prompt(relight=True|False)`。
- [ ] 更新 `backend/app/plugins/drama/services/canvas_run.py` 与 `canvas_fingerprint.py`：
  - 新增共享纯函数 `validate_image_model_capability(provider, model, *, has_references, has_mask, aspect_ratio)`；
  - `assemble_inputs` 对含 `settings.lighting` 的 `image` 节点自动附加布光提示词（保留主体非空守卫）；
  - `_STALE_RELEVANT_SETTINGS` 新增 `"lighting"`，并在 `compute_canvas_stale_map` 落地 `edited` 结果双源依赖指纹（`edit_lighting` / `edit_character_sheet`，区分 `new_version` 与 `new_node` 避免刚完成自标过期）。
- [ ] 更新 `backend/app/plugins/drama/agent_tools.py`：`AgentNodeSettings` 同步支持 `grid_rows(1..3)`、`sheet_mode`、`lighting`。
- [ ] **S1 同期测试**（`backend/tests/test_drama_canvas_photo_studio.py` 第一批）：Schema 校验（非法网格/全灭光源/非图节点拒写/Gemini SDK Schema 兼容）、5 预设与提示词、模型能力矩阵、`generated` 与 `edited`（Relight 新版本/派生/刚完成不过期/清除布光/上游换图）指纹单测。

### S2. 后端原子受理、源素材忙碌保护、三视图服务与无偏切图（含同期集成与适配器测试）
- [ ] 重构 `backend/app/plugins/drama/canvas_handler.py` 与 `services/canvas_image_edit.py`：
  - 遵循中央锁序：锁外完成只读收集、像素比例推断（`infer_aspect_ratio_from_size` 保证 Relight 不静默回退 `1024×1536` 竖图）、模型能力预检与 `prepare_task_admission`；
  - 将 `new_node` 派生节点+`reference` 边、`new_version` 写 `settings.lighting`/`sheet_mode`、`canvas.revision += 1` 与 `pending` 结果预留**全部迁入 `CanvasHandler.validate_and_claim` 单一受理事务内**，失败整事务回滚、零孤儿残留；
  - 修正 `CanvasHandler.validate_retry`：重试派生编辑/设定表任务时复用原 `target_node_id`，不重复创建第二个节点；
  - `edit_mode` 白名单与 `_verify_ratio` 纳入 `"lighting"` 与 `"character_sheet"`；结果 `params` 冻结 `lighting` / `sheet_type` / `cols` / `rows` / `panel_labels` / `fingerprint_kind` / `from_node_id` / `from_result_id` / `from_object_id`；
  - 响应重读画布并附带完整 `task: TaskOut`。
- [ ] 新增 `backend/app/plugins/drama/services/canvas_character_sheet.py` 与 `api/canvas.py` 路由 `POST /canvases/{cid}/nodes/{nid}/character-sheet`：
  - 角色造型引用默认造型图回退解析、普通图片节点当前/上游图解析、3×1 三视图与 2×2 表情提示词构建，复用上述原子受理通道。
- [ ] 更新 `backend/app/plugins/drama/services/canvas.py`：
  - 扩展 `_active_node_task` 与 `delete_result`，在活动 `drama.canvas` 编辑/设定表任务排队与运行期间保护 `from_node_id` 与 `from_result_id` 不被删除（409 `canvas_node_busy`），终态/取消后自动释放。
- [ ] 更新 `backend/app/plugins/drama/services/canvas_storyboard.py`：
  - `slice_grid_image` 支持 `rows == 1`（`(3, 1)`）与 `auto_trim_border: bool = True`（设 `False` 时按原始等分边界零串栏直切）；
  - `split_grid_to_canvas` 支持 `result_id` 写锁内校验、`panel_labels`、`spawn_videos=False` 独立参考图排布，以及切片单边 `< 256px` 写入 `warnings`。
- [ ] **S2 同期测试**（扩充 `test_drama_canvas_photo_studio.py` + 联跑 M2/M3/workflows/transfer/agent）：
  - 原子受理与并发竞态：双请求并发 `new_version`（L1/L2）无参数错配；预算不足/实例变更 409/忙碌/插件停用后 `settings`、`revision`、节点数均零变化；
  - 源素材忙碌保护：排队/运行期删源节点与删源历史返回 409，取消/完成后可正常删除；失败重试不产生重复派生节点；
  - 角色三视图 & 2×2 闭环：默认造型、非默认回退默认造型、无图 400、场景/道具引用 400、历史版本切图 `result_id` 校验、白底无框 `600×200` 零串栏像素校验、不对称留白、非整除宽度、低分辨率 `warnings`；
  - Relight 画幅继承：横图/引用图/历史图（与 node settings 不同比例）继承真实像素比例，非标准比例 400；
  - 真实 Provider 适配器合同测试（OpenAI 兼容 `gpt-image-1` 方形成功/非方形拒绝、Gemini 原生 `16:9` 参考图、`_verify_ratio` 拒绝）；
  - 工作流模板、智能体 `drama_canvas_apply_workflow`、v24 单书备份往返与查看者/停用权限测试。

### S3. 前端配色令牌、纯逻辑、深拷贝隔离与三方合并（含同期单测）
- [ ] 更新 `frontend/src/theme/palette.ts`：新增浅/暗双套 `canvasLighting` 配色令牌与 `kelvinToColor(kelvin, resolved)`，确保零硬编码。
- [ ] 更新 `frontend/src/plugins/drama/canvas/types.ts` 与 `api.ts`：对齐全部前后端契约（含 `task?: Task`、`result_id`、`auto_trim_border`、`panel_labels`、`warnings`、`generateCharacterSheet`）。
- [ ] 新增 `frontend/src/plugins/drama/canvas/lighting.ts`：5 套预设、中文摘要 `describeLightingRig()`、方位/俯仰/色温描述、极坐标互转与模型画幅能力前端提示函数。
- [ ] 更新 `frontend/src/plugins/drama/canvas/model.ts`、`history.ts`、`layout.ts`、`controller.ts`、`workflowPresets.ts`：
  - 统一 `cloneNodeSettings`、`cloneCanvasOp`、`canonicalSerialize` 覆盖全部 6 处深拷贝边界（含 `history.ts` 的 `undoOps`/`redoOps` 与 `layout.ts` 剪贴板捕获）；
  - 新增 `resolveCurrentSheetMeta(node)`（权威读取 `current_result.params`）；
  - 在 `controller.ts` 新增 `reconcileServerCanvas(fresh, baseCanvas)` 实现外带结构修改后的三方冲突检测；
  - 更新 `extractWorkflowGraph` 保留并深拷贝 `lighting`/`grid_cols`/`grid_rows`/`sheet_mode`，新增内置工作流预设「角色定妆与电影布光流」。
- [ ] 更新 `frontend/src/plugins/drama/canvas/useCanvasTasks.ts`：新增 `trackSubmittedTask(task, nodeId)`，显式登记并处理短任务提前终结不卡 `pending`。
- [ ] **S3 同期测试**：新增 `lighting.test.ts`，扩充 `model.test.ts`、`history.test.ts`、`controller.test.ts`（含请求在途并发改 `settings` 三方冲突测试）、`layout.test.ts`、`taskState.test.ts`、`api.test.ts` 并立即跑 `noHardcodedColors.test.ts`。

### S4. 前端专业摄影控制 UI 集成（含两层快捷键阻断与关闭锁定）
- [ ] 新增 `frontend/src/plugins/drama/canvas/CanvasLightingControls.tsx`：2D 极坐标三灯（Key/Fill/Rim）SVG 拖拽舞台、实时光束/光晕渲染、5 预设切换、单灯启用/方位/俯仰/光强/2700K–8000K 色温/色纸、明暗光比与中文摘要（严格不可变更新，全量使用 `palette.ts` 颜色）。
- [ ] 新增 `frontend/src/plugins/drama/canvas/CanvasLightingModal.tsx`：支持「发起重打光任务（Relight）」与普通图片节点「仅保存布光参数到节点」/「清除布光」；显示模型画幅能力提示；提交期间锁定关闭（`closable`/`maskClosable`/`keyboard`/取消按钮禁用）。
- [ ] 新增 `frontend/src/plugins/drama/canvas/CanvasCharacterSheetModal.tsx`：支持切换「正/侧/背三视图（3×1）」与「2×2 多表情设定表」（可编辑 4 个表情标签）、画幅选择与模型能力提示、补充说明、输出方式；提交期间锁定关闭。
- [ ] 更新 `CanvasImageStudioModal.tsx`（新增第 5 标签页 `lighting`）与 `CanvasDirectorRigModal.tsx`（新增可折叠「叠加电影布光」开关，同样补齐提交期关闭锁定）。
- [ ] 更新 `CanvasNodes.tsx`、`NodeDetails.tsx`、`CanvasContextMenu.tsx`、`nodeContext.ts`、`CanvasPage.tsx`、`canvas.css`：
  - 接入全部三视图/布光/基于 `current_result.params` 的一键拆图入口（展示低分辨率 `warnings` 提示）；
  - `handleSubmitImageEdit` / `handleSubmitCharacterSheet` 统一走 `reconcileServerCanvas(out.canvas, baseCanvas)` + `trackSubmittedTask(out.task, out.node_id)`；
  - 将新增弹窗状态同时接入 `CanvasPage.tsx:1592` 与 `CanvasPage.tsx:2199`（`CanvasGraph` `shortcutsBlocked`）两层快捷键阻断；查看者严格只读。

### S5. 全量自动化门禁与浏览器/成图验收
- [ ] 运行后端完整门禁与前端完整门禁，检查前端 build chunk 分布（确认 `@xyflow/react` 与新增弹窗保持懒加载隔离，无超限告警）。
- [ ] **真实浏览器验收清单**（隔离环境 + 本地假模型或真实模型，浅/暗双主题）：
  1. 三灯 SVG 拖拽与滑块双向同步、切换 5 预设与自定义回退、明暗主题无色差与硬编码问题；
  2. 打开布光/三视图弹窗后验证 `CanvasPage` 与 `CanvasGraph` 两层快捷键（如 `Backspace`/`Delete`）均被阻断、提交期关闭锁定生效；
  3. 角色造型引用节点一键三视图 → 完成后一键 3×1 拆分为 3 张独立参考图；同节点切回普通旧图后一键切图入口消失；
  4. 查看者只读入口全部隐藏、协作者撤权后写/生图请求被 403/404 拦截。
- [ ] **真实模型成图验收说明**：若本地环境具备真实支持参考图的图片模型配置，补跑一次真实角色三视图 +「左侧冷蓝轮廓光 + 右侧暖橙主光」Relight 视觉核验；否则在交付报告与 `TODOS.md` 中明确区分“已通过的自动化合同/浏览器交互验收”与“待配真实图片模型后人工确认的真实视觉成图验收”。

### S6. 规范与文档同步
- [ ] 更新 `.trellis/spec/backend/drama.md`（补充专业摄影控制面板：三视图/设定表、3×1 无偏切图、电影布光、原子受理与源忙碌保护契约）。
- [ ] 更新 `README.md` 与 `TODOS.md`（如实记录自动化、浏览器及真实模型验证边界）。

---

## 验证命令

### 后端开发迭代验证（S1/S2 同步执行）
```bash
cd backend && uv run ruff check . && uv run pytest \
  tests/test_drama_canvas_photo_studio.py \
  tests/test_image_options.py \
  tests/test_drama_canvas_m2.py \
  tests/test_drama_canvas_m3.py \
  tests/test_drama_canvas_ops.py \
  tests/test_drama_canvas_workflows.py \
  tests/test_drama_canvas_generation.py \
  tests/test_drama_canvas_transfer.py \
  tests/test_drama_canvas_m6_agent.py
```

### 后端全量门禁
```bash
cd backend && uv run ruff check . && uv run pytest -n 4 --dist loadfile --durations=20
```

### 前端全量门禁
```bash
cd frontend && npm run lint && npm run build && npm test
```

---

## 高风险文件与回滚检查点

| 风险文件 | 潜在风险 | 缓解与回滚检查点 |
| --- | --- | --- |
| `backend/app/plugins/drama/canvas_handler.py` & `services/canvas_image_edit.py` | 将节点派生/`settings` 迁入 `validate_and_claim` 原子事务与修改 `validate_retry` 可能影响 M3 既有路径 | S2 后立即联跑 `test_drama_canvas_m3.py` + `test_drama_canvas_photo_studio.py` 并发/失败回滚/重试测试 |
| `backend/app/plugins/drama/services/canvas.py` | 扩展 `_active_node_task` 与 `delete_result` 源占用保护若 JSON 路径不兼容 SQLite/PG 会报错 | 使用与 `drama.canvas_video_erase` 同构的 `Task.input[...].as_string()` 语法并在测试中覆盖删源节点/删源结果/取消释放 |
| `backend/app/plugins/drama/services/canvas_storyboard.py` | `auto_trim_border` 切换若影响旧默认分支会破坏 M2 带边框接触表切图 | 默认保持 `auto_trim_border=True` 兼容 M2，设定表显式 `False`，同步跑 `test_drama_canvas_m2.py` + 白底三视图零串栏像素测试 |
| `frontend/src/plugins/drama/canvas/controller.ts` & `history.ts` | 三方合并与深拷贝改造触及核心撤销栈/409 重放链路 | S3 同步补充 `controller.test.ts` + `history.test.ts` 嵌套隔离与在途并发编辑回归 |
| `frontend/src/theme/palette.ts` & `canvas.css` | 组件或样式漏写颜色字面量触发 `noHardcodedColors.test.ts` 失败 | 全量色值收敛进 `palette.ts`，运行 `npm test` 零豁免通过 |

---

## 启动前检查（Phase 1 → Phase 2 Gate）

- [x] 已完成 Codex 只读二审（`session_id: 01a234ad-dd53-7513-8e5e-cff51096256c`）并对全部 14 项发现对照源码逐一核实
- [x] 1 项 CRITICAL、11 项 WARNING、2 项 SUGGESTION 已全部落入 `prd.md`、`design.md`、`implement.md` 与 `research/codebase-survey.md`
- [x] `implement.jsonl` 与 `check.jsonl` 已通过 `task.py validate` 校验
- [ ] 等待用户审阅修订后的规划摘要并明确批准后，再执行 `task.py start` 进入 Phase 2 实施
