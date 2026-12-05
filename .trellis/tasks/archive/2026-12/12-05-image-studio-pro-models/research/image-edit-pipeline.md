# Research: 图像精修执行链路与"专有后处理引擎"改动面

- **Query**: 图像工坊 upscale/remove_bg 新增 `image_tool` 专有引擎、2x/4x 与保真度、蒙版羽化、提交后等待+分屏对比——梳理现有链路、校验、备份、指纹、前端与测试
- **Scope**: internal
- **Date**: 2026-12-05
- 说明：本文件只记录现状与改动落点证据；"推荐分叉点"一节是按调研结论整理的落点清单，供主 agent 规划参考。

---

## 1. 精修完整执行链路与分叉点

### 1.1 数据流

```
前端 CanvasImageStudioModal.handleConfirm (CanvasImageStudioModal.tsx:203-248)
  └─ onSubmit(req) → CanvasPage.handleSubmitImageEdit (CanvasPage.tsx:2124-2178)
       └─ canvasApi.editImage(cid, nodeId, payload) → POST /canvases/{cid}/nodes/{nid}/edit-image (api/canvas.py:388-393, 202)
            └─ canvas_image_edit.start_image_edit (canvas_image_edit.py:399-596)
                 阶段1 只读：取源节点/源结果 → 读源图字节(≤MAX_COVER_BYTES) → 组装 edit_spec(448-492)
                        → build_edit_prompt(503) → 解析 ai_config_id(508-512) → new_node_settings/apply_node_settings(520-534)
                        → db.rollback()(539)
                 阶段2 锁外预检：params{node_type:"image", ai_config_id, edit_spec,...}(542-552)
                        → project_ai_config.preflight_project_model(..., "image", ...)(554-563)
                        → canvas_run.validate_image_model_capability(...)(569-575)
                        → prepare_task_admission(ctx, actor, canvas_run.KIND, params, model_preflight)(576)
                 阶段3 task_service.create_task(..., canvas_run.KIND, params, admission)(579)
                        └─ CanvasHandler.validate_and_claim (canvas_handler.py:308-587，edit_spec 分支 351-587)
                             - 模型类型复核：expected_model_type = model_type_for_node("image") 与 accepted_model.model_type 必须相等(321-329)
                             - content.edit 权限、edit_mode/prompt 非空(354-360)
                             - 再次 validate_image_model_capability(363-369)
                             - UsageCallIdentity(model_type="image") + ai_media_billing.check_image_budget(370-381)
                             - 重试/新版本/派生节点三分支：_verify_edit_source_in_lock(229-282)、结果上限、忙碌、validate_node_settings(444-450/497-508)
                             - 结果行 snapshot params(511-541)；DramaCanvasResult(source="edited", status="pending")(549-558)
                             - payload{request, node_type:"image", target_node_id, ai_config_id, edit_spec(冻结+target_node_id),
                                       object_id(s), aspect_ratio, reference_object_ids:[source_oid], result_id(s)}(560-573)
                             - TaskSpec resource_key="drama.canvas_node:{target}"(581-587)
                 阶段4 读 task.input.target_node_id → 返回 CanvasImageEditOut{node_id, task_id, task_key, mode, task, canvas}(582-596)

执行：CanvasHandler.build_job (canvas_handler.py:945-1118)
  - 反序列化 _project_model 绑定，binding.model_type 必须 == model_type_for_node(node_type)(955-969)
  - node_type=="image"：_load_reference_images(reference_object_ids)(992-994，108-132)
       有 edit_spec 时：edit_mode=edit_spec.mode；edit_source_bytes=references[0].data；
       prepare_provider_inputs(源图, edit_spec) → (references, mask)(995-1005；canvas_image_edit.py:373-396)
         · inpaint：validate_and_align_mask → (源PNG,) + mask
         · outpaint：prepare_outpaint_canvas → (扩画布,) + mask
         · 其他(含 upscale/remove_bg)：(源图,) 无 mask
  - guard = collaboration_ai_guard.for_task(...)(1007)；image 分支 guard.prepare_provider(...) 构造计量+围栏 provider(1096-1099)
  - CanvasJob(prompt=params.prompt, aspect_ratio, object_ids, references, mask, edit_mode, edit_source_bytes)(1101-1118)

CanvasHandler.run 图片分支 (canvas_handler.py:1274-1405)
  - edit_mode 白名单(1278-1292) → ImageOptions(aspect_ratio, references, mask, edit_mode)(1293-1298)
  - _gen_one：provider.generate_image(prompt, model, options)(1300-1305)；
      仅 generate/camera_angle/lighting/character_sheet 做 _verify_ratio(1306-1314)
      upscale → postprocess_upscale_2x(edit_source_bytes, ai_bytes)(1324-1328)
      remove_bg → postprocess_remove_bg_alpha(ai_bytes)(1329-1333)
      service.store(kind="image", object_id=oid, write_guard=guard.require_task_write)(1338-1352)
  - 单张：stage 文案(1356-1363) → final_payload{result_id, node_id, kind:"image", media_object_id}(1368-1374)

verify_finalization (1493-1573)：image 单张 → row.media_object_id=job.object_id、status=ready、node.current_result_id=row.id
finalize_failure (1575-1614)：结果行 failed/cancelled + 清理未被引用的 generated 媒体对象
```

