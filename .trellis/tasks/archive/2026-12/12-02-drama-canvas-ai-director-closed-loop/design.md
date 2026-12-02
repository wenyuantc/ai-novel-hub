# 技术设计：AI 导演全链路闭环升级（TODOS #38）

## 1. 架构概览与模块边界

本任务不新增 Alembic 迁移（数据库沿用当前 head `0093`），单书备份格式保持 v24（现有备份头 `APP_SCHEMA="0092"` 不变）。全部改动按严格分层落在以下边界：

| 层级 | 文件 | 职责 |
|---|---|---|
| 媒体服务暂存扩展 | `backend/app/media/service.py` | 为 `copy()` / `_publish()` 增加 `staged: bool = False`（默认行为不变）：`staged=True` 时在独立短事务预留 `pending`、释放全部锁后完成物理传输、保留 `status="pending"` 由业务事务 CAS 转 `ready`，失败或取消统一回收为 `deleting` |
| 短剧时间线与回写服务 | `backend/app/plugins/drama/services/canvas_timeline.py`（新增）、`canvas_export.py`、`canvas_writeback.py`、`canvas_media.py` | ① 前后端统一的严格全序拓扑收集、裁剪/转场预计时长、自动音轨与上游台词字幕生成；② 修复 `canvas_export.py:223` 零转场被改为 400ms；③ 修复 `canvas_writeback.py` 整集 `replace` 走 `media_lifecycle.require_idle` + `discard_shots`；④ 拆分 `canvas_media` 资产/分镜无 I/O 挂载辅助函数 |
| 短剧智能体工具层 | `backend/app/plugins/drama/agent_tools.py` | 增强 `drama_canvas_get`（预算控制 + 分页/分视图 + `shots`/时长/时间线）；新增 `drama_canvas_set_timeline`、`drama_canvas_export`、`drama_canvas_sync_assets`；提供 `prepare_sync_assets_media` 与 `cleanup_staged_sync_media` 供确认服务在锁外执行两阶段暂存与安全清理 |
| 核心智能体确认与撤销衔接 | `backend/app/services/agent/tools/base.py`、`backend/app/services/agent/service.py` | ① `ToolCtx` 增加可选 `prepared_media`（仅供确认服务传入已暂存拷贝凭据）；② `decide_change` 在 `conversation_operations.hold` 内、业务根锁外执行 `drama_canvas_sync_assets` 无锁暂存，并在 `finally` 经 `drain(...)` 清理仍为 `pending` 的未提交暂存媒体；③ `execute_change`/`_decide_change` 适配 `drama_canvas_export` 的 `require_task_admission_open` 与提交后 `engine.notify_queue_changed()`；④ `_undo_changes`/`undo_turn` 统一排除 `drama_canvas_*` |
| 系统提示词模板 | `backend/app/ai/prompts/templates/agent.system.system.j2` | 补齐 10 个工具与四阶段导演模式及 `set_timeline` → `export` 分步确认规则 |
| 前端画布与智能体联动 | `frontend/src/api/agent.ts`、`utils/agent.ts`、`AgentChangeCard.tsx`、`AgentConversationView.tsx`、`canvas/model.ts`、`canvas/taskState.ts`、`canvas/exportController.ts`（新增）、`canvas/CanvasPage.tsx`、`canvas/CanvasTimelineDock.tsx`、`developerDocs/pluginContent.ts` | 统一整轮撤销请求快照；共用全序拓扑排序；上提并持久化恢复画布导出任务；精确匹配成片、展示就绪条并单次自动弹出 `MediaVideo` 播放弹窗；归并画布事件并带代次/刷新结果守卫 |

---

## 2. 后端详细设计与关键契约

### 2.1 `drama_canvas_get` 预算与分视图设计（解决 W5）

`CanvasGetArgs` 扩展为：
- `canvas_id: int = Field(gt=0)`
- `view: Literal["summary", "nodes", "sources", "timeline"] = "summary"`
- `page: int = Field(default=1, ge=1, le=200)`
- `page_size: int = Field(default=30, ge=1, le=50)`

