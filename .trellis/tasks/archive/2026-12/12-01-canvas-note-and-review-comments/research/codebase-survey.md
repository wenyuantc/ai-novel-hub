# 代码库调研纪要：画布便签节点与音视频帧级审片批注（#36）

## 1. 当前基线事实

- 数据库最新迁移：`0089_drama_canvas_libtv_parity.py`（短剧画布 7 张表：`drama_canvases`、`drama_canvas_groups`、`drama_canvas_nodes`、`drama_canvas_edges`、`drama_canvas_results`、`drama_canvas_workflows`、`drama_canvas_exports`）。
- 单书备份最新格式：`exporter.VERSION = 22`、`exporter.APP_SCHEMA = "0089"`（`backend/app/services/project_transfer/exporter.py:37-39`）。
- 画布当前 5 类节点：`CANVAS_NODE_TYPES = ("text", "image", "video", "audio", "script")`（`backend/app/plugins/drama/canvas_models.py:11`）。
- 作品正文协作批注（第 28 项）：`backend/app/models/annotations.py`、`backend/app/services/annotations.py`、`backend/app/api/v1/annotations.py`、`frontend/src/components/scenes/AnnotationPanel.tsx`。

## 2. `note` 便签节点全链路触点与防坑清单

### 后端触点
1. **模型与迁移**：
   - `backend/app/plugins/drama/canvas_models.py:11, 71`：`CANVAS_NODE_TYPES` 扩展加入 `"note"`；`ck_drama_canvas_nodes_type` 同步扩展。
   - `DramaCanvasResult.kind` 保持 `("text", "image", "video", "audio", "script")` 不变，从 DB 层禁止便签产生结果。
   - `title` 与 `color` 存在 `DramaCanvasNode.settings` JSON 列，Markdown 正文复用 `DramaCanvasNode.text`（`CANVAS_TEXT_MAX = 20_000`），不给 `drama_canvas_nodes` 加新列，零破坏 `test_drama_canvas_migration.py` 中 0087/0088/0089 的列集合与约束名检查。
2. **Schema 与校验**：
   - `backend/app/plugins/drama/canvas_schemas.py:14, 104-146, 171`：`NodeType` 增 `"note"`；拆分 `ResultKind = Literal["text", "image", "video", "audio", "script"]` 给 `CanvasResultOut.kind`；`CanvasNodeSettings` 增 `title`（≤100 字，去控制字符和首尾空白）与 `color`（6 语义色 `default|blue|green|amber|purple|rose`）；`validate_node_settings("note", raw)` 仅放行 `{"title", "color"}` 且其余 5 类严格禁止这两字段，并补未知类型 `else: raise ValueError`。
3. **连线与 Ops**：
   - `backend/app/plugins/drama/services/canvas.py:102-161, 766-780`：`validate_connection` 显式拒绝 `source.type == "note" or target.type == "note"`；`OpSetCurrentResult` 显式拒绝 `node.type == "note"`。
   - `frontend/src/plugins/drama/canvas/connectionCases.json`：新增 `note` 连入/连出拒绝案例（由前后端测试共同消费）。
4. **AI 生成、指纹与智能体防坑**：
   - `backend/app/plugins/drama/services/canvas_run.py:28-33, 380, 423, 478`：`model_type_for_node` 默认回落 `"text"`，因此在 `prepare_node_inputs`、`preview_node_inputs`、`start_run` 必须显式拦截 `node.type == "note"`。
   - `backend/app/plugins/drama/services/canvas_fingerprint.py:130-138`：`note` 恒返回 `(False, "")` 且不传递上游过期。
   - `backend/app/plugins/drama/agent_tools.py:123-132, 338-379, 727, 881-890`：`_default_node_size` 补 `note`；`AgentNodeSettings` 必须增 `title`/`color`（否则 `drama_canvas_apply_workflow` 遇含便签的工作流会因 `extra="forbid"` 报错）；`_resolve_run_order` 整组运行与指定节点运行均必须排除/拒绝 `note`。

