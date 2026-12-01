# 技术设计：画布便签节点与音视频帧级审片批注（#36）

## 1. 架构总览与改动边界

```text
backend/
├── alembic/versions/
│   └── 0090_drama_canvas_notes_and_comments.py      [新增] 扩展 node type CHECK + 新建 drama_canvas_comments
├── app/
│   ├── plugins/drama/
│   │   ├── canvas_models.py                         [扩展] CANVAS_NODE_TYPES + DramaCanvasComment + 常量
│   │   ├── models.py                                [扩展] re-export DramaCanvasComment
│   │   ├── canvas_schemas.py                        [扩展] NodeType/ResultKind/NoteColor + Comment CRUD Schemas
│   │   ├── canvas_transfer.py                       [扩展] 注册 drama_canvas_comments 规则、校验与快照状态
│   │   ├── agent_tools.py                           [扩展] note 尺寸/settings/整组与指定运行跳过或拒绝
│   │   ├── api/canvas.py                            [扩展] 新增 6 个审片批注 HTTP 路由
│   │   └── services/
│   │       ├── canvas.py                            [扩展] note 禁连线/禁设结果 + delete_canvas/OpDeleteNode 清批注
│   │       ├── canvas_run.py                        [扩展] 显式拒绝 note 运行与输入预览
│   │       ├── canvas_fingerprint.py                [扩展] note 恒不 stale、不参与上下游传播
│   │       └── canvas_comments.py                   [新增] 审片批注 CRUD、权限屏障、幂等与聚合查询
│   └── services/
│       ├── admin_service.py                         [扩展] 删号前匿名化 drama_canvas_comments
│       ├── backups/sqlite_restore.py                [扩展] 0090 快照表/列完整性校验
│       └── project_transfer/
│           ├── exporter.py                          [扩展] VERSION=23, APP_SCHEMA="0090"
│           └── importer.py                          [扩展] _migrate_v22_to_v23 兼容与防夹带
└── tests/
    ├── test_drama_canvas_notes_and_comments.py      [新增] 便签与审片批注全链路专项测试
    ├── test_drama_canvas_migration.py               [扩展] 0090 迁移升降级与 SQLite 快照恢复测试
    ├── test_drama_canvas_transfer.py                [扩展] v23 便签/批注往返与 v22 兼容/拒夹带测试
    └── (22 个版本断言测试文件)                        [同步] (22, "0089") -> (23, "0090")

frontend/
└── src/
    ├── theme/palette.ts                             [扩展] canvasNotes / minimap.nodes.note / canvasComments 亮暗配色
    └── plugins/drama/canvas/
        ├── connectionCases.json                     [扩展] note 禁连线用例
        ├── types.ts                                 [扩展] NodeType/NoteColor/CanvasComment 类型
        ├── api.ts                                   [扩展] 审片批注 API 方法
        ├── model.ts                                 [扩展] canAcceptIncoming/validateConnection/nodeTypeLabel 适配 note
        ├── layout.ts                                [扩展] estimateNodeSize/allowedTypes/computeTopologicalLevels/autoLayout/workflow
        ├── comments.ts                              [新增] 批注纯逻辑：时间码格式化/解析、线程筛选、未解决计数、锚点钳制、安全 Markdown AST
        ├── comments.test.ts                         [新增] 批注与安全 Markdown（含 XSS 拦截）单元测试
        ├── nodeContext.ts                           [扩展] 新增 onOpenVideoReview、onAddNodeComment 等回调
        ├── CanvasNoteNode.tsx                       [新增] 便签节点组件（标题、安全 Markdown 预览/编辑、6 色切换、无连线端口）
        ├── CanvasCommentPins.tsx                    [新增] ReactFlow ViewportPortal 画布图钉层 + 坐标打点浮窗
        ├── CanvasCommentsDrawer.tsx                 [新增] 顶栏审片批注抽屉（筛选、嵌套回复、解决/重开、删除、一键跳转定位）
        ├── CanvasVideoReviewModal.tsx               [新增] 懒加载视频帧级审片灯箱（毫秒级 seek、进度条批注标点、画面坐标+帧打点）
        ├── CanvasToolbarOverlays.tsx                [扩展] 升级 ImageLightboxModal 支持归一化局部打点与批注侧栏
        ├── CanvasNodes.tsx                          [扩展] VideoCanvasNode 增审片灯箱入口；AudioCanvasNode 增时间码批注入口
        ├── CanvasAudioNode.tsx                      [扩展] 音频时间码批注与外部 seek 联动
        ├── CanvasMiniMap.tsx                        [扩展] 适配 note 节点渲染与图例
        ├── CanvasGraph.tsx                          [扩展] 注册 note 节点、ViewportPortal 图钉层、focusPoint、打点模式
        ├── CanvasContextMenu.tsx                    [扩展] 补全 +便签、便签色板、打开视频审片入口
        ├── NodeDetails.tsx                          [扩展] 便签专用详情面板（跳过 results/inputs）与节点批注快捷入口
        ├── CanvasPage.tsx                           [扩展] +便签按钮、顶栏未解决批注计数、抽屉/灯箱/定位编排与快捷键守卫
        └── canvas.css                               [扩展] 便签、图钉、审片抽屉与灯箱响应式样式（零硬编码颜色）
```

