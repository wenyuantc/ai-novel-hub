# 调研记录：专业摄影控制面板（一键角色三视图与电影灯光控制器）

调研时间：2026-12-02（含 Codex 二审复核补充）
任务目录：`.trellis/tasks/12-02-canvas-photo-studio-turnaround-lighting`

---

## 1. 数据库与单书备份基线（确认无需新增迁移）

- 当前数据库迁移与单书备份基线：`APP_SCHEMA = "0092"`，`exporter.VERSION = 24`（`backend/app/services/project_transfer/exporter.py:37-39`）。
- 短剧画布数据模型（`backend/app/plugins/drama/canvas_models.py`）：
  - `DramaCanvasNode.settings`、`DramaCanvasResult.params` 与 `DramaCanvasWorkflow.graph` 均为通用 `JSON` 列，`DramaCanvasResult.source` 已支持 `('generated','uploaded','extracted','edited')`。
- 单书备份规则（`backend/app/plugins/drama/canvas_transfer.py:50-55, 304-312`）：
  - `drama_canvas_nodes.settings` 导出时经 `remap_node_settings` 剥离 `ai_config_id`；导入时统一调用 `validate_node_settings(ntype, cleaned)`。
  - **结论**：在 `image` 节点 `settings` 中扩展可选 `lighting`、`sheet_mode` 与 `grid_rows=1` **无需新增数据库表或 Alembic 迁移**，兼容合法 v1–v24 备份（媒体结果仍按既有契约不随单书备份迁移）。

---

## 2. 任务受理锁序、原子性与源节点忙碌保护（关键复核发现）

- **中央受理事务与锁序（`task_service.py:553-620`、`admission.py:106`、`project_ai_config.py:775`）**：
  - 锁序固定为 `User → visibility → project → config`；受理证明必须在业务写锁之前于锁外准备。
  - 中央 `task_service.create_task` 会在主受理事务内重验认证、维护态、插件启用、模型绑定，随后调用 `handler.validate_and_claim`，其中完成 `require_project(..., for_update=True, visibility_write=True)`、节点忙碌检查（`canvas_handler.py:279`）与最终预算检查（`canvas_handler.py:334`）。
- **既有 `canvas_image_edit.py` 的结构缺陷**：
  - 旧实现先在 `canvas_image_edit.py:481` 独立提交派生节点，再调 `create_task`；既会导致后续拒绝留下孤儿节点（且不能仅凭“无结果”做补偿删除，因为空窗期他窗可能已编辑该节点，且进程崩溃无法保证补偿执行），也会导致 `new_version` 先提交 `settings` 而后任务被拒或并发竞态产生“A 按 L1 出图、节点却保存 L2”的错配。
  - **权威参考模式**：`backend/app/plugins/drama/canvas_video_erase_handler.py:107-211` 在 `validate_and_claim` 同一受理事务内原子校验来源、节点上限、忙碌态并创建派生目标节点、`canvas.revision += 1` 与 `pending` 结果，失败全量回滚、零孤儿残留。
- **源节点与源历史忙碌保护缺口**：
  - `backend/app/plugins/drama/services/canvas.py:202-225`（`_active_node_task`）与 `canvas.py:866-868`（`delete_result`）仅对 `drama.canvas_video_erase` 特判保护 `from_node_id`，未覆盖 `drama.canvas` 的派生编辑任务（`edit_spec.from_node_id` / `from_result_id`）。若排队期间删除源节点或源历史，`canvas_handler.py:638` 加载参考图时将失败。须同步扩展 `_active_node_task` 与 `delete_result`。

---

## 3. 图像提供方画幅能力与 M2 切图去边边界（关键复核发现）

- **OpenAI 兼容画幅硬约束（`backend/app/ai/providers/openai_compat.py:30-38, 190-205`）**：
  - `ratio is None` 时固定请求 `"1024x1536"`（竖图！）：若 Relight 省略画幅，会把横图静默重拍成竖图且跳过 `canvas_handler.py:881` 的 `_verify_ratio` 校验。
  - `ratio != "1:1"` 且模型前缀为 `gpt-image-1` / `dall-e-` 时直接抛 `ImageCapabilityError`（已在 `backend/tests/test_image_options.py:140` 覆盖）。因此默认 `16:9` 的三视图在 `gpt-image-1` 配置上会被真实适配器拒绝，FakeLLM 闭环（如 `test_drama_canvas_m3.py:89`）测不出该问题，须在前置能力矩阵与真实适配器合同测试中显式覆盖。
- **Gemini 原生图片模型（`backend/app/ai/providers/gemini.py:251-305`）**：
  - 非 Imagen 模型支持参考图 + `16:9`/`1:1` 等画幅；`generated_media.py:21-30` 对 Gemini 允许 `rel_tol=0.03` 离散像素档误差。