### 前端触点
1. **类型与纯逻辑**：
   - `frontend/src/plugins/drama/canvas/types.ts`：`NodeType` 增 `'note'`，`CanvasNodeSettings` 增 `title?: string`、`color?: NoteColor`。
   - `frontend/src/plugins/drama/canvas/model.ts:28-38, 90-147`：`canAcceptIncoming` 改为 `node.ref_type == null && node.type !== 'note'`；`validateConnection` 拒绝 `note` 连入/连出；`nodeTypeLabel` 返回 `'便签'`；`applyOpLocally`/`coalesceOps`/`replayOpsOnServer`/`buildForceOverwriteOps` 基于通用 node ops 天然兼容。
   - `frontend/src/plugins/drama/canvas/history.ts`：通用 `add_node`/`update_node`/`delete_node` 天然支持撤销重做与 800ms `mergeKey` 合并。
   - `frontend/src/plugins/drama/canvas/layout.ts:75-112, 178-332, 593-629, 683-733`：`estimateNodeSize` 补 `note`（`260 × 200`）；`allowedTypesForPort` 对 `note` 返回 `[]`；`computeTopologicalLevels` 必须加 `&& n.type !== 'note'`；`extractWorkflowGraph` 保留便签 `title`/`color`；`computeAutoLayout` 保留未分组 `note` 原位，组内 `note` 随所属分组排布以保持包围盒紧致。
2. **主题守卫与小地图防崩**：
   - `frontend/src/theme/noHardcodedColors.test.ts`：仅允许 `frontend/src/theme/palette.ts` 含颜色字面量。
   - `frontend/src/theme/palette.ts`：必须补充 `LIGHT/DARK.canvasNotes`（6 语义色亮暗双套）、`LIGHT/DARK.minimap.nodes.note`（**否则 `CanvasMiniMap.tsx:80-81` 会运行时 TypeError**）及 `LIGHT/DARK.canvasComments`（审片图钉与时间轴标记色）。
3. **安全 Markdown 渲染**：
   - 项目未装 `marked`/`dompurify`，已有零依赖纯 React JSX 组件 `frontend/src/components/agent/AgentMarkdown.tsx`（无 `dangerouslySetInnerHTML`，链接限定 `https?://`）。可抽离/扩展为画布安全 Markdown 渲染器，补充斜体、删除线、引用块、任务列表、分割线并配套 XSS 单测。
4. **节点、详情、菜单与顶栏**：
   - `CanvasGraph.tsx` 注册 `note: NoteCanvasNode`，设 `connectable: false`，分组 runnable 与多选 `selectedRunnableCount` 均排除 `note`。
   - `NodeDetails.tsx` 针对 `isNote` 跳过 `listResults`/`previewInputs`，展示便签标题/Markdown 编辑/语义底色切换/复制删除视图。
   - `CanvasPage.tsx` 顶栏新增 `+ 便签` 按钮，`staleNodeIds` 与 `executeNodeRun` 排除 `note`；`CanvasContextMenu.tsx` 补齐空白右键/快捷新建/便签色板切换。

## 3. 独立表 `drama_canvas_comments`、协作权限与单书备份调研

### 协作权限与身份生命周期（对齐第 28 项 `services/annotations.py`）
- 入口权限通过 `project_access.resolve_access(db, actor.id, series.project_id, for_update=write)` 实时判定：
  - 仅 `access.role == "owner" or access.is_collaborator` 允许访问，非成员（含管理员、待接受邀请、已撤权用户、陌生人）统一返回 **404**，不泄露存在性或批注内容。
  - 发起批注与回复：`owner`、`accepted editor`、`accepted viewer` 均允许（查看者作为审片者可打点与回复）。
  - 标记已解决 / 重新打开：仅 `owner` 与 `accepted editor` 允许；`viewer` 返回 `403`。
  - 删除批注：`owner` 可删任意批注；`editor` 可删本人发表的批注；`viewer` 返回 `403`。
- 写批注路由使用 `EditorUser`（保留多标签页 `X-Editor-Actor-*` 身份核对，且不拦截 `viewer`），服务层内按角色细分。
- 删号匿名化：`backend/app/services/admin_service.py:267-273` 在删除用户前需同步将 `DramaCanvasComment` 的 `author_name`（及 `resolved_by_name`）更新为 `"已注销用户"` 并清 `operation_id=None`。
- 批注增删改查**不递增 `DramaCanvas.revision`**，避免干扰画布结构乐观锁。

### 单书备份 v23、反射测试与 `result_id` 关键约束
- 反射测试 `tests/test_project_transfer.py` 三大铁律：
  1. 凡经外键可达 `projects` 的表必须在 `RULES` 或 `NOT_EXPORTED` 登记；
  2. 表的每个外键列必须在 `fk`/`fill`/`custom`/`exclude` 之一声明；每个 JSON 列必须在 `json_refs`/`json_plain`/`custom`/`exclude` 之一声明；
  3. 非 `deferred` 外键引用的表必须排在前面。