计费：图片调用不在 handler 内显式记账，而是 `guard.prepare_provider` 内 `ai_usage_recording.meter_provider` 包装 provider（collaboration_ai_guard.py:1146-1155；ai_usage_recording.py:314-316 `generate_image` → `_call` 记账）。受理阶段仅做预算检查 `check_image_budget`（ai_media_billing.py:92）。

### 1.2 "专有引擎"最自然的分叉点

调用链上有三处天然分叉，按"越早越少重复"排序：

1. **受理侧（start_image_edit，canvas_image_edit.py:494-576）**：`edit_spec` 里写入 `engine`（`"tool"`/`"model"`）、`scale`、`fidelity`；`engine=="tool"` 时：
   - `resolve_canvas_model_id(db, canvas.id, actor_id, "image")`(512) 改为解析新槽位（canvas_models.py:94-120 `SLOT_MODEL_TYPE` 增加 `image_tool`）；
   - `preflight_project_model(..., "image", ...)`(554-563) 第 4 参改为 `"image_tool"`；
   - `validate_image_model_capability`(569-575) 跳过，改为新函数（如 `validate_image_tool_capability(provider, model, op="upscale|remove_bg", scale=...)`）；
   - `build_edit_prompt`(503) 仍需产出非空 prompt（validate_and_claim 360 行要求 `edit_prompt` 非空），tool 路径可写固定描述性 prompt。
2. **受理锁内（validate_and_claim，canvas_handler.py:320-381）**：模型类型等式 `accepted_model.model_type != expected_model_type`(326) 与 `canvas_run.validate_image_model_capability`(363-369)、`UsageCallIdentity(model_type="image")` + `check_image_budget`(370-381) 都要按 `edit_spec.engine` 分叉。
3. **执行侧（build_job + run）**：
   - build_job 955-969 绑定类型复核同样要按 engine 选 `"image_tool"`；
   - 图片分支 `guard.prepare_provider`(1096-1099)：tool 路径需要拿到 image_tool provider（见下"基础设施白名单"）；
   - **run 的分叉点**：`_gen_one` 内 `generate_image(...)`(1303-1305) 处——tool 路径改为调用 `job.provider.provider.<tool_method>(source_bytes, model, options)`，并**跳过** `postprocess_upscale_2x`/`postprocess_remove_bg_alpha`（或仅在专有服务未返回透明通道/目标尺寸时兜底）。`service.store`、final_payload、verify_finalization 可完全复用。
   - `prepare_provider_inputs`(canvas_image_edit.py:396) 对 upscale/remove_bg 已原样返回源图，tool 路径可直接用 `job.edit_source_bytes`。

### 1.3 模型预检 / 能力校验 / KIND / admission / 计费围栏是否要改

