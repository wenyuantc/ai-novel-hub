# 技术设计：短剧无限画布对标 LibTV 全面升级

## 1. 数据模型与迁移设计（Alembic `0088`）

### 1.1 新增与变更表结构

1. **`drama_canvas_groups`**（画布分组框，UUID 主键，跟随画布级联删除）
   - `id`: `String(36)` PK（客户端生成标准 UUID）
   - `canvas_id`: `Integer` FK `drama_canvases.id ON DELETE CASCADE`，`index=True`
   - `title`: `String(100)` NOT NULL, default `"新建分组"`
   - `color`: `String(24)` NOT NULL, default `"default"`, `CheckConstraint("color IN ('default','blue','green','amber','purple','rose')")`
   - `x`, `y`: `Float` NOT NULL, default `0.0`
   - `width`, `height`: `Float` NOT NULL, `CheckConstraint("width > 0")`, `CheckConstraint("height > 0")`
   - `created_at`, `updated_at`: `TimestampMixin`
   - 常量上限：`MAX_GROUPS_PER_CANVAS = 50`

2. **`drama_canvas_nodes` 扩展列**
   - 新增 `group_id`: `String(36)` nullable, FK `drama_canvas_groups.id ON DELETE SET NULL`, `index=True`
   - **关键坐标设计决定**：所有节点继续在 `drama_canvas_nodes` 中保存**画布绝对坐标 `(x, y)`**，不使用相对父坐标。原因：
     - 后端 `canvas_run.py` 按 `(y, x, node_id)` 排序上游文本与参考图，绝对坐标确保跨组/组内排序语义零破坏；
     - 打组/解组、409 冲突重放与 Undo/Redo 无需重算子节点坐标；
     - 前端渲染时分组框作为 `zIndex: -1` 的底层容器节点，拖动分组框时在 `CanvasGraph` 实时同步平移成员节点并在 `onNodeDragStop` 原子提交 `[update_group, ...update_node]`，彻底规避 React Flow `parentId` 与 `onlyRenderVisibleElements`/`MiniMap`/边层级裁剪的兼容性问题。

3. **`drama_canvas_workflows`**（个人跨剧工作流模板库）
   - `id`: `Integer` PK (`sqlite_autoincrement=True`)
   - `owner_id`: `Integer` FK `users.id ON DELETE CASCADE`, `index=True`
   - `name`: `String(100)` NOT NULL
   - `description`: `Text` NOT NULL, default `""`
   - `graph`: `JSON` NOT NULL（经 `CanvasWorkflowGraph` 严格校验）
   - `created_at`, `updated_at`: `TimestampMixin`
   - 常量上限：`MAX_WORKFLOWS_PER_USER = 100`，单模板节点 `<= 100`、连线 `<= 300`、分组 `<= 20`。

### 1.2 Alembic `0088_drama_canvas_groups_workflows.py` 兼容策略
- `down_revision = "0087"`，`revision = "0088"`。
- 创建 `drama_canvas_groups` 与 `drama_canvas_workflows`。
- 为 `drama_canvas_nodes` 增加 `group_id` 列、外键与索引：
  - PostgreSQL：直接 `op.add_column` + `op.create_foreign_key` + `op.create_index`。
  - SQLite：使用 `op.batch_alter_table("drama_canvas_nodes")` 添加列、命名外键 `fk_drama_canvas_nodes_group_id_drama_canvas_groups`（`ondelete="SET NULL"`）与索引 `ix_drama_canvas_nodes_group_id`，保持原有 `ck_*` 与 `fk_*`（含 `current_result_id`）完整不变；不修改 SQLite 外键开关，严格遵守 `deployment-migrations.md` 外层事务边界。
- `downgrade()`：先对 PG 锁表，检查 `drama_canvas_groups`、`drama_canvas_workflows` 非空或 `drama_canvas_nodes.group_id IS NOT NULL` 时抛 `RuntimeError` 阻止有损降级；清空后删除列、索引与两张新表。
- 同步更新 `backend/app/services/backups/sqlite_restore.py` 对 `int(revision) >= 88` 的表与列校验。

