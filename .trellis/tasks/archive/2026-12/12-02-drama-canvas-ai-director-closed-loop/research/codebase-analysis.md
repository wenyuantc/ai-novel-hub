# 代码库现状与跨层约束调研（TODOS #38）

## 1. 现有短剧画布智能体工具（M6）

- 位置：`backend/app/plugins/drama/agent_tools.py`、`backend/app/plugins/drama/manifest.py`（通过 `PluginManifest.agent_tools` 注入）。
- 已有 7 个工具：
  - 只读：`drama_canvas_list`、`drama_canvas_get`
  - 写/运行：`drama_canvas_build_graph`（`small`）、`drama_canvas_update_nodes`（`small`）、`drama_canvas_apply_workflow`（`small`）、`drama_canvas_delete_elements`（`delete`）、`drama_canvas_run_nodes`（`task`）
- 权限与安全基线：
  - 插件停用时 `list_tools_for_db` / `get_tool_for_db` 彻底隐藏所有插件工具，且 `agent/context.py:663` 跳过 `drama_*` 页面上下文。
  - `backend/app/services/agent/runner.py:485`：`if change.tool_name.startswith("drama_canvas_"): return False`，天然阻止所有 `drama_canvas_*` 工具在 `auto_execute=True` 下静默执行。
  - `backend/app/services/agent/tools/references.py:36-70` 维护核心 `_MODELS`（含保留名 `target_id` -> `Character`、`parent_id` -> `Organization`、`type_id` -> `RelationshipType` 等）；插件工具的 `*_id` / `*_ids` 字段必须避开这些核心保留名，并显式列入 `Tool.extra_id_keys` 由工具自行核验项目与同剧归属。
  - 所有工具 schema 必须通过 Gemini SDK 校验（`test_drama_agent_tool_schemas_accepted_by_gemini_sdk`：禁止无 properties 的空 object、整数 Literal 等）。
  - 便签节点（`type="note"`）严格禁止进入 AI 上下文与运行（`agent_tools.py:309-310`、`925`、`931`）。
- 现有 `drama_canvas_get`（`agent_tools.py:288-339`）缺口：
  - 节点未暴露 `duration_ms`、视频/音频就绪媒体时长及 `script` 拆镜数量/概要；
  - `available_sources` 仅返回 `looks`、`scenes`、`props`、`episodes`（上限 20 条），未返回 `shots`（视频回写分镜需要 `shot_id`）；
  - 仅返回 `timeline_clip_count`，未返回当前 `timeline` 轨道概要（clips / audio_tracks / subtitles）。

## 2. 时间线编排与字幕契约（M5 + #35）

- 数据契约：`backend/app/plugins/drama/canvas_schemas.py:573-649`
  - `CanvasTimelineIn`: `clips`（≤200）、`audio_tracks`（≤50）、`subtitles`（≤500）
  - 批量写入通过 `canvas_svc.apply_ops` 的 `OpSetTimeline(op="set_timeline", timeline=CanvasTimelineIn)`，校验 `revision` 并递增 `canvas.revision`。
  - 注意：`apply_ops` 中的 `OpSetTimeline` 目前仅做 Pydantic schema 校验，未校验 `clips[].node_id` / `audio_tracks[].node_id` 是否属于本画布且为就绪视频/音频节点；而导出 `canvas_export.snapshot` 会严格校验这些节点存在、类型正确、有 `ready` 媒体对象且属于本作品。因此 `drama_canvas_set_timeline` 应在预览与执行阶段即校验节点归属与就绪状态，避免写入无效时间线。
- 拓扑收集与时长/字幕计算参考实现（前端）：
  - `frontend/src/plugins/drama/canvas/model.ts:1290-1340`：`collectReadyVideoClips` 按画布 DAG 拓扑层级 `(rank, y>40, x, id)` 收集就绪视频节点。
  - `frontend/src/plugins/drama/canvas/subtitles.ts:39-248`：`computeClipTimeRanges` 按裁剪与 `xfade` 转场重叠计算每段起止时间与总时长（与 `ffmpeg.render_timeline` 一致）；`generateSubtitlesFromUpstream` 按上游 `audio` 台词优先、其次 `script` 拆镜 `dialogue` 生成不重叠字幕。

## 3. 成片导出任务与受控受理边界（CRITICAL）

- 处理器：`backend/app/plugins/drama/canvas_export_handler.py`
  - `CanvasExportHandler` 声明：`kinds = ("drama.canvas_export",)`、`execution_identity_aware = True`、`collaboration_execution_ready = True`、`non_ai_admission = True`、`atomic_finalization = True`（无 `admission_preflight_aware`）。
  - `resource_key = f"drama.canvas:{canvas.id}:export"`，`serial_key = "drama.canvas_export"`。
  - `validate_and_claim` 内部调用：`project_access.require_project(..., "content.edit", for_update=True, visibility_write=True)`、`resolve_access` 绑定协作 `grant`、`ffmpeg.require_available`、`canvas_export.snapshot` 插入 `pending` 状态 `DramaCanvasExport` 行。
  - `bind_queued` 将 `row.task_id = task.id` 同事务绑定。