| 项 | 现状证据 | 是否需改 |
|---|---|---|
| 任务 KIND | 精修复用 `drama.canvas`（canvas_image_edit.py:576/579；canvas_run.py:25） | **建议不改**：忙碌/引用校验硬编码 `Task.kind == "drama.canvas"` + `edit_spec.from_node_id/source_media_node_id`（services/canvas.py:267-294 `_active_node_task`；1020-1045 删除结果前的精修引用检查），换新 KIND 需同步这些查询 |
| retry admission 类型 | tasks.py:120-125 用 `handler.admission_model_type_for(payload)`；CanvasHandler 实现只看 `node_type`（canvas_handler.py:294-298） | **必须改**：payload 含 `edit_spec.engine=="tool"` 时返回 `"image_tool"`，否则重试会 409 `task_admission_changed` |
| validate_and_claim / build_job 类型等式 | canvas_handler.py:321-329、961-969 | **必须改**（同上分叉） |
| prepare_task_admission | admission.py:135-160：`video`/`lip_sync` 走各自 builder + `ensure_endpoint_allowed`，其他走 `ai_config_service.build_provider(cfg, ..., ctx.factory, ...)` | 需确认 `ctx.factory` 能按 image_tool provider 名构造；否则仿 lip_sync 增加分支 |
| project_ai_config 类型白名单 | project_ai_config.py:227（反序列化）、577（preflight）、694 | **必须加** `"image_tool"` |
| 协作围栏 | collaboration_ai_guard.py:291 `_checked_binding` 白名单；`_BoundModelProvider._check(model, "image")`(222-224)；prepare_provider 对 video/lip_sync 直接拒绝(1071-1075) | **必须加**：白名单 + `_BoundModelProvider` 新方法（`_check(model,"image_tool")`）；image_tool 为同步 HTTP 调用时应走 prepare_provider（不要像 lip_sync 一样被拒） |
| 调度/计量包装 | ai_dispatch.py:745（guard_provider 的 generate_image 包装）、ai_usage_recording.py:314（meter_provider） | **必须加**新方法包装，否则调用绕过可见性围栏/不计量 |
| 预算 | ai_media_billing.check_image_budget(92) 以 `model_type="image"` 计 | 需新增 image_tool 单价/预算检查（D1 要求独立按次单价） |
| 模型类型枚举 | schemas/ai_config.py:12 `ModelType`；provider×type 白名单 30-40 行 | 需扩展；连通测试分派 ai_config_service.py:362-377 |

---

## 2. 结果 params / 节点 settings 校验

- **请求模型**：`CanvasImageEditRequest`（canvas_schemas.py:990-1023，`StrictModel` → extra=forbid）。新增 `engine`、`scale`、`fidelity`、`feather_px` 必须在此声明，否则 422。现有 `check_lighting_mode` 校验器（1017-1023）可仿写"仅 upscale/remove_bg 允许 engine、仅 upscale 允许 scale/fidelity、仅 inpaint 允许 feather_px"。`ImageEditMode`（canvas_schemas.py:36）不需改（复用 upscale/remove_bg）。`CanvasImageEditOut.mode`(1030) 同。
- **前端类型**：`frontend/src/plugins/drama/canvas/types.ts:484-503` `CanvasImageEditRequest`、`505-512` `CanvasImageEditOut`；`ImageEditMode` 在 types.ts:17。
- **任务参数**：`CanvasTaskParams`（canvas_handler.py:64-78，`extra="forbid", strict=True`），`edit_spec: dict[str, Any] | None` 是自由字典——新字段放进 edit_spec 不需改该模型。
- **结果 params**：`DramaCanvasResult.params` 是 JSON；snapshot 由 validate_and_claim 手工拼装（canvas_handler.py:511-541），**运行时无 schema 白名单**；对外 `CanvasResultOut.params: dict[str, Any]`（canvas_schemas.py:457-472）原样透出。新增 `engine/scale/fidelity/feather_px` 只需在 511-541 snapshot 中追加即可被前端读到（用于历史列表标签/对比）。
- **节点 settings**：`validate_node_settings`（canvas_schemas.py:334-435）对 image 节点白名单为 `aspect_ratio, ai_config_id, candidate_count, grid_cols, grid_rows, sheet_mode, lighting, inject_spatial_prompt`（355-367），底层 `CanvasNodeSettings`（286-313）extra=forbid。精修对节点 settings 的写入只有 `new_node_settings`（aspect_ratio/ai_config_id/lighting，canvas_image_edit.py:520-527）与 `apply_node_settings`（lighting/ai_config_id，528-534），在 canvas_handler.py:444-450 / 497-508 经 `validate_node_settings` 校验。
  - 结论：只要 **不把** engine/scale/fidelity/feather_px 写进节点 settings（仅作为单次请求参数 + 结果 params 快照），`validate_node_settings`/`CanvasNodeSettings` 无需改动。
  - 注意：`apply_node_settings` 中 `ai_config_id`（canvas_image_edit.py:531-532）会把显式选择的模型**写回节点 settings.ai_config_id**；若 tool 引擎的 `ai_config_id` 指向 image_tool 配置，会把非 image 类型的 ID 固化到图片节点，污染后续普通生成（参见 drama.md:498 对口型"回退读取 node.settings.ai_config_id"的历史错误）。tool 路径需要单独字段（如 `tool_config_id`）或不写回节点。
  - 同理 start_image_edit 的 `pinned_ai_config_id = ... (src.settings or {}).get("ai_config_id")`(509) 在 tool 路径不能沿用。