---

## 2. 数据库模型与 Alembic 迁移 `0090`

### 2.1 `DramaCanvasNode` 变更（零新增列）
- `CANVAS_NODE_TYPES = ("text", "image", "video", "audio", "script", "note")`
- `CANVAS_NOTE_COLORS = CANVAS_GROUP_COLORS`（`("default", "blue", "green", "amber", "purple", "rose")`）
- `ck_drama_canvas_nodes_type` 变更为：`type IN ('text','image','video','audio','script','note')`
- 便签字段映射：
  - `text`：Markdown 备注正文（`max_length=20_000`）
  - `settings`：`{"title"?: str (≤100), "color"?: NoteColor}`

### 2.2 新增表 `drama_canvas_comments`（`DramaCanvasComment`）

```python
CANVAS_COMMENT_TARGET_TYPES = ("canvas", "image", "video", "audio", "node")

class DramaCanvasComment(TimestampMixin, Base):
    __tablename__ = "drama_canvas_comments"
    __table_args__ = (
        CheckConstraint("target_type IN ('canvas','image','video','audio','node')", name="target_type"),
        CheckConstraint("(anchor_x IS NULL) = (anchor_y IS NULL)", name="anchor_pair"),
        CheckConstraint("timecode_ms IS NULL OR (timecode_ms >= 0 AND timecode_ms <= 3600000)", name="timecode"),
        CheckConstraint(
            "parent_id IS NOT NULL OR target_type <> 'canvas' OR "
            "(node_id IS NULL AND anchor_x IS NOT NULL AND anchor_y IS NOT NULL AND timecode_ms IS NULL)",
            name="canvas_anchor",
        ),
        CheckConstraint("parent_id IS NOT NULL OR target_type = 'canvas' OR node_id IS NOT NULL", name="node_required"),
        CheckConstraint("parent_id IS NULL OR parent_id <> id", name="parent_not_self"),
        CheckConstraint(
            "parent_id IS NULL OR (anchor_x IS NULL AND anchor_y IS NULL AND timecode_ms IS NULL AND resolved = false)",
            name="reply_clean",
        ),
        UniqueConstraint("author_id", "operation_id", name="uq_drama_canvas_comments_author_operation"),
        Index("ix_drama_canvas_comments_canvas_parent", "canvas_id", "parent_id", "id"),
        Index("ix_drama_canvas_comments_node", "node_id", "id"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    canvas_id: Mapped[int] = mapped_column(ForeignKey("drama_canvases.id", ondelete="CASCADE"), index=True)
    node_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("drama_canvas_nodes.id", ondelete="CASCADE"), nullable=True
    )
    result_id: Mapped[int | None] = mapped_column(
        ForeignKey("drama_canvas_results.id", ondelete="SET NULL"), index=True, nullable=True
    )
    parent_id: Mapped[int | None] = mapped_column(
        ForeignKey("drama_canvas_comments.id", ondelete="CASCADE"), index=True, nullable=True
    )
    target_type: Mapped[str] = mapped_column(String(16))
    anchor_x: Mapped[float | None] = mapped_column(Float, nullable=True)
    anchor_y: Mapped[float | None] = mapped_column(Float, nullable=True)
    timecode_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    body: Mapped[str] = mapped_column(Text)
    author_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), index=True, nullable=True)
    author_name: Mapped[str] = mapped_column(String(64))
    operation_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    resolved: Mapped[bool] = mapped_column(Boolean, default=False, server_default=sa.false(), nullable=False)
    resolved_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    resolved_by_name: Mapped[str | None] = mapped_column(String(64), nullable=True)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
```