---

## 2. 后端 HTTP 契约、操作语义与单书备份 `v21`

### 2.1 批量操作扩展（`POST /api/v1/plugins/drama/canvases/{cid}/ops`）
在现有 7 种 `CanvasOp` 基础上新增 3 种分组操作，并扩展节点操作的 `group_id` 字段：
- `OpAddGroup`: `{ op: "add_group", id: UUIDStr, title?: str, color?: GroupColor, x: FiniteFloat, y: FiniteFloat, width: PositiveDim, height: PositiveDim }`
- `OpUpdateGroup`: `{ op: "update_group", id: UUIDStr, title?: str, color?: GroupColor, x?: FiniteFloat, y?: FiniteFloat, width?: PositiveDim, height?: PositiveDim }`
- `OpDeleteGroup`: `{ op: "delete_group", id: UUIDStr }`（服务端先将该分组下所有成员节点 `group_id` 置 `None`，再删除分组）
- `OpAddNode` / `OpUpdateNode`: 增加可选 `group_id: UUIDStr | None`；若显式传入非空 `group_id`，校验目标分组存在于当前画布内，否则返回 `400 canvas_group_not_found`。
- `CanvasDetailOut`: 增加 `groups: list[CanvasGroupOut]`；`CanvasNodeOut`: 增加 `group_id: str | None`。

### 2.2 工作流模板接口（`/api/v1/plugins/drama/canvas-workflows`）
全部挂在 `backend/app/plugins/drama/api/canvas.py`（自动受插件启停门禁约束），service 位于 `backend/app/plugins/drama/services/canvas_workflows.py`：
- `GET /canvas-workflows` → `list[CanvasWorkflowOut]`（按 `updated_at desc, id desc` 返回 `owner_id == user.id` 的模板）
- `POST /canvas-workflows`（`EditorUser`, `201`）→ `CanvasWorkflowOut`（校验图结构：节点 key 唯一、类型合法、settings 剥离 `ai_config_id` 后通过 `validate_node_settings`、分组 key 唯一且 `group_key` 有效、连线复用 `validate_connection` 保证无自连/重边/成环/非法类型；校验单用户 100 条上限）
- `PATCH /canvas-workflows/{wid}`（`EditorUser`）→ `CanvasWorkflowOut`（更新 `name`/`description`，校验归属，非本人返回 404）
- `DELETE /canvas-workflows/{wid}`（`EditorUser`, `204`）→ 校验归属，非本人返回 404
- `test_cross_user_isolation` 补充工作流模板跨用户 404 校验。

### 2.3 单书备份升级 `v20 → v21`
- `exporter.py`: `VERSION = 21`, `APP_SCHEMA = "0088"`。
- `canvas_transfer.py`:
  - `CANVAS_TRANSFER_RULES` 在 `drama_canvases` 后、`drama_canvas_nodes` 前插入 `drama_canvas_groups` 规则（`fk={"canvas_id": "drama_canvases"}`）。
  - `drama_canvas_nodes` 规则增加 `fk={"canvas_id": "drama_canvases", "group_id": "drama_canvas_groups"}`（`importer.py` 原生支持 String/UUID 主键新生成与可空 FK 重映射）。
  - `validate_canvas_backup` 校验分组 UUID、单画布上限 50、标题非空、颜色枚举、正宽高，以及节点的 `group_id` 必须指向同画布分组。
- `importer.py`: 新增 `_migrate_v20_to_v21`，拒绝旧版（`<= v20`）夹带非空 `drama_canvas_groups` 或节点携带非空 `group_id`；合法旧版补空 `tables["drama_canvas_groups"] = []`。
- `manifest.py`: `not_exported` 登记 `"drama_canvas_workflows"`。

---

## 3. 前端架构与核心模块设计

所有画布前端模块均位于 `frontend/src/plugins/drama/canvas/`，保持由路由 `load: () => import('./canvas/CanvasPage')` 懒加载。