---

## 3. 单书备份（project_transfer）版本

- **版本常量**：`backend/app/services/project_transfer/exporter.py:37` `VERSION = 27`；`:39` `APP_SCHEMA = "0096"`（注释"新增迁移时同步更新"）。导入超版本拒收：importer.py:1539-1540。升级循环 importer.py:799-842（`steps` 表 26→`_migrate_v26_to_v27`）。
- **"高版本字段"拒收模式**：
  - v27：`_AUDIO_V27_KEYS`（importer.py:763-770）+ `_migrate_v26_to_v27`（773-783）——遍历 `drama_canvas_nodes` 中 type=audio 的 `settings`，夹带任一新键即 `BadRequestError("旧版备份不支持短剧画布 AI 配乐/音效配置…")`；`migrate()` 先于所有升级步骤调用该检查（789-791，"必须先检查原始文件"）。
  - v26：`_migrate_v25_to_v26`（importer.py:740-760）——节点 settings 含 `video_mode`/`lip_sync` 或普通 `video -> video` 连线即拒收。
  - 共同点：**拒收对象都是节点 settings / 连线 / 节点类型 / 结果 source 等会被导出的结构**，不是模型类型本身。
- **结果 params 是否会被导出**：不会。`drama_canvas_results` 规则只导出 `kind in ("text","script") AND status=="ready"`（canvas_transfer.py:142-153），且 `remap_result_params` 白名单仅保留 `prompt, upstream_texts, instruction, shots, input_fingerprint, text_node_ids`（67-77）；`validate_canvas_backup` 也只允许文本/脚本 generated 结果（372-388）。图片精修结果（kind=image、source=edited）根本不进单书备份，新增 params 键不会被拒收也不会被导出。
- **画布模型偏好**：`drama_canvas_model_preferences` 登记在 drama 插件 `not_exported`（manifest.py:44），模型注释亦写"不参与画布 revision 与单书备份"（canvas_models.py:277-279）。新增 `image_tool_config_id` 列不影响单书格式。
- **但需注意整库快照恢复**：`backend/app/services/backups/sqlite_restore.py:105-160` 按迁移 revision 严格校验 `drama_canvas_model_preferences` 列集合（如 `lip_sync_config_id` ⇔ `revision >= 95`，`audio_bgm/sfx` ⇔ `>= 96`）。新增迁移（0097）加偏好列/约束时必须同步扩展这里，否则旧快照/新快照恢复校验失败。
- **规范要求**：database-guidelines.md:299-301 —— 新增迁移需同步 `exporter.APP_SCHEMA`；"格式有不兼容变化时"才提升 `VERSION`。

**结论：本任务按"engine/scale/fidelity/feather_px 只进请求与结果 params、偏好列只进 not_exported 表"的设计，不必升单书备份到 v28；只需在新增迁移时把 `APP_SCHEMA` 改为 `"0097"`。**
依据：(a) 图片结果与其 params 不导出（canvas_transfer.py:142-153, 67-77）；(b) 偏好表 not_exported（manifest.py:44）；(c) 节点 settings 不新增键则 `validate_node_settings` 与导入校验不变（canvas_transfer.py:315-323）；(d) 规范只要求"不兼容格式变化"升 VERSION。
**例外**：若决定把超分倍率/保真度等作为**图片节点 settings 持久化**（新增 `CanvasNodeSettings` 字段），则会被单书导出，需升 v28 并仿 `_migrate_v26_to_v27` 写 `_migrate_v27_to_v28` 拒收旧版夹带。PRD D1 写了"接受单书备份版本升级"，但按当前证据并非必需。
**成本提示**：仅改 `APP_SCHEMA` 也会触发约 25 个测试文件硬编码 `"0096"` 的断言更新（如 tests/test_drama_canvas_transfer.py:156/357、test_rich_document_transfer.py:44、test_pen_names.py:185、test_agent_api.py:272 等；`grep -rln '"0096"' backend/tests` 共 25 个文件）；若升 v28 还要改 `== 27` 断言（约 29 个文件含 27/0096 断言）。