> **SQLite 布尔字面量注意**：在 `reply_clean` CHECK 约束中，为同时兼容 PostgreSQL（`BOOLEAN`）与 SQLite（`0/1`），应写成 `NOT resolved`（PostgreSQL 与 SQLite 均将 `NOT resolved` 解析为布尔假校验，或 `resolved = false` 在 SQLite 3.23+ 与 PG 均合法；建议用 `NOT resolved` 并在 PG/SQLite 迁移测试验证！）。

### 2.3 Alembic `0090_drama_canvas_notes_and_comments.py` 细节
- `revision = "0090"`, `down_revision = "0089"`。
- `upgrade()`：复用 `_sqlite_fk_guard()`：
  1. `batch_alter_table("drama_canvas_nodes", **sqlite_rebuild)` 更新 `ck_drama_canvas_nodes_type` 增加 `'note'`；
  2. `op.create_table("drama_canvas_comments", ..., sqlite_autoincrement=True)` 与对应索引。
- `downgrade()`：
  1. PostgreSQL 先 `LOCK TABLE drama_canvas_nodes, drama_canvas_comments IN ACCESS EXCLUSIVE MODE`；
  2. 任一存在性命中即抛 `RuntimeError` 拒绝有损降级：
     - `SELECT 1 FROM drama_canvas_comments LIMIT 1` → `"仍有短剧画布审片批注记录，请先备份或删除后再降级"`
     - `SELECT 1 FROM drama_canvas_nodes WHERE type = 'note' LIMIT 1` → `"仍有短剧画布便签节点，请先备份后再降级"`
  3. 均为空时，在 `_sqlite_fk_guard()` 内 `drop_table("drama_canvas_comments")` 并回缩 `ck_drama_canvas_nodes_type`。
- `backend/app/services/backups/sqlite_restore.py`：在 `_snapshot_revision()` 头部新增 `int(revision) >= 90` 检查 `drama_canvas_comments` 表及其全部必需列。

---

## 3. 后端 HTTP 契约与服务边界

### 3.1 路由清单（挂载于 `backend/app/plugins/drama/api/canvas.py`，前缀 `/api/v1/plugins/drama`）

| 方法与路径 | 依赖 | 请求 / 查询参数 | 响应 | 权限 |
|---|---|---|---|---|
| `GET /canvases/{cid}/comments` | `CurrentUser` | 可选查询：`status=all\|unresolved\|resolved`、`target_type=...`、`node_id=...` | `CanvasCommentListOut` (`{items: list[CanvasCommentThreadOut], unresolved_count: int, total_count: int}`) | `owner` / `accepted editor` / `accepted viewer`（其他 404） |
| `POST /canvases/{cid}/comments` | `EditorUser` | `CanvasCommentCreate` (`{target_type, node_id?, result_id?, anchor_x?, anchor_y?, timecode_ms?, body, operation_id?}`) | `201 CanvasCommentThreadOut` | `owner` / `editor` / `viewer` |
| `POST /canvases/{cid}/comments/{comment_id}/replies` | `EditorUser` | `CanvasCommentReplyCreate` (`{body, operation_id?}`) | `201 CanvasCommentReplyOut` | `owner` / `editor` / `viewer` |
| `PATCH /canvases/{cid}/comments/{comment_id}` | `EditorUser` | `CanvasCommentPatch` (`{resolved: bool}`) | `200 CanvasCommentThreadOut` | `owner` / `editor`（`viewer` → 403） |
| `DELETE /canvases/{cid}/comments/{comment_id}` | `EditorUser` | - | `204 No Content` | `owner` 可删任意；`editor` 仅可删本人；`viewer` → 403 |