规则：
1. **默认 `view="summary"`**（向后兼容既有顶层键 `canvas_id`、`series_id`、`name`、`revision`、`groups`、`nodes`、`edges`、`timeline_clip_count`、`timeline`、`available_sources`、`builtin_workflows`）：
   - 先统计全量节点/来源数量；按当前节点数量自适应截断节点文本摘要（≤ 15 节点保留 160 字，16–30 节点保留 80 字，> 30 节点保留 48 字；省略空 `settings`），`summary` 最多内联前 40 个节点与 80 条边，附 `total_nodes`、`nodes_truncated`；
   - `available_sources` 包含 `looks`、`scenes`、`props`、`episodes`、`shots` 五类，每类在 `summary` 内联前 15 条并附 `totals: {looks, scenes, props, episodes, shots}` 与 `sources_truncated`；
   - `timeline` 始终保留完整结构摘要：`{"clip_count", "audio_track_count", "subtitle_count", "clips": [...前 20 条], "audio_tracks": [...前 15 条], "subtitles_preview": [...前 8 条]}`；
   - 序列化后设硬预算校验（目标 ≤ 7,200 字符，留足 `tool_result` 8000 字符安全余量）：若仍逼近上限，优先收紧 `nodes[].text` 与 `edges` 内联条数，**绝不裁剪 `timeline` 与 `available_sources` 的关键 ID 摘要**，并在 `hints` 中指引使用 `view="nodes"|"sources"|"timeline"` + `page` 续查。
2. **分视图模式**：
   - `view="nodes"`：按 `page`/`page_size` 分页返回节点完整详情（含 `duration_ms`、`script_shot_count`、400 字正文，便签保持白名单 `text=""` 与 `settings={"color": ...}`）及关联边；
   - `view="sources"`：按 `page`/`page_size` 分页返回同剧 `looks`/`scenes`/`props`/`episodes`/`shots` 完整清单（不再止步于 20/40 条）；
   - `view="timeline"`：返回完整 `clips`、`audio_tracks`、`subtitles`（字幕按 `page`/`page_size` 分页）与预计总时长及异常片段告警。

### 2.2 统一全序拓扑、零转场修复与自动音轨契约（解决 C6、W6、W7、S2）

1. **前后端共用确定性全序拓扑排序（解决 W6）**：
   - 替换 `frontend/src/plugins/drama/canvas/model.ts::collectReadyVideoClips` 中不满足传递性的 `Math.abs(a.y - b.y) > 40` 比较器，并在 `backend/app/plugins/drama/services/canvas_timeline.py` 实现完全一致的纯函数排序键：
     `(topo_rank, math.floor(node.y / 80), node.x, node.y, node.id)`（前端对应 `Math.floor(node.y / 80)` + `a.x - b.x || a.y - b.y || a.id.localeCompare(b.id)`）。
   - 该排序键为严格字典序全序，100% 满足自反性、反对称性与传递性，输入节点列表任意排列结果恒定。
2. **零时长转场修复（解决 C6）**：
   - 修复 `backend/app/plugins/drama/services/canvas_export.py:223`：
     `transition_ms=int(raw["transition_ms"]) if raw.get("transition_ms") is not None else 400`（并同步将同函数 `trim_start_ms`/`offset_ms`/`fade_in_ms`/`fade_out_ms` 改为 `is not None` 判定）。
   - `canvas_timeline.compute_clip_time_ranges` 对齐 `subtitles.ts:39-82` 与 `ffmpeg.py:575-637`：当 `transition in ("fade", "dissolve") and transition_ms > 0` 时才触发 `use_xfade`；`transition_ms == 0` 视为无转场重叠（硬切）。文档与预览统一将纯函数结果称为「预计总时长」（实际成片时长以 FFmpeg 归一化探测结果为准）。