---

## 4. 过期追踪与指纹

- 精修结果的 `fingerprint_kind` 只在两种情况下写入（canvas_handler.py:525-541）：
  - 有 `edit_spec.lighting`（lighting 模式或 camera_angle+布光）→ `edit_lighting` + `compute_edit_lighting_fingerprint`（canvas_fingerprint.py:36-46）；
  - `character_sheet` → `edit_character_sheet`（49-52）。
- **upscale / remove_bg / inpaint / outpaint / 纯 camera_angle 不写 `fingerprint_kind` 与 `input_fingerprint`**。在 `compute_canvas_stale_map` 中 `cur.source == "edited"` 分支若 `fp_kind` 不匹配任何已知值，直接 `stale_map[nid] = (False, "")`（canvas_fingerprint.py:282-366，落到 365）——即这些精修结果**永不判过期**，也不受 `any_upstream_stale` 传播影响（因为在该分支前就 `continue`）。
- 节点级 `_STALE_RELEVANT_SETTINGS`（canvas_fingerprint.py:13-28）只看节点 settings，不含任何精修请求参数。
- **结论**：engine/scale/fidelity/feather_px 是单次请求参数（非节点 settings），不需要纳入指纹；保持现状不会引入误报/漏报变化。若未来把 upscale 参数做成节点 settings，才需要新 `fingerprint_kind`（如 `edit_upscale`）并在 365 行前加分支。
- 对比功能所需的"源图"信息已冻结在 params：`from_object_id`、`from_result_id`、`from_node_id`、`source_media_node_id`、`edit_mode`（canvas_handler.py:511-522），无须新增指纹字段。

---

## 5. 前端

### 5.1 CanvasImageStudioModal.tsx（552 行）结构

- Props（35-44）：`open, node, mediaObjectId, imageConfigs, canvasImageConfigId, initialMode, onClose, onSubmit: (req) => Promise<void>`。`StudioTab = Exclude<ImageEditMode,'camera_angle'>`（27）。
- 状态（57-82）：tab、selectedConfigId（初值 `node.settings.ai_config_id`）、prompt、outputMode、brushSize/tool/inverted/strokes、naturalSize、pad*、lighting、submitting、error。
- 画笔蒙版：`redrawMask`（90-132，按 `palette.danger` 半透明绘制，反选=先铺满再 destination-out）、指针事件（138-174）、`<canvas width=naturalSize.w height=naturalSize.h>`（367-376，显示尺寸最长边 720，naturalSize 在 img onLoad 中计算 355-365）。
- **`exportMaskDataUrl`（176-191）**：新建同尺寸 canvas，铺满 `palette.nodeBg` 不透明层，再 `destination-out` 绘入涂抹画布 → 涂抹区 alpha=0。羽化半径的最小落点：在 `octx.drawImage(view,0,0)` 前设置 `octx.filter = 'blur(Npx)'`（或在后端 `validate_and_align_mask` 对 alpha 通道做 GaussianBlur）。注意后端 `validate_and_align_mask`（canvas_image_edit.py:84-105）以 `NEAREST` 缩放到源图尺寸，`decode_mask_data_url`（61-81）以 `NEAREST` thumbnail——前端做羽化后再被 NEAREST 放大，过渡带会出现阶梯；若需平滑羽化，后端做或改为 BILINEAR。另：OpenAI 编辑接口对半透明 alpha 的处理未在本仓库验证。
- 能力提示：`checkImageModelCapability`（193-201，来自 `./lighting`），upscale tab 不显示警告（278）。
- 提交 `handleConfirm`（203-248）：组装 req（mode/prompt/output_mode/ai_config_id + 分 tab 字段）→ `await onSubmit(req); onClose()`（240-242）——**提交成功即关闭**。注意 req **不带 `result_id`**，后端用 `src.current_result_id`（canvas_image_edit.py:429），而弹窗显示的 `mediaObjectId` 来自节点卡片当前图（CanvasNodes.tsx:580）——二者通常一致。
- Tabs（282-535）：inpaint / outpaint / upscale（"2x 超清放大"，471-492）/ remove_bg（493-514）/ lighting；底部输出方式（537-548）。