### 3.2 审片批注 Schema 与业务校验规则

- **正文清理**：沿用 `TimelineSubtitleIn` 的控制字符清洗规则（保留 `\n`，去除 `Cc` 控制字符并 `.strip()`），长度 `1..2000` 字。
- **锚点合法性校验（服务端强制）**：
  - `target_type == "canvas"`：`node_id` 必须为 `None`，`result_id` 必须为 `None`，`timecode_ms` 必须为 `None`，`anchor_x`/`anchor_y` 必填且有限（`abs <= 1_000_000`）。
  - `target_type == "image"`：`node_id` 必填且必须属于该画布、节点 `type == "image"`；`anchor_x`/`anchor_y` 必填且 ∈ `[0.0, 1.0]`；`timecode_ms` 必须为 `None`。
  - `target_type == "video"`：`node_id` 必填且属于该画布、节点 `type == "video"`；`timecode_ms` 必填整数 ∈ `[0, 3_600_000]`；`anchor_x`/`anchor_y` 要么同为 `None`，要么同 ∈ `[0.0, 1.0]`（允许视频画面局部打点！）。
  - `target_type == "audio"`：`node_id` 必填且属于该画布、节点 `type == "audio"`；`timecode_ms` 必填整数 ∈ `[0, 3_600_000]`；`anchor_x`/`anchor_y` 必须为 `None`。
  - `target_type == "node"`：`node_id` 必填且属于该画布（任意业务节点或便签节点）；`anchor_x`/`anchor_y`/`timecode_ms` 必须为 `None`。
  - 若提供 `result_id`：必须存在于 `drama_canvas_results` 且 `result.node_id == node_id`（否则 400）。
- **版本过期提示（只读计算）**：
  - `CanvasCommentThreadOut` 附带计算字段 `result_outdated: bool`（当顶层批注记录了 `result_id` 且目标节点的 `current_result_id != result_id`，或目标节点的媒体结果已被删除/替换时置为 `True`；若单书导入后 `result_id is None` 则为 `False`）。
- **权限屏障 helper（`services/canvas_comments.py`）**：
  ```python
  async def _get_comment_canvas(
      db: AsyncSession, actor_id: int, canvas_id: int, *, write: bool = False
  ) -> tuple[DramaSeries, DramaCanvas, ProjectAccess]:
      sid = await db.scalar(select(DramaCanvas.series_id).where(DramaCanvas.id == canvas_id))
      if sid is None:
          raise NotFoundError("画布不存在")
      series = await db.get(DramaSeries, sid)
      if series is None:
          raise NotFoundError("画布不存在")
      _, access, _ = await project_access.resolve_access(db, actor_id, series.project_id, for_update=write)
      if access.role != "owner" and not access.is_collaborator:
          raise NotFoundError("画布不存在")
      canvas = await db.get(DramaCanvas, canvas_id, populate_existing=True)
      if canvas is None or canvas.series_id != series.id:
          raise NotFoundError("画布不存在")
      return series, canvas, access
  ```
  - 所有写接口在锁内再查最新 `canvas` 与目标 `node`/`comment`，确保与撤权、软删、删画布、删节点并发串行安全。