### 3.1 数据与纯逻辑层
- **`types.ts`**：新增 `GroupColor`、`CanvasGroup`、`CanvasWorkflowGraph`、`CanvasWorkflow`、扩展 `CanvasNode.group_id` / `CanvasDetail.groups` / `CanvasOp`（含 `add_group` / `update_group` / `delete_group`）。
- **`model.ts`**：
  - 扩展 `applyOpLocally`、`coalesceOps`、`replayOpsOnServer`、`buildForceOverwriteOps`、`opSummary` 全面支持分组操作与 `group_id`（`delete_group` 同步清除成员 `group_id`；`add_group` 后 `update_group` 合并进 `add_group`；未提交即删除抵消）。
  - 保持既有 `validateConnection` 与 `connectionCases.json` 零改动兼容。
- **`layout.ts`（新建）**：
  - `computeAutoLayout(nodes, edges, measured?)`：Kahn 拓扑分层 + 上游重心排序的零依赖纯 TS DAG 自动排版（同时保留或重算分组外接包围盒）。
  - `computeAlignment(nodes, selectedIds, mode, measured?)`：6 向对齐与水平/垂直等距分布。
  - `computeDerivedNodePosition(anchorNode, direction, existingNodes, measured?)`：衍生节点防重叠定位。
  - `allowedTypesForPort(node, handleType)`：按连线规则计算拖线新建/端口 `+` 的合法节点类型列表。
  - `computeGroupBounds(memberNodes, measured?)`：按成员节点集合计算带内边距与标题栏高度的外接分组框坐标与宽高。
  - `extractWorkflowGraph(nodes, edges, groups, selectedNodeIds, selectedGroupIds)`：抽取选中子图/分组为归一化相对坐标的 `CanvasWorkflowGraph`，自动把引用节点转为通用占位节点、剥离 `ai_config_id` 并统计转换数量。
  - `buildPasteSubgraphOps` / `buildWorkflowInsertOps`：重生成新 UUID 并平移到落点，生成 `[...add_group, ...add_node, ...add_edge]` 原子操作批次（含 300 节点 / 50 分组上限保护）。
  - `computeTopologicalLevels(nodeIds, nodes, edges)`：为「整组运行」生成拓扑分层执行计划（仅纳入可执行的非引用节点）。
- **`history.ts`（新建）**：
  - `CanvasUndoRedoHistory`：会话级逆向历史栈（上限 50 步），支持跨防抖保存的 `undo` / `redo`，完整覆盖节点、连线、分组的增删改操作；对连续文本输入按节点 800ms 时间窗合帧。
- **`controller.ts`**：接入 `CanvasUndoRedoHistory`，暴露 `canUndo` / `canRedo` / `undoLabel` / `redoLabel` / `redo()`，在 409 重载服务端快照时清空历史栈。
- **`workflowPresets.ts`（新建）**：内置 3 套推荐短剧工作流预设（文生图标准流、图生视频标准流、剧本扩写到分镜成片全链路）。

### 3.2 图形与交互组件层
- **`CanvasEdge.tsx`（新建）**：自定义 `DramaCanvasEdge`（`interactionWidth={24}`、悬浮/选中中点 `×` 删除按钮、选中高亮、目标运行中流动虚线动画）。
- **`CanvasNodes.tsx`（升级）**：
  - 升级 `NodePorts`：大热区 `14px` 端口 + `28px` 命中区 + 悬浮 `+` 衍生下游按钮 + 基于 `useConnection()` 的合法目标呼吸高亮与非法目标弱化。
  - 新增 `GroupCanvasNode`：半透明主题语义色分组框（`zIndex: -1`）、顶部可双击改名标题栏、6 色切换器、「整组运行 / 停止」「存为工作流」「解组」「删除」快捷按钮、选中态 `<NodeResizer>`。
  - 升级三类业务节点：`NodeResizer` 持久化 `width`/`height`；图片 `object-fit: contain` 防裁切 + 高清原图灯箱按钮；卡片底部展示上游「文本/图」徽标、画幅/时长摘要与可折叠内联补充提示词；节点头部双击呼出右侧详情栏（方案 A）。