- 核心 Agent 确认与任务调度联动的关键发现：
  1. `backend/app/services/agent/service.py:971`：目前仅对 `tool.name == "start_task"` 执行 `await require_task_admission_open(db)`；`drama_canvas_export` 也需校验任务受理开启态（`create_task` 内本身也会校验 `require_task_admission_open` 与 `require_kind_enabled`）。
  2. `backend/app/services/agent/service.py:1541-1546`：
     ```python
     admitted = confirm and change.tool_name == "start_task" and change.status == "executed"
     await coordinator.commit(db, engine.ctx.sessionmaker)
     if admitted:
         engine.notify_queue_changed()
     else:
         engine.notify()
     ```
     **关键点**：如果 `drama_canvas_export` 通过 `DeferredEngine` 在确认事务内创建 `drama.canvas_export` 任务，提交后必须触发 `engine.notify_queue_changed()`（使本机与多实例对端都能立即领取新排队任务），不能只走 `start_task` 硬编码判断！
  3. `backend/app/services/task_service.py:536-722`：`create_task` 在 `TransactionSession`（`commit` 降级为 `flush`）与 `DeferredEngine` 下运行：
     - `authz.actor_snapshot(db, user_id)` 核验当前已认证 actor；
     - `authz.require_authenticated(db, actor, write=True)` 核验用户写屏障；
     - `non_ai_admission=True` 分支按 `handler` 写回的 `GRANT_KEY` 再次校验 `content.edit` 与协作授权轮次（且我们应在工具执行中额外核验 `task_grant_identity(row.input) == ctx.grant` 与 `row.project_id == ctx.project_id`）；
     - 预览阶段（`_preview_export`）不能留存 `DramaCanvasExport` 或 `Task` 行：可在预览 SAVEPOINT 内调用真实 `CanvasExportHandler.validate_and_claim`（外层 `Tool.preview` 自动回滚 SAVEPOINT），从而真实校验 FFmpeg 可用性、素材对象完整性、2GB 上限与活跃导出互斥！
     - 注意 `validate_and_claim` 中 `canvas_export.snapshot` 会生成新 `DramaCanvasExport.id`，而预览返回值不得包含自增 ID，以保证两次预览完全相等（防止确认时误报 `preview_changed`）。
  4. `task_service.py:712` 的 `refresh_same_task` 与 `task_out`：需确认其在 `TransactionSession`（SAVEPOINT 内未根提交）中能正常读取并投影 `task_key`（`statistics_key`）返回给前端用于轮询！

## 4. 资产与分镜批量存回的事务与媒体拷贝边界（CRITICAL）

- 现有服务：
  - `backend/app/plugins/drama/services/canvas_writeback.py`：`writeback_asset`（`look|scene|prop`）、`writeback_shot`（`shot`）、`writeback_episode_shots`（`script` -> `episode_id`，支持 `append`/`replace`）。
  - `backend/app/plugins/drama/services/canvas_media.py:352-516`：`promote_result` 调用 `media.service.copy` 拷贝独立媒体对象（及缩略图/视频海报），再写入 `DramaAssetImage` 或 `DramaShotVideo`。
- **关键事务风险**：
  - `media/service.py::_publish`（lines 170-238）在写入 `MediaObject(status="pending")` 后会执行 `backend.put(...)` 写真实物理存储（本地磁盘/S3），再将行更新为 `status="ready"`。
  - 在 `Tool.preview` 中**绝不能**调用 `promote_result` / `media.service.copy`，必须使用纯数据库只读校验（节点类型与就绪态、媒体对象存在且有效、同剧目标存在、容量配额上限、分镜替换模式下无活跃视频生成任务等）。
  - 在 `Tool.execute` 中（外层位于 SAVEPOINT + `TransactionSession`）：
    - 应先对本批次全部条目完成前置校验（含同目标批量累加后的容量上限检查，例如同一造型一次存回多张图不能超 `max_images_per_asset`）；
    - 若某项物理拷贝或后续写入失败触发 SAVEPOINT 回滚，物理存储上已写入的未关联对象必须被安全清理（或记录新写入的 `storage_key` 在异常路径删物理文件 / 避免孤儿文件），保证零残留。
- 撤销契约：`frontend/src/utils/agent.ts:28` 已将 `drama_canvas_*` 排除在核心撤销按钮之外；且后端 `effects.EFFECT_TABLES` 不包含 `drama_*` 表（故 `drama_canvas_set_timeline`、`drama_canvas_sync_assets` 均不走核心 `effects.undo`，需确认后端 `undo_change` 对 `drama_canvas_*` 是否也有防误撤保护或已有处理）。

## 5. 前端画布与智能体交互现状

- `frontend/src/utils/agent.ts`：
  - `toolLabel` 需新增 3 个工具中文名；
  - `emitDramaCanvasAgentChanges` 已自动转发所有 `tool_name.startsWith('drama_canvas_')` 的 `executed` 提案到 `window` 事件 `DRAMA_CANVAS_AGENT_EVENT`。