- **幂等 `operation_id`**：
  - 创建顶层批注或回复时，若传入合法 UUID `operation_id`，先查 `(author_id == actor.id, operation_id == str(op_id))`：
    - 存在且载荷（`canvas_id`, `parent_id`, `target_type`, `node_id`, `anchor_x`, `anchor_y`, `timecode_ms`, `body`）一致 → 直接幂等返回原记录；
    - 存在但载荷不一致 → 返回 `409 ConflictError("该操作标识已用于另一条批注", extra={"code": "canvas_comment_operation_conflict"})`。
- **删除规则与清理**：
  - 删除顶层批注：先 `delete` 其子回复（`parent_id == comment.id`）再删顶层行（兼顾 SQLite 外键与自引用顺序）。
  - 删除单条回复：仅删该回复行。
  - `services/canvas.py`：
    - `delete_canvas`：在删节点之前，先 `UPDATE drama_canvas_comments SET parent_id = NULL WHERE canvas_id = :cid`，再 `DELETE FROM drama_canvas_comments WHERE canvas_id = :cid`。
    - `OpDeleteNode`：在删节点之前，先清除 `node_id == node.id` 的批注（同样先置空其 `parent_id` 再删）。
- **删号匿名化（`services/admin_service.py`）**：
  - 在 `delete_user` 匿名化 `AnnotationMessage` 之后，紧接处理 `DramaCanvasComment`：
    - `author_id == user_id` → `author_name="已注销用户", operation_id=None`；
    - `resolved_by_id == user_id` → `resolved_by_name="已注销用户"`。

---

## 4. 单书备份 v23 设计与反射自洽

1. **`exporter.py`**：`VERSION = 23`, `APP_SCHEMA = "0090"`。
2. **`canvas_transfer.py`**：
   - 在 `CANVAS_TRANSFER_RULES` 末尾追加：
     ```python
     TableRule(
         "drama_canvas_comments",
         cm.DramaCanvasComment,
         lambda pid: cm.DramaCanvasComment.canvas_id.in_(_canvases(pid)),
         fk={
             "canvas_id": "drama_canvases",
             "node_id": "drama_canvas_nodes",
             "parent_id": "drama_canvas_comments",
         },
         deferred=frozenset({"parent_id"}),
         exclude=("result_id", "author_id", "resolved_by_id", "operation_id"),
     )
     ```
   - `canvas_backup_state(db, pid)`：同时返回画布修订列表与批注表聚合状态 `(count, resolved_count, max_id, max_updated_at, null_author_count, null_resolver_count)`，保障导出流式读出一致性。
   - `validate_canvas_backup(tables)`：
     - 校验 `drama_canvas_comments` 必存在、单画布 ≤ 1000 条；
     - 校验每行 `body`（1–2000）、`author_name`（1–64）、`target_type` 合法、`node_id` 归属同一 `canvas_id`、节点类型与 `target_type` 一致、锚点坐标范围与时间码范围合法；
     - 校验 `parent_id` 若非空：引用的父行存在、同画布、同 `node_id`、同 `target_type`、父行 `parent_id is None`（两层无环）、且回复行锚点/时间码为 `None`、`resolved is False`。
3. **`importer.py`**：
   - 新增 `_V23_DRAMA_CANVAS_COMMENT_TABLES = ("drama_canvas_comments",)` 与 `_migrate_v22_to_v23(data)`：
     - 若 `version < 23` 夹带非空 `drama_canvas_comments` → 400 `"旧版备份不支持短剧画布审片批注资料，请使用原始版本文件"`；缺省/空数组补 `[]`。
     - 若 `version < 23` 的 `drama_canvas_nodes` 含 `type == "note"` → 400 `"旧版备份不支持短剧画布便签节点，请使用原始版本文件"`。
   - 注册 `22: _migrate_v22_to_v23`。

---

## 5. 前端架构与核心交互设计