3. **宽松解析旧时间线（解决 W7）**：
   - 新增 `summarize_existing_timeline(raw_timeline, detail)`：用于 `_preview_set_timeline` 计算 `before` 状态；若旧时间线存在已删除/未就绪/无时长节点，不抛错，返回 `estimated_duration_ms=None`、`invalid_clip_count=k`、`invalid_audio_count=m`，并在预览 Diff 展示 `"未知（原时间线含 k 段失效片段）"` 及修复提示；而对**新时间线**执行严格校验（节点存在、类型匹配、就绪媒体与有效正时长）。
4. **自动音轨编排明确契约（解决 S2）**：
   - 当 `auto_collect_audios=True`（且未显式传 `audio_tracks`）时，仅筛选 `type == "audio" and ref_type is None` 且具备就绪音频对象的节点：
     - **直连配音/旁白轨**：若音频节点存在指向已入轨视频节点的入边（`role in ("audio", "default")`），对该音频连向的每个已入轨片段分别生成一条 `track_type="voiceover"`、`offset_ms=clip_range.start_ms`、`volume=1.0`、`fade_in_ms=0`、`fade_out_ms=0`、`loop=False`（按片段顺序与音频 `(y, x, id)` 稳定排序）；
     - **独立配乐轨**：未连向任何已入轨视频节点的就绪音频节点，按全序 `(topo_rank, floor(y/80), x, y, id)` 生成 `track_type="bgm"`、`offset_ms=0`、`volume=0.5`、`loop=False`；
     - **裁剪与原声混音提示**：总数截断至 `50` 条并在超限时加预览告警；默认保留视频原声（`clip.mute` 不被隐式篡改）；若自动挂载的配音所关联的视频片段设置了 `trim_start_ms > 0`，预览追加告警「音频轨不支持源音频裁剪，已裁剪视频的配音起点请按需人工微调」；若关联视频节点本身开启了 `generate_audio=True` 且未设 `mute=True`，预览追加告警「对应视频包含原生音轨，导出时将与外部音轨混音，如需替换原声请将视频片段静音」。

### 2.3 Tool 8：`drama_canvas_set_timeline`（`kind="small"`）

- **Schema（`CanvasSetTimelineArgs`，Gemini 兼容，避开保留 ID）**：
  - `canvas_id: int`（`gt=0`）
  - `auto_collect_videos: bool = False`、`default_transition: Literal["cut", "fade", "dissolve"] = "cut"`、`default_transition_ms: int = Field(default=400, ge=0, le=3000)`
  - `auto_collect_audios: bool = False`、`auto_collect_subtitles: bool = False`
  - `clips: list[AgentTimelineClipItem] | None = Field(default=None, max_length=200)`
  - `audio_tracks: list[AgentTimelineAudioItem] | None = Field(default=None, max_length=50)`
  - `subtitles: list[AgentTimelineSubtitleItem] | None = Field(default=None, max_length=500)`
  - `extra_id_keys = frozenset({"canvas_id", "node_id"})`。
- **预览与执行**：
  - 自动模式与显式模式分别按确定性算法生成无随机 ID 的 `CanvasTimelineIn`（`clip-{idx}-{nid[:8]}` / `aud-{idx}-{nid[:8]}` / `sub-{idx}-{clip_id[:40]}`）；
  - 预览在 SAVEPOINT 内验证 `OpSetTimeline`，输出新旧预计总时长与三轨明细 Diff；`guards` 含 `canvas.revision` 及自动收集涉及节点的 `current_result_id` 摘要。

### 2.4 Tool 9：`drama_canvas_export` 与分步依赖契约（解决 C4、W8）

- **Schema（`CanvasExportToolArgs`）**：
  - `canvas_id: int = Field(gt=0)`
  - `resolution: VideoResolution | None = None`、`aspect_ratio: VideoAspectRatio | None = None`
  - `clips / audio_tracks / subtitles`（均可选，省略时直接读取画布当前已保存 `canvas.timeline`）
  - `extra_id_keys = frozenset({"canvas_id", "node_id"})`。