- `frontend/src/components/agent/AgentChangeCard.tsx`：
  - 第 35 行对所有 `kind === 'task'` 写死了「启动后会消耗 AI 调用，可在任务列表查看进度或取消。」——对 `drama_canvas_export`（本地 FFmpeg 渲染，不消耗 AI）需显示准确说明；
  - 第 71-79 行对 `kind === 'task' && status === 'executed'` 目前仅特判 `drama_canvas_run_nodes`，需适配 `drama_canvas_export`（展示已受理导出任务编号/状态与可追踪身份提示，不再误显「此记录未保存可验证的子任务身份」），以及为 `drama_canvas_set_timeline` / `drama_canvas_sync_assets` 提供清晰执行反馈。
- `frontend/src/components/agent/AgentConversationView.tsx`：
  - 第 77-84 行与第 127-135 行：`dramaQuickPrompts` 目前仅在 `detail.messages.length === 0` 时展示 3–4 条快捷指令，尚未包含「一句话全流程分阶段导演模式」及时间线/导出/存回引导。
- `frontend/src/plugins/drama/canvas/CanvasPage.tsx`（第 1312-1368 行）与 `CanvasTimelineDock.tsx`：
  - `CanvasPage` 的 `timelineOpen` 默认 `false`；`CanvasTimelineDock` 内部独立维护 `activeTask`（轮询 `taskApi.get(activeTask)`）、`exportsList`、`historyOpen` 与 `previewVideoModal`。
  - 确认 `drama_canvas_set_timeline` 后，`CanvasPage` 需刷新画布并自动 `setTimelineOpen(true)`；
  - 确认 `drama_canvas_export` 后，`CanvasPage` 需自动展开时间线并将后端返回的可追踪导出任务（`task` / `task_id` + `task_key`）传入 `CanvasTimelineDock` 关联进度条轮询，并在导出完成时自动刷新成片列表、弹出成片播放入口！
  - 确认 `drama_canvas_sync_assets` 后，`CanvasPage` 需刷新画布侧栏剧内素材源（`sources`）并提示成功数量，使左侧资产库立即可见新入库图片/分镜。
- `backend/app/ai/prompts/templates/agent.system.system.j2`：
  - 第 2 行描述了 `drama_canvas_*` 能力，需同步扩充为覆盖 10 个工具与「一句话全流程分阶段导演模式」四阶段推进约定。
- `frontend/src/components/developerDocs/pluginContent.ts` & `.trellis/spec/backend/drama.md` & `README.md`：
  - 交付时需同步更新工具数量（7 -> 10）与契约文档。

## 6. Codex 对抗式审核复核记录（2026-12-02，`session_id: 01a23722-52e0-7850-a29d-2f32501555c9`）

经逐条对照真实源码独立核实，Codex 提出的 6 项 CRITICAL、9 项 WARNING、2 项 SUGGESTION 全部成立并已纳入终版规划修订：

- **C1 & C2（媒体发布事务与锁占用）**：核实 `TransactionSession.commit()` 降级 `flush()`、`authorization_service.gate` 持锁至根事务结束、`media/cleanup.py` 仅扫数据库记录。**已修正**：改为两阶段无锁暂存（`media.service.copy(..., staged=True)` 在 `conversation_operations.hold` 内、业务根锁外短事务建 `pending` 并无锁传输；业务根锁内 CAS `pending -> ready` 原子关联；`finally` 经 `drain(discard_staged)` 仅回收仍为 `pending` 的未提交行，兼顾崩溃 24h 自动回收与未知提交结果不误删）。
- **C3（整集 `replace` 生命周期遗漏）**：核实 `canvas_writeback.py:75` 跳过 `media_lifecycle.discard_shots`。**已修正**：将 `canvas_writeback.py` 纳入修改范围，复用 `require_idle` + `discard_shots`，并在批内预检禁止同集替换与写入该集旧分镜并存。
- **C4（同轮 `set_timeline + export` 依赖冲突）**：核实预览 SAVEPOINT 回滚与 `revision` 递增会导致同批确认失败或中断。**已修正**：明确两步顺序提案契约（先确认 `set_timeline` → 续跑后再提议并确认 `export`），保留严格 `preview_changed` 守卫并补足三类场景测试。
- **C5（混合轮次撤销 409）**：核实 `frontend/src/api/agent.ts:20-24` 未排除 `drama_canvas_*` 而后端与按钮排除。**已修正**：`snapshotAgentTurn` 统一复用 `canUndoChange`。
- **C6（零转场被改 400ms）**：核实 `canvas_export.py:223` 的 `or 400` 缺陷。**已修正**：改为显式 `is not None` 判定并统一预计时长表述。
- **W1–W9 & S1–S2**：均已逐条核实并同步落地到 `prd.md` / `design.md` / `implement.md`（含无头 `exportController.ts` 上提导出状态与任务恢复、`loadExports` 精确匹配防错播、`refreshFromServerAsync` 返回布尔与代次守卫、`AgentChangeCard` 中性历史文案、`drama_canvas_get` 动态预算与分视图分页、前后端共用严格全序拓扑排序、宽松解析损坏旧时间线、明确导出预览元数据校验边界、PG 专项与假时钟控制器测试、校准 head `0093`/备份 v24 及自动音轨契约）。