### 5.1 主题配色（`frontend/src/theme/palette.ts`）
- 新增 `CanvasNoteColorKey = CanvasGroupColorKey`、`CanvasNoteTone { bg, headerBg, border, text, muted, dot }`，在 `LIGHT` / `DARK` 中配置 6 组柔和便签纸配色（确保正文与背景对比度 ≥ 4.5:1）。
- 在 `LIGHT.minimap.nodes` / `DARK.minimap.nodes` 新增 `note` 配色。
- 新增 `CanvasCommentPalette { pinBg, pinText, pinBorder, pinResolvedBg, pinResolvedText, pinActiveHalo, timelineMarker, timelineMarkerResolved }`，供画布图钉、图片锚点与视频时间轴标记使用。

### 5.2 纯逻辑模块 `frontend/src/plugins/drama/canvas/comments.ts`
零 React / DOM 依赖，便于 Vitest Node 环境完整单测：
- `formatTimecodeMs(ms: number): string`（如 `2400 -> "00:02.4"`，`65300 -> "01:05.3"`）与 `parseTimecodeToMs(text: string): number | null`；
- `clampUnitCoord(v: number): number`（钳制 `[0, 1]` 并保留 4 位小数）；
- `filterCanvasComments(items, { status, targetType, nodeId? })` 与 `countUnresolvedComments(items)`；
- `resolveCommentJumpAction(comment, canvas)`：统一计算点击批注后的跳转动作（`canvas_point` / `image_lightbox` / `video_review` / `audio_focus` / `node_focus` / `missing_node`）；
- `parseNoteMarkdownBlocks(markdown: string)` 与 `parseInlineMarkdown(text: string)`：安全解析 Markdown 结构块（标题、代码块、引用块、分割线、无序/有序/任务列表、段落）与行内格式（加粗、斜体、删除线、行内代码、仅放行 `https?://` 的链接），不生成任何原始 HTML。

### 5.3 核心前端组件交互细节
1. **`CanvasNoteNode.tsx`**：
   - 不渲染 `<Handle>`；卡片顶部显示标题、语义底色切换 Popover、编辑/预览切换开关；
   - 预览态使用 `NoteMarkdown` 渲染安全 Markdown；双击内容区进入 `<TextArea>` 编辑态（`nodrag nowheel`），失焦或按 `Ctrl/Cmd+Enter` 通过 `onUpdateNodeText` 提交（自动纳入 800ms 撤销合并）；
   - 右下角支持拖拽调整宽高（或通过 `NodeResizer` 仅在选中且可编辑时启用，拖拽结束派发 `update_node { width, height }`）。
2. **`CanvasCommentPins.tsx`**：
   - 挂载于 `<ReactFlow>` 内部 `<ViewportPortal>`，渲染 `target_type === "canvas"` 的顶层批注图钉（带序号/未解决态脉冲环/已解决低饱和打勾样式）；
   - 结合 `useViewport().zoom` 反向轻微补偿图钉缩放，保证缩小时仍易点击；
   - 点击图钉打开预览气泡或定位右侧审片抽屉中的对应线程；
   - 当「画布打点模式」开启时，点击画布通过 `screenToFlowPosition` 获取精确坐标，在落点弹出轻量输入浮窗提交 `target_type: "canvas"` 批注，按 `Escape` 退出。
3. **`CanvasCommentsDrawer.tsx`**：
   - 右侧抽屉 `width="min(440px, 100vw)"`，顶栏带状态筛选（全部 / 未解决 / 已解决）与锚点类型筛选；
   - 每条线程卡片显示：锚点徽标（画布坐标 / 图片锚点 / 视频 `00:02.4` / 音频 `00:05.0` / 节点名）、状态 Tag（`待处理` / `已解决`）、首条评论作者与 `formatTime`、回复计数与展开/折叠的嵌套回复列表；
   - 操作区：点击卡片或「定位」按钮触发一键跳转（画布坐标 → `focusPoint`；图片 → `focusNode` + 打开图片灯箱高亮锚点；视频 → `focusNode` + 打开视频审片灯箱并 `seek` 至 `timecode_ms`；音频 → `focusNode` 并触发音频节点 `seek`）；支持回复、标记已解决/重新打开（按 `canResolve` 门控）、删除（按 `canDelete` 门控）。