- **提案依赖契约（解决 C4）**：
  - **不破坏预览比较，不绕过 `revision` 守卫**；
  - 在 `agent.system.system.j2` 与 `drama_canvas_export` 工具描述中强制约定：编排时间线与导出成片分两步提交（先调用 `drama_canvas_set_timeline` 暂停等待用户确认；确认后系统自动续跑 `maybe_resume`，智能体收到最新时间线结果后再调用 `drama_canvas_export`）。
  - 若模型仍在非空时间线上同批同时提交两项，`confirm-all` 逐项执行并在 `set_timeline` 递增 `revision` 后对 `export` 合法返回 `409 preview_changed` 刷新最新预览，用户二次确认最新预览即可完成导出。
- **预览（`_preview_export`，解决 W8 诚实表述）**：
  1. `_require_project_canvas` + `require_task_admission_open(ctx.db)`；
  2. 检查画布无活跃 `drama.canvas_export` 任务（`Task.resource_key == f"drama.canvas:{canvas.id}:export"` 且 `status in OPEN_TASK_STATUSES`），否则报 `409`；
  3. 在预览 SAVEPOINT 内调用真实 `CanvasExportHandler().validate_and_claim(...)`，校验 `content.edit`、FFmpeg 二进制可用性、每段视频/音频 `MediaObject` 数据库元数据（`ready`/未删/归属/类型）与 2GB 总量上限（SAVEPOINT 回滚零残留；物理存储读取与字节完整性在后台渲染 `_download_objects` 校验，失败写回任务错误并在时间线展示）；
  4. 预览返回值不含 `export_id` / `object_id`，`guards` 绑定 `canvas.revision` 及冻结的 `clips`/`audio_tracks` 媒体对象 ID 列表与字幕哈希。
- **执行与调度唤醒**：
  - `_op_export` 调用 `task_service.create_task(ctx.db, DeferredEngine(ctx.task_context), ctx.user_id, canvas_export.KIND, params)`；核验落库 `Task` 的 `project_id == ctx.project_id`、`user_id == ctx.user_id` 与 `task_grant_identity(row.input) == ctx.grant`（不符抛 `AgentAuthorizationChangedError`）；
  - `agent/service.py:971` 对 `tool.name in ("start_task", "drama_canvas_export")` 检查 `require_task_admission_open(db)`；
  - `agent/service.py:1541` 对 `confirm and change.status == "executed" and (change.tool_name == "start_task" or (change.kind == "task" and isinstance(change.result, dict) and isinstance(change.result.get("task_id"), int)))` 在 `coordinator.commit` 后立即调用 `engine.notify_queue_changed()`。

### 2.5 Tool 10：`drama_canvas_sync_assets` 两阶段无锁媒体暂存 + 整集替换生命周期（解决 C1、C2、C3）

#### A. 整集替换生命周期修复（解决 C3）
- 修改 `backend/app/plugins/drama/services/canvas_writeback.py::writeback_episode_shots`：
  - 在 `body.mode == "replace"` 且 `existing_shots` 非空时，先调用：
    ```python
    shot_ids = [s.id for s in existing_shots]
    await media_lifecycle.require_idle(db, series.project_id, episode_ids=[episode.id], shot_ids=shot_ids)
    await media_lifecycle.discard_shots(db, series.project_id, shot_ids)
    ```
    再执行 `delete(DramaShot)`（与 `services/shots.py:97-101` 完全一致：拦截活跃 `drama.video`/`drama.merge` 并标记旧分镜视频与海报为 `deleting`；且 `mark_deleted` 在同一事务中，SAVEPOINT 回滚不会误删旧媒体）。