- **`CanvasContextMenu.tsx`（新建）**：画布/节点/分组/连线四类右键菜单与快捷新建浮层（空白双击、拖线松手、端口 `+` 复用），自动边界钳制与 `Esc` 关闭。
- **`CanvasToolbarOverlays.tsx`（新建）**：底部悬浮控制胶囊（`H`/`V`、实时缩放百分比下拉、适配全图 `F`、网格吸附、一键排版、小地图开关、`?` 快捷键面板）、顶部多选批量浮条（打组 `Ctrl+G`、存为模板、6 向对齐/分布、批量生成/复制/删除）、高清原图灯箱 Modal、保存工作流模板 Modal。
- **`CanvasSources.tsx`（升级）**：顶部切换「剧内素材 / 工作流模板」双页签，在模板页签支持搜索、拖拽或点击插入（内置预设 + 个人模板）、重命名、删除。
- **`CanvasGraph.tsx`（升级）**：
  - 修复 `onEdgesChange`（维护 `selectedEdgeIds`）与 `onNodesChange`（同步 `dimensions` 彻底修复 MiniMap 空白）。
  - 集成自定义边、`onReconnect`/`onReconnectEnd`、`onConnectStart`/`onConnectEnd`（Drop-to-Create）、四类右键菜单、空白双击、本地文件拖入、`Space` 临时平移、网格吸附、分组拖动成员联动平移与 `NodeResizer` 尺寸持久化。
- **`CanvasPage.tsx`（升级）**：
  - **方案 A**：将 `selectedNodeId` 与 `inspectorOpen` 分离，单击节点仅高亮选中，点击「详情/历史」/双击节点头/右键「打开详情」才打开右侧 `NodeDetailsPanel`。
  - **整组拓扑运行调度**：维护 `groupRuns: Record<groupId, { status, currentLevel, totalLevels, failedIds, aborted }>`，按 `computeTopologicalLevels` 逐层并发调用既有 `startNodeRun`，监听 `tasks.byNode` 终态后刷新服务端快照并推进下一层，支持随时一键停止并取消本层在途任务。
  - 全套快捷键（`Ctrl/Cmd+Z/Y/Shift+Z/C/V/D/A/G/Shift+G`、`H`/`V`/`F`/`0`/`?`/`Esc`）与 `App.useApp().message` 轻提示。

### 3.3 主题与性能护栏
- 所有颜色使用 `--color-*`、`color-mix()`、`theme.useToken()` 与 `usePalette()`（含 6 种分组框语义色在 `palette.ts` 或 CSS 变量集中定义，严格通过 `noHardcodedColors.test.ts`）。
- 业务节点、分组节点与自定义边全部 `React.memo` + 精确 props 比较；`onlyRenderVisibleElements` 保持开启；视频节点仍延迟挂载 `<MediaVideo>`；仅在拖动/缩放结束时入队防抖同步。

## 4. 风险、权衡与回滚策略
- **风险 1（迁移兼容）**：SQLite `batch_alter_table` 重建表时需完整保留 `current_result_id` 外键与 7 条 `CheckConstraint`。缓解：在 `test_drama_canvas_migration.py` 中沿用既有 SQLAlchemy inspector 全表列/PK/FK/CK/Index 精确等价断言验证。
- **风险 2（测试基线版本号）**：约 18 个既有备份测试显式断言 `(version, app_schema) == (20, "0087")`。缓解：升级至 `(21, "0088")` 并跑全量 pytest 验证零回归。
- **风险 3（整组运行中途异常）**：上游节点失败或页面刷新中断。缓解：单节点仍由后端独立任务执行与追踪，失败节点阻断直接下游但保留已完成节点结果，并支持停止按钮取消在途任务。
- **回滚策略**：前端交互模块相互独立，若单个交互点回归可按模块回退；后端 `0088` 在未写入分组/模板数据时支持安全 `downgrade 0087`，已有数据时强制阻止有损降级。