- **M2 宫格切图与无边框白底设定表冲突（`backend/app/plugins/drama/services/canvas_storyboard.py:128-206`）**：
  - 现有 `slice_grid_image` 仅支持 `cols/rows in (2, 3)`，且无条件执行 `_auto_trim_outer_border`（检测均匀纯白/纯黑外行列，最多裁 5%）后再三等分。
  - **实测风险**：无边框白底棚拍三视图（如 `600×200`）的左右合法留白会被误判为外边框并裁掉，导致三等分切线相对原图左/右偏移，单侧切图串入中栏数百像素（2% 内缩无法消除）。因此设定表切图必须支持禁用整图自动去边（按原始等分边界直切），仅对带真实外框的分镜接触表启用自动去边。
  - 另 `slice_grid_image` 仅校验每格 `>= 16px`（`canvas_storyboard.py:185`），对角色参考图应补充可用分辨率告警阈值（如单格 `< 256px` 返回质量提示）。

---

## 4. 过期追踪、历史版本绑定与前端状态边界（关键复核发现）

1. **历史版本切换与设定表切图元数据分离（`canvas.py:816-825`、`canvas_storyboard.py:378`）**：
   - `set_current_result` 仅切换 `node.current_result_id`，不改 `node.settings`。若一键切图只看 `node.settings.sheet_mode`，同节点切换回旧版普通图或不同设定表、或新任务失败保留旧图时，会按错误网格切图且无法恢复 4 个自定义表情标签。
   - **方案**：一键设定表切图权威读取 `current_result.params`（`sheet_type`、`cols`、`rows`、`panel_labels`），且 `split-grid` 请求显式携带 `result_id` 并在写锁内核验。
2. **`edited` 结果的过期追踪（`canvas_fingerprint.py:143-146`、`canvas_handler.py:305-345`）**：
   - 现有 `compute_canvas_stale_map` 会直接跳过 `cur.source != "generated"`，且编辑结果 `params` 未保存输入指纹。仅将 `"lighting"` 加入 `_STALE_RELEVANT_SETTINGS` 只能覆盖普通生图，不能覆盖 Relight 或派生设定表结果。
   - **方案**：为 `lighting` / `camera_angle+lighting` / `character_sheet` 结果写入专门依赖指纹与 `fingerprint_kind`（同时区分 `from_node_id == node.id` 与派生节点，防止刚完成就自标过期）。
3. **前端 `acceptServerCanvas` 绕过三方冲突检测（`controller.ts:125-128, 267, 392-397`）**：
   - `acceptServerCanvas` 直接替换 `serverCanvas` 并在其上无条件重放 `pendingOps`，跳过 409 三方冲突分支。若 `new_version` Relight 在途期间用户关闭弹窗并改了同节点其他 `settings`，返回后本地整对象 `settings` 会静默覆盖刚保存的 `lighting`。
   - **方案**：在 `controller.ts` 补充带请求前基线的三方合并方法 `reconcileServerCanvas(fresh, baseCanvas)`，并在全部摄影弹窗提交期间禁止关闭。
4. **前端任务订阅竞态（`useCanvasTasks.ts:255, 305`、`task_service.py:1004`、`CanvasPage.tsx:1765`）**：
   - `syncActiveTasks` 仅拉取 `active=true` 任务（`task_service.py:1004` 排除已终态任务）。若快速模型在返回 pending 快照后、前端拉列表前已结束，页面可能卡在 pending。
   - **方案**：`CanvasImageEditOut` 与 `CanvasCharacterSheetOut` 返回完整 `task: TaskOut`（保留 `task_id`/`task_key` 向后兼容），前端提交后立即显式登记并订阅该任务，终态立即刷新。
5. **前端深拷贝与隔离完整边界（`model.ts`、`history.ts:108, 128, 351, 373`、`layout.ts:530, 677-694`）**：
   - 除 `model.ts` 与 `extractWorkflowGraph` 外，`history.ts` 的 `buildInverseOps`、`CanvasHistory.record`（`redoOps`）以及 `layout.ts` 的 `captureSubgraphClipboard` 均为浅拷贝。须统一封装 `cloneNodeSettings` / `cloneCanvasOp` 并在全部 6 处边界使用。
6. **项目智能体 `AgentNodeSettings` 与两层快捷键阻断**：
   - `agent_tools.py:343-363, 720, 762` 须同步新增 `grid_rows(1..3)`、`sheet_mode`、`lighting`（纯字符串枚举与基础数值，已验证 Gemini SDK 接受）。
   - 前端快捷键存在 `CanvasPage.tsx:1581` 与 `CanvasGraph.tsx:1017`（`shortcutsBlocked`）两层控制，新增弹窗须同时接入两处阻断；所有颜色值集中在 `frontend/src/theme/palette.ts` 通过 `noHardcodedColors.test.ts`。