### 5.2 CanvasPage.handleSubmitImageEdit（CanvasPage.tsx:2124-2178）

- 返回类型 `Promise<void>`；早退分支 `if (!canEditNow() || !canUseAINow()) return`、`if (!ready) return`。
- `const out = await canvasApi.editImage(...)`（2156）——`out: CanvasImageEditOut{node_id, task_id, task_key, mode, task, canvas}`；随后 `reconcileServerCanvas`、`trackSubmittedTask(out.task, out.node_id)`（2162-2166）、聚焦派生节点、`message.success`。**`out` 未返回给调用方**。
- 同一函数被三处使用：图像工坊（3272）、导演机位台（3285）、重打光弹窗（3328）——改返回值需兼容这三处（返回 `out` 对后两者无害）。
- 工坊挂载：3263-3274，`key={nodeId-mediaObjectId}`，`onClose={() => setImageStudioTarget(null)}`；状态 `imageStudioTarget: {nodeId, mediaObjectId}`（276）；`onOpenImageStudio` 来源 CanvasNodes.tsx:580 / CanvasContextMenu.tsx:594。

### 5.3 useCanvasTasks.ts（380 行）

- `followTask(initial, mappedNodeId, aliases)`（122-247）内部 `await subscribeTask(identity, handlers, signal, {projectFailure})`（170-222），结束后 `refreshRef.current()`（227，触发 `canvasApi.get` 合并快照）并返回 `'done'|'failed'|'cancelled'|'interrupted'|'detached'`；**`end.result` 被丢弃**。
- `trackSubmittedTask(task, nodeId, aliases)`（336-356）：`void followTask(...)`——不返回 Promise；若响应时任务已终态则仅刷新。
- `subscribeTask` 的 `TaskEnd`（api/tasks.ts:304-308）成功分支带 `result: unknown`，即 handler 的 `final_payload = {result_id, node_id, kind:"image", media_object_id}`（canvas_handler.py:1368-1373）。

**弹窗"等待自己发起的任务并拿到结果 media_object_id"最简路径（按改动量排序）**：
1. `followTask` 返回值扩展为 `{status, result}`（或额外返回 `end`），`trackSubmittedTask` 返回该 Promise（已终态时返回 `{status: task.status, result: task.result}`）；`handleSubmitImageEdit` 返回 `{ out, completion }`；`onSubmit` 类型改为 `Promise<{out, completion} | void>`。弹窗 await completion → 从 `result.media_object_id` 取结果图，`mediaObjectId` prop 即源图。
2. 不改 hook：弹窗拿到 `out.task_id/out.task_key` 后自行 `subscribeTask(...)`（同一任务允许多个 SSE 订阅），从 `end.result` 读 `media_object_id`。改动更局部，但会重复一条 SSE 连接。
3. 兜底：完成后读节点 `current_result`（refresh 后的画布快照）——但 `new_node` 模式结果在 `out.node_id` 上，且并发重生成可能改变 current_result，不如 1/2 精确。
- 已终态返回场景：`out.task.status` 可能已是 succeeded（trackSubmittedTask 340-351 已处理），此时需从 `out.task.result` 取值（Task 类型是否含 `result` 字段未逐行核实，见 Caveats）。

### 5.4 NodeDetails.tsx 历史结果

- 历史列表 1386-1530：每条 `drama-canvas-history-item`；标签区 1420-1436（已有 `erase_mode`→"擦除"、`fingerprint_kind==='lip_sync'`→"对口型" 标签，可同法加 `params.edit_mode` 标签）；图片缩略图 1443-1453 `<MediaImage objectId variant="thumb" />`。
- **"对比源图"按钮插入点**：操作行 `capabilities.canEdit && !itemRunning && <Space wrap size={4}>`（1493-1527），在"存回"按钮（1506-1515）后追加；条件 `item.status==='ready' && item.kind==='image' && item.media_object_id && typeof item.params.edit_mode==='string' && typeof item.params.from_object_id==='string'`。若希望只读用户也能对比，应放在 `capabilities.canEdit` 判断之外。