- **`result_id` 单书备份自洽方案**：媒体结果（`image`/`video`/`audio`）不随单书备份导出，因此 `drama_canvas_comments.result_id`（运行时 `FK -> drama_canvas_results.id ON DELETE SET NULL`）在 `TableRule` 中登记为 `exclude=("result_id", "author_id", "resolved_by_id", "operation_id")`。导入后完整保留 `canvas_id`/`node_id`（已重映射到新 UUID）、`parent_id`（`deferred=frozenset({"parent_id"})` 后置回填且保留原 `updated_at`）、`target_type`、`anchor_x`/`anchor_y`、`timecode_ms`、`body`、`author_name`、`resolved`、`resolved_by_name`、`resolved_at`。
- 导出并发快照守卫：`canvas_transfer.canvas_backup_state` 必须同时覆盖 `DramaCanvasComment` 的状态指纹（数量、解决数、最大 `updated_at`、空 `author_id` 数），防止导出流式写出期间批注变更造成快照混合。
- 备份升版 v22 → v23（`APP_SCHEMA = "0090"`）：
  - `importer.py` 新增 `_migrate_v22_to_v23`，拒绝 `version < 23` 夹带非空 `drama_canvas_comments` 或 `drama_canvas_nodes.type == "note"`。
  - 需同步更新全库 22 个硬编码 `(22, "0089")` 的既有测试文件。
- 数据库迁移 `0090` 与快照恢复：
  - 复用 `0089` 的 `_sqlite_fk_guard()` 与 PostgreSQL `ACCESS EXCLUSIVE` 降级保护；有 `note` 节点或 `drama_canvas_comments` 记录时拒绝降级。
  - 同步更新 `backend/app/services/backups/sqlite_restore.py` 校验 `int(revision) >= 90` 的 `drama_canvas_comments` 表结构。
- 删除级联清理：
  - `delete_canvas` 与 `OpDeleteNode` 显式清理对应 `drama_canvas_comments`（先清自引用 `parent_id` 再删，保证 SQLite/PG 行为完全一致）；
  - `delete_series` 与 `recycle_bin_service.purge` 由 `drama_canvases.id ON DELETE CASCADE` 级联清理。

## 4. 前端交互与灯箱集成调研要点

- `@xyflow/react@12.12.0` 原生提供 `ViewportPortal` 与 `useViewport()`，可直接将画布坐标图钉渲染在 ReactFlow 坐标系中并自动跟随缩放/平移，不干扰节点拖拽（`pointer-events: none` 容器 + 图钉本体 `pointer-events: auto nodrag nopan`）。
- `CanvasGraphHandle` 扩展 `focusPoint(x, y, zoom?)`，复用 `rf.setCenter(...)` 支持点击抽屉中画布坐标批注平滑定位。
- 现有 `ImageLightboxModal` 位于 `CanvasToolbarOverlays.tsx:252-310`，升级接收 `nodeId`/`resultId`/`focusCommentId` 并在 `<img>` 同级缩放包裹层上叠加归一化坐标 `[0, 1]` 锚点图钉（按 `img.getBoundingClientRect()` 换算）。
- 视频当前仅在节点与详情内联播放，需新增懒加载的 `CanvasVideoReviewModal.tsx`（参考 `CanvasVideoEraseModal.tsx` 的原生 `<video ref>` + `Slider` 毫秒级 `seek` 与 `pendingSeekMsRef` 解决 `loadedmetadata` 竞态），在进度条上展示批注时间码标记点、支持「冻结当前帧打点」、逐帧微调（`±40ms` / `±100ms`）及抽屉点击一键 `focusNode` + 打开视频灯箱并精确 seek 至 `timecode_ms`；音频节点复用同一时间码批注模型并支持节点内或弹窗定位试听。
- 快捷键保护：`CanvasPage.tsx:1426-1437` 需将视频审片弹窗、图片灯箱、批注输入框纳入守卫，防止输入批注或空格播放视频时误触发画布快捷键。
- 懒加载边界：所有新增 `@xyflow/react` 导入严格限制在 `frontend/src/plugins/drama/canvas/` 下，不得污染主包或 `vendor-*`。