- 批内冲突规则（`drama_canvas_sync_assets` 预览与执行共用）：
  - 同一批次对同一 `episode_id` 最多允许 1 条 `episode_shots` 项（禁止同批 `append`/`replace` 混用或重复替换同一集）；
  - 若批内存在 `episode_shots(dest_id=E, episode_mode="replace")`，禁止同批包含任何归属于第 `E` 集的 `dest_type="shot"` 视频存回项（直接报 `BadRequestError("同批次不能同时覆盖整集分镜并向该集旧分镜存回视频")`）。

#### B. 两阶段无锁媒体暂存协议（解决 C1 + C2）

1. **`backend/app/media/service.py` 扩展（最小无破坏）**：
   - `_publish(..., staged: bool = False)` 与 `copy(..., staged: bool = False)`：
     - `staged=False`（默认）：完全保持既有行为不变；
     - `staged=True`：Phase 1 短事务锁 `MediaStorageSettings` 校验配额、写入 `MediaObject(..., status="pending", source="copy")`（含原件与 `thumb` 派生变体）并 **`await db.commit()` 立即释放所有数据库锁**；Phase 2 无锁执行 `backend.put(...)` 物理传输；传输成功**直接返回 `rows[0]`（保持 `status="pending"`，不推进 `ready`）**；若任一原件或派生变体传输失败，`except BaseException` 在真实会话中将 `ids` 全部标为 `status="deleting", deleted_at=now` 并提交，交由 `cleanup.sweep` 回收物理文件！
   - 新增模块辅助函数：
     - `promote_staged(db: AsyncSession, root_ids: list[str], *, owner_id: int, project_id: int) -> None`：在业务事务内一次性条件 CAS：
       `UPDATE media_objects SET status='ready' WHERE (id IN root_ids OR parent_id IN root_ids) AND status='pending' AND deleted_at IS NULL AND owner_user_id=owner_id AND project_id=project_id`，断言 `rowcount == expected_row_count`（否则抛 `ConflictError("暂存媒体状态已变化，请重试")`）。
     - `discard_staged(sessionmaker, root_ids: list[str], *, owner_id: int, project_id: int) -> None`：在独立短事务会话中执行：
       `UPDATE media_objects SET status='deleting', deleted_at=now WHERE (id IN root_ids OR parent_id IN root_ids) AND status='pending' AND deleted_at IS NULL AND owner_user_id=owner_id AND project_id=project_id` 并提交！
       - **关键不变量**：`WHERE status='pending'` 确保：① 业务事务若因任意原因回滚（`preview_changed`、SAVEPOINT 回滚、外层快照异常、`40001`、根提交失败、取消），行仍为 `pending`，立刻被翻为 `deleting` 交由 `cleanup.sweep` 删除物理文件；② 若根提交实际在数据库端已成功但响应丢失（提交结果未知），行已变为 `ready`，`WHERE status='pending'` 命中 **0 行**，绝不误删已提交资产；③ 若连 `discard_staged` 也因进程硬崩溃（SIGKILL）未执行，`media/cleanup.py:46` 的 `status='pending' AND created_at < now - 24h` 兜底自动回收！