### 5.5 MediaImage

- `frontend/src/components/media/MediaImage.tsx:4` Props：`objectId, alt, variant?: 'thumb' | 'poster', className?, loading?`；`src = buildUrl('/media/' + encodeURIComponent(objectId), { variant })`（14）。**不传 variant 即原图**，没有 `'original'` 取值。工坊内现有原图写法为 `buildUrl('/media/' + encodeURIComponent(mediaObjectId))`（CanvasImageStudioModal.tsx:88）。分屏对比组件直接用 `<MediaImage objectId={...} />`（不带 variant）或同一 buildUrl 即可。

---

## 6. 现有测试清单

`grep -rln "remove_bg\|upscale\|image_edit\|ImageStudio" backend/tests frontend/src` 结果：

| 文件 | 覆盖内容 | 本任务后需同步 |
|---|---|---|
| `backend/tests/test_drama_canvas_m3.py`（184 行） | 纯函数：`postprocess_upscale_2x` 尺寸翻倍（71-72）、`postprocess_remove_bg_alpha` 透明通道（82）；HTTP 端到端 `test_m3_http_inpaint_camera_rig_upscale_remove_bg`（89-184）：inpaint、camera_angle、`{"mode":"upscale"}`(158-159)、`{"mode":"remove_bg"}`(174) 经 fake_llm 生成后断言 `current_result.params.edit_mode=="remove_bg"`(183-184) | 若 postprocess 改签名（如 `postprocess_upscale(scale=...)`）需更新 71 行；默认 engine 必须保持"生成模型"以保证该用例零回归；新增 tool 引擎用例可在此仿写 |
| `backend/tests/test_drama_canvas_photo_studio.py`（1146 行） | 布光 schema 校验（61，含 131 行 `CanvasImageEditRequest(mode="upscale", lighting=...)` 应报错）、能力矩阵（189）、edited 结果双源指纹（209-336，构造 `from_object_id` params）、设定表、重打光+过期（562）、原子受理回滚/并发/源忙碌/重试（685-858）、真实 provider 适配契约（859）、工作流/agent/v24 备份/查看者权限（915）、显式模型切换与清空（1043） | 新增请求字段的 model_validator 需加用例；重试路径（685+）验证 `admission_model_type_for` 对 tool 引擎的返回；指纹用例不应受影响 |
| `backend/tests/test_drama_canvas_models.py`（424 行） | 画布模型偏好槽位；369-420 edit-image `ai_config_id=None` 回退画布图片槽位、`mode:"upscale"`(413) | 新增 `image_tool` 槽位需更新偏好读写/类型匹配断言（`CanvasModels` 字段集合） |
| `backend/tests/test_drama_canvas_notes_and_comments.py` | 158 行把 `("edit-image", {"mode":"upscale"})` 作为便签节点上必须被拒的端点之一 | 一般不受影响 |
| `backend/tests/test_drama_look_image_workflow.py` | `decode_image_edit`（42/104）解析 provider 侧图片编辑请求体，与画布精修无直接关系（命中的是 `image_edit` 字样） | 不受影响 |
| 前端 `frontend/src/plugins/drama/canvas/*` | 命中的都是源码（CanvasImageStudioModal/CanvasPage/CanvasNodes/CanvasGraph/nodeContext/CanvasContextMenu/types），**没有** ImageStudio 相关的 `*.test.ts`；现有测试文件：CanvasModelBar/api/canvasModels/commentController/comments/controller/directorRig/exportController/history/layout/lighting/lipSync/mediaReview/model/resize/subtitles/taskState `.test.ts` | 若改 `useCanvasTasks` 返回值，`taskState.test.ts` 只测纯函数不受影响；新增图片槽位需改 `canvasModels.test.ts`/`CanvasModelBar.test.ts`；对比/羽化逻辑若抽成纯函数可新增测试 |

此外，若新增迁移改 `APP_SCHEMA`：约 25 个后端测试文件硬编码 `"0096"`（见第 3 节）。若新增 model_type：参照对口型 spec（drama.md:493）需要 `test_drama_registration.py`、迁移往返、`sqlite_restore` 双向校验等测试。