4. **`ImageLightboxModal` 升级（`CanvasToolbarOverlays.tsx`）**：
   - 接收当前图片节点信息与该节点的 `image` 类型批注列表；
   - 左侧缩放舞台内使用 `inline-block` 包裹 `<img>` + 锚点叠加层，按 `img.getBoundingClientRect()` 换算归一化 `[0, 1]` 坐标；
   - 点击图片放置临时打点图钉并聚焦右侧输入框提交；悬停或点击图钉与右侧图片批注列表双向联动。
5. **`CanvasVideoReviewModal.tsx`（`React.lazy` 懒加载）**：
   - 左侧视频播放器区：原生 `<video ref={videoRef} playsInline preload="auto" />`（播放区点击可选启用画面落点，或下方工具栏点击「在当前帧打点」自动 `pause()`）；自定义控制条含播放/暂停、`-100ms` / `-40ms` / `+40ms` / `+100ms` 步进按钮、当前 `MM:SS.d` / 总时长展示、进度条 `Slider` 以及进度条上方的批注时间码标记点轨道；
   - 解决 `loadedmetadata` 竞态：通过 `pendingSeekMsRef` + `seekNonce`，无论是首次打开还是已打开状态下点击抽屉另一条时间码，都能精准 `pause()` 并 `currentTime = clamp(ms / 1000, 0, Math.max(0, duration - 0.001))`；
   - 画面上若批注附带 `anchor_x`/`anchor_y`，同步在视频画面叠加层中渲染对应时间窗口（如 `|currentMs - timecode_ms| <= 300ms` 或被选中的批注）的局部图钉；
   - 右侧视频批注列表按 `timecode_ms` 升序排列，支持点击列表项瞬间跳转对应帧、发表回复、标记已解决/重开。

---

## 6. 风险点与回滚策略

| 风险点 | 潜在影响 | 缓解措施 | 回滚策略 |
|---|---|---|---|
| **单书备份升版 v23 破坏既有测试** | 全库 22 个测试硬编码断言 `(22, "0089")` 失败 | 精确检索全部断言点同步更新；保留完整 v19–v22 兼容与拒夹带用例 | 回退 `exporter.py`/`importer.py`/`canvas_transfer.py` 与测试版本号 |
| **SQLite `0090` 改 CHECK 约束破坏外键或自增** | 重建 `drama_canvas_nodes` 时误触发 CASCADE 删除边/结果 | 严格复用 `0089` 的 `_sqlite_fk_guard()` + `recreate="always"` + `PRAGMA foreign_key_check` | 降级检查无新增数据后回退到 `0089` |
| **媒体 `result_id` 导致备份导入 400** | `_check_refs` 找不到未导出的视频/图片结果 ID | 将 `result_id` 放入 `TableRule.exclude`，导出/导入只映射 `canvas_id`/`node_id`/`parent_id`，通过全部反射测试 | 单书规则局部调整，不影响数据库 schema |
| **批注并发修改导致画布结构保存 409** | 审片者发批注打断正在排版的编辑者 | 审片批注写入独立于 `DramaCanvas.revision`，仅纳入 `canvas_backup_state` 快照守卫 | 天生隔离，无需回滚 |
| **智能体/整组运行误触 `note` 节点** | 分组内放便签后整组运行报 400 或工作流校验崩溃 | 同步改造 `agent_tools.py`（`AgentNodeSettings` + `_resolve_run_order`）、`canvas_run.py` 与前端 `layout.ts` | 单点修复即可 |
| **前端硬编码颜色或 `@xyflow/react` 漏入主包** | `noHardcodedColors.test.ts` 失败或首屏 bundle 暴涨 | 所有颜色收口到 `palette.ts`；新增画布组件与 `ViewportPortal` 留在 `canvas/` 懒加载域并用 `vite build` 核验 chunk | 按构建与单测报告即时修正 |