2. **确认服务 `agent/service.py::decide_change` 执行时序**：
   ```
   1. 锁外初检：change_key、_require_change_write、_require_change_action(require_visible_arguments=True) → await db.rollback()
   2. 获取 conversation_operations.hold（会话级跨提交串行，不持有全局授权门禁 / User / Project 锁！）
   3. 若 confirm=True 且 tool_name == "drama_canvas_sync_assets" 且 status == "proposed"：
      在独立短会话（engine.ctx.sessionmaker）调用 prepare_sync_assets_media(...)：
      - 只读校验插件启用、画布/节点/目标有效、配额容量与整集冲突；
      - 逐项调用 media.service.copy(media_db, ..., staged=True) 拷贝图片(+thumb) / 视频(+poster)；
      - 任一项拷贝失败：立即在 media_db 调 discard_staged 清理已暂存项后抛错（零锁占用、零孤儿）；
      - 成功产出 PreparedSyncAssetsMedia(change_key, project_id, owner_id, items_map, all_root_ids, expected_row_count)。
   4. try:
        进入 audit_scope + _decide_change（此时才取得全局授权门禁 + User/Project 业务根锁！）：
        - 重新校验权限、conversation_operations.guard、_require_change_action；
        - 重新运行 tool.preview（纯 DB，零 I/O）并严格比对 fresh == change.preview；
        - 进入 Tool.execute SAVEPOINT（纯 DB，零文件 I/O！）：
          · 校验 prepared_media.change_key == change.change_key，且每项当前源 media_object_id / poster_object_id 与暂存时完全一致；
          · 复验累计容量与整集替换生命周期；
          · 调用 media.service.promote_staged 将本批所有暂存 MediaObject 原子由 pending → ready；
          · 插入 DramaAssetImage / DramaShotVideo，执行 writeback_episode_shots（含 discard_shots）；
        - coordinator.commit(db, sessionmaker) 原子提交全部业务写入 + MediaObject ready + AgentChange executed！
      finally:
        if prepared_media is not None:
            # 无论成功、失败、preview_changed、40001、CancelledError 或提交结果未知：
            # 仅把仍为 status='pending' 的未提交行置为 deleting；已提交为 ready 的行完全不受影响！
            await drain(discard_staged(engine.ctx.sessionmaker, prepared_media.all_root_ids,
                                       owner_id=prepared_media.owner_id, project_id=prepared_media.project_id))
   ```
   - 若 `_op_sync_assets` 被绕过 `decide_change` 直接调用且批次包含媒体项而 `ctx.prepared_media is None`，立即失败关闭（`ConflictError`）。

### 2.6 前后端统一撤销契约（解决 C5）

- 前端 `frontend/src/api/agent.ts:22-24`：将 `snapshotAgentTurn` 的 `action === 'undo'` 过滤条件改为直接调用 `canUndoChange(change)`（与 `AgentTimeline.tsx:95` 单一数据源）。
- 后端 `backend/app/services/agent/service.py`：
  - `_undo_changes`：若 `any(row.tool_name.startswith("drama_canvas_") for row in rows)`，抛 `BadRequestError("短剧画布编排与资产存回操作暂不支持智能体一键撤销，请在画布使用 Ctrl+Z 或在短剧工作台手动调整")`；
  - `undo_turn`：查询待撤行增加 `~AgentChange.tool_name.startswith("drama_canvas_")`，并统计跳过的 `external` 数与 `drama_canvas_*` 数，组装清晰 `notice`（保持既有外部跳过文案兼容）。

---

## 3. 前端状态机与交互闭环设计（解决 W1–W4）

### 3.1 无头导出与事件协调控制器（`frontend/src/plugins/drama/canvas/exportController.ts`）

将导出生命周期从条件挂载的 `CanvasTimelineDock` 上提至 `CanvasPage` 级无头控制器（参考 `controller.ts` / `commentController.ts` 架构，支持 Node Vitest 直接以假时钟与乱序异步全覆盖单测）：

1. **状态与生命周期（解决 W1）**：
   - 状态包含：`activeTask: Task | null`、`exportsList: CanvasExportRecord[]`、`latestReadyExport: CanvasExportRecord | null`、`autoPlayExport: CanvasExportRecord | null`、`syncWarning: string | null`。
   - **页面加载 / 切画布恢复**：在 `taskState.ts` 新增 `isCurrentCanvasExportTask(task, seriesId, canvasId)`（`task.kind === 'drama.canvas_export' && scope?.series_id === seriesId && scope?.canvas_id === canvasId`）与 `canFollowCanvasExportTask(access)`（`access.canEdit`）；控制器挂载时调用 `taskApi.list(pid)` 自动恢复本画布活动导出任务（`queued | running`）并开始 1200ms 轮询，无需依赖 Dock 展开。
   - **收起/重开 Dock 无损**：关闭 `CanvasTimelineDock` 仅隐藏视图，控制器继续在 `CanvasPage` 轮询并在顶栏「时间线」按钮上展示导出中进度徽标；重开 Dock 立即显示实时进度条或已就绪条。
   - **切画布 / 失权 / 卸载清理**：递增 `scopeGeneration`，立即停止定时器、废弃在途请求并清空 `activeTask`、`latestReadyExport`、`autoPlayExport`。
   - **手动与智能体任务仲裁**：若已有活动导出任务（相同 `id:task_key`）则去重忽略；若收到更新的活动导出任务则切换追踪新任务；若注入的是已终态导出任务（`succeeded`/`failed`/`cancelled`），不启动轮询，直接走终态匹配逻辑。