---

## 推荐分叉点与改动清单

**分叉点**：保持 `KIND="drama.canvas"` 与 `node_type="image"`，以 `edit_spec.engine`（`"model"` 默认 / `"tool"`）为唯一分叉键，在下列 5 处按 engine 选择模型类型与执行方法：

1. `start_image_edit`（canvas_image_edit.py:494-576）：解析 tool 配置（新偏好槽位）、`preflight_project_model(..., "image_tool")`、tool 能力校验替代 `validate_image_model_capability`；`edit_spec` 写入 `engine/scale/fidelity`（upscale）与 inpaint 的 `feather_px`；tool 路径不写回 `apply_node_settings.ai_config_id`。
2. `CanvasHandler.admission_model_type_for`（canvas_handler.py:294-298）：读 `payload.edit_spec.engine`。
3. `validate_and_claim`（canvas_handler.py:320-381, 511-541）：类型等式、能力校验、预算（新 image_tool 预算函数）按 engine 分叉；snapshot 追加 `engine/scale/fidelity/feather_px`（供前端标签与对比）。
4. `build_job`（canvas_handler.py:961-969, 1096-1118）：类型等式；CanvasJob 携带 engine/scale/fidelity。
5. `run._gen_one`（canvas_handler.py:1300-1333）：tool → 调 image_tool 适配器方法并跳过 Pillow 后处理；model → 现状（upscale 后处理需支持 scale=4 时把 `postprocess_upscale_2x` 泛化为倍率参数，注意 4096px 上限与 `MAX_COVER_BYTES`）。

**改动清单（按层）**：
- 后端 schema：`CanvasImageEditRequest` 新字段+校验器（canvas_schemas.py:990-1023）；`CanvasModels`/偏好表新增 `image_tool` 槽位（canvas_models.py:277-293；services/canvas_models.py:13-21）。
- 后端基础设施（照 lip_sync 先例）：`ModelType`/provider 白名单（schemas/ai_config.py:7-40）、project_ai_config 白名单（227/577/694）、collaboration_ai_guard（291、`_BoundModelProvider` 新方法）、ai_dispatch 与 ai_usage_recording 包装、admission.py:135-160、ai_config_service 连通测试（362-377）、计价/预算（ai_media_billing）、适配器包 `app/ai/providers/image_tool/`。
- 迁移 0097：`ai_configs.model_type`/`ai_usage_calls`/`ai_usage_prices` CHECK、偏好新列；`sqlite_restore.py:105-160` 增加 revision>=97 校验；`exporter.APP_SCHEMA="0097"`（VERSION 保持 27，除非新增节点 settings）。
- 前端：types.ts:484-512；CanvasImageStudioModal（引擎切换、倍率/保真度控件、羽化滑杆+exportMaskDataUrl 模糊、提交后等待+分屏视图）；CanvasPage.handleSubmitImageEdit 返回 `out`+完成 Promise；useCanvasTasks.followTask/trackSubmittedTask 透出 `end.result`；NodeDetails 1493-1527 加"对比源图"；共享对比组件用 `MediaImage`（无 variant=原图）。
- 测试：test_drama_canvas_m3.py（postprocess 签名）、test_drama_canvas_photo_studio.py（新校验与重试）、test_drama_canvas_models.py（新槽位）、APP_SCHEMA 断言批量更新、迁移/sqlite_restore/registration 新测试。

## Caveats / Not Found

- 未逐行核实前端 `Task` 类型是否含 `result` 字段（api/types.ts:1374 附近），影响"响应时任务已终态"场景从 `out.task` 取结果图的写法。
- 未核实 `ctx.factory`（ProviderFactory）按 provider 名构造的实现细节；新 image_tool provider 名能否复用 `ai_config_service.build_provider` 需在实现时确认。
- `useTasksStore`（stores/tasks.ts）只看了 track/状态计数，未确认其是否保存 `result`。
- 蒙版羽化与具体厂商（OpenAI/Gemini）对半透明 alpha 的语义未在本仓库或外部文档验证。
- `canvas_character_sheet.py:295-331` 也复用 `drama.canvas` + edit_spec，engine 分叉需保证 character_sheet 默认走 model 路径（未细读该文件）。