2. **精确成片匹配与防错播（解决 W2）**：
   - `loadExports()` 返回 `Promise<CanvasExportRecord[] | null>` 并带 `exportsRequestGen` 乱序守卫（晚到旧响应丢弃）；
   - 当追踪的 `activeTask` 变为 `succeeded` 时：
     - 读取 `expectedExportId = typeof task.result?.export_id === 'number' ? task.result.export_id : null`；
     - 在当次 `loadExports()` 返回的新列表中严格匹配：`item.canvas_id === canvasId && item.status === 'ready' && Boolean(item.media_object_id) && (expectedExportId !== null ? item.id === expectedExportId : item.task_id === task.id)`；
     - 若首次未命中，延迟 800ms 重查一次（带代次校验）；仍未命中则提示「成片已生成，请在成片历史中查看」，**绝不回退到列表首条历史成片**；
     - 命中后：设置 `latestReadyExport = matched`（时间线顶部展示「成片就绪条」含「立即播放」「下载 MP4」「查看历史」）；检查 `autoPlayedKeysRef`（键 `${task.id}:${task.task_key}`），仅对该任务**首次**完成设置 `autoPlayExport = matched` 弹出 `MediaVideo` 播放弹窗（弹窗内附「下载 MP4」按钮）。

3. **画布智能体事件归并与刷新守卫（解决 W3）**：
   - `CanvasPage.tsx::refreshFromServerAsync()` 改为返回 `Promise<boolean>`（请求前捕获 `scopeGen`，仅在请求成功且 `scopeGen` 与 `(pid, cid)` 仍匹配时合并快照并返回 `true`；异常或过期返回 `false`）。
   - `DRAMA_CANVAS_AGENT_EVENT` 监听器：
     - 先归并同一事件批次内全部匹配当前 `cid` 且未 ACK 的已执行提案（`hasStructureEdit`、`hasTimelineEdit`、`exportChanges`、`syncChanges`、`runChanges`、`shouldFitView`）；
     - 仅在 `refreshFromServerAsync()` 返回 `true` 且 `(pid, cid, scopeGen)` 仍匹配后才登记 ACK、展开时间线、执行 `fitView` / `runNodesTopologically` 与提示成功；若刷新失败则提示「画布同步刷新失败，请点击刷新」且不误记 ACK（允许重试）；
     - 对 `exportChanges` 中已验签的 `Task`（后端已受理入队），无论画布结构刷新是否波动，只要 `(pid, cid, scopeGen)` 仍匹配，立即交由 `exportController.attachTask(task)` 开始追踪并展开时间线。

4. **卡片文案与快捷指令门控（解决 W4）**：
   - `AgentChangeCard.tsx` 对 `drama_canvas_export` 已执行且有可验证身份时统一显示中性准确文案：「已受理画布成片导出任务（#ID），可在对应画布底部时间线或任务列表查看进度与成片」（不臆断当前页是否已挂载 Dock）；
   - `AgentConversationView.tsx` 快捷指令（空白会话按钮组 + 进行中会话紧凑「导演快捷指令」下拉菜单）全部严格处于 `{!historySealed && writable && (...)}` 内，只读/封存会话绝不展示。
