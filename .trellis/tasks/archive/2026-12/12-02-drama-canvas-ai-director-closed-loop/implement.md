# 实施计划：AI 导演全链路闭环升级（TODOS #38）

## 1. 分步实施清单（有序）

### Step 1：底层基础修复与媒体暂存原语
- [ ] `backend/app/media/service.py`：
  - 为 `_publish` 与 `copy` 新增 `staged: bool = False`（默认行为零变化）：`staged=True` 仅在短事务写入 `pending` 后释放锁执行物理传输并保留 `status="pending"`，失败即时翻为 `deleting`；
  - 新增 `promote_staged`（业务事务内条件 CAS `pending -> ready`）与 `discard_staged`（独立短会话仅对仍为 `pending` 的本批行置 `deleting`，绝不误删已提交 `ready` 行）。
- [ ] `backend/app/plugins/drama/services/canvas_export.py`：
  - 修复第 223 行 `transition_ms=0` 被 `or 400` 篡改为 `400` 的缺陷（改为显式 `is not None` 判断，同步规范 `trim_start_ms`/`offset_ms`/`fade_in_ms`/`fade_out_ms`）。
- [ ] `backend/app/plugins/drama/services/canvas_writeback.py`：
  - 修复 `writeback_episode_shots` 在 `mode="replace"` 下删除分镜前调用 `media_lifecycle.require_idle(..., episode_ids=[episode.id], shot_ids=shot_ids)` 与 `media_lifecycle.discard_shots(db, series.project_id, shot_ids)`。
- [ ] `backend/app/plugins/drama/services/canvas_timeline.py`（新增）+ `frontend/src/plugins/drama/canvas/model.ts`：
  - 实现前后端共用严格全序拓扑排序 `(topo_rank, floor(y/80), x, y, id)`；
  - 实现服务端 `collect_ready_video_clips`、`compute_clip_time_ranges`（支持零转场与裁剪）、`summarize_existing_timeline`（宽松容忍旧时间线失效片段）、`collect_connected_audio_tracks`（直连 `voiceover` + 独立 `bgm` 明确契约及告警）、`generate_subtitles_from_upstream`。

### Step 2：短剧智能体工具与核心确认/撤销衔接
- [ ] `backend/app/plugins/drama/services/canvas_media.py`：
  - 抽取无 I/O 挂载辅助函数（在已验证并由 `promote_staged` 转为 `ready` 的 `MediaObject` 上创建 `DramaAssetImage`/`DramaShotVideo`），供两阶段资产同步复用，同时保持既有 HTTP `promote_result` 行为不变。
- [ ] `backend/app/plugins/drama/agent_tools.py`：
  - 扩展 `drama_canvas_get`（`view="summary"|"nodes"|"sources"|"timeline"` + 分页 + 动态字符预算控制 + `shots`/`duration_ms`/`script_shot_count`/`timeline`，严守便签字段白名单）；
  - 新增 `drama_canvas_set_timeline`（自动/显式模式、宽松旧时间线 Diff、严格新时间线校验、确定性预览与 `revision` 守卫）；
  - 新增 `drama_canvas_export`（SAVEPOINT 内调用真实 `CanvasExportHandler.validate_and_claim` 校验元数据/FFmpeg/2GB/活跃冲突且零残留；执行走 `task_service.create_task` + `DeferredEngine`、`non_ai_admission` 与 `grant` 核验，返回可追踪身份）；
  - 新增 `drama_canvas_sync_assets`（仅同剧已有 `look|scene|prop|shot|episode_shots`，避开核心保留名，批内防同集替换与旧分镜写入冲突、累计配额校验，执行端强制消费 `ctx.prepared_media` 完成原子 CAS 关联）；
  - 提供 `prepare_sync_assets_media` 供确认服务在业务根锁外执行无锁媒体暂存；注册 10 个工具到 `DRAMA_AGENT_TOOLS`。
- [ ] `backend/app/services/agent/tools/base.py` & `backend/app/services/agent/service.py`：
  - `ToolCtx` 增加可选 `prepared_media`；
  - `decide_change` 在 `conversation_operations.hold` 内、业务根锁外对 `drama_canvas_sync_assets` 执行 `prepare_sync_assets_media`，在 `finally` 经 `drain(discard_staged(...))` 安全回收任何未提交 `pending` 暂存媒体；
  - `execute_change` 对 `drama_canvas_export` 检查 `require_task_admission_open`；`_decide_change` 在已确认 `kind="task"` 且返回 `task_id` 的提案提交后调用 `engine.notify_queue_changed()`；
  - `_undo_changes` 拒绝直接撤销 `drama_canvas_*`，`undo_turn` 排除并统计跳过的 `drama_canvas_*` 项。

### Step 3：系统提示词与分阶段导演模式
- [ ] `backend/app/ai/prompts/templates/agent.system.system.j2`：
  - 覆盖 10 个短剧画布工具说明、四阶段导演模式（每步明确节点变化与预计模型调用次数）及「先确认 `set_timeline`、再提议并确认 `export`」两步约定。

### Step 4：前端智能体、撤销一致与画布闭环联动
- [ ] `frontend/src/utils/agent.ts` & `frontend/src/api/agent.ts`：
  - `toolLabel` 新增 3 个工具中文名，新增 `extractCanvasExportTask`；
  - `snapshotAgentTurn` 改为复用 `canUndoChange(change)`，与 `AgentTimeline.tsx` 和后端 `undo_turn` 保持完全一致。
- [ ] `frontend/src/components/agent/AgentChangeCard.tsx` & `AgentConversationView.tsx`：
  - `AgentChangeCard` 区分本地 FFmpeg 导出非 AI 说明、采用中性准确的可追踪导出回执文案，并补齐 `set_timeline`/`sync_assets` 已执行摘要；
  - `AgentConversationView` 在 `!historySealed && writable` 门控内提供空白会话快捷指令与进行中会话紧凑「导演快捷指令」下拉菜单。
- [ ] `frontend/src/plugins/drama/canvas/taskState.ts` & `exportController.ts`（新增）& `CanvasPage.tsx` & `CanvasTimelineDock.tsx`（及 `canvas.css`）：
  - `taskState.ts` 新增 `isCurrentCanvasExportTask` / `canFollowCanvasExportTask`；
  - 实现 `CanvasExportController`（挂载于 `CanvasPage`，管理初始任务恢复、1200ms 轮询、手动/智能体仲裁、`loadExports` 返回值与乱序守卫、按 `canvas_id/export_id/task_id` 精确匹配防错播、`latestReadyExport` 就绪条与每任务仅自动弹窗一次的 `MediaVideo` 播放器状态、切画布/失权/卸载清理）；
  - `CanvasPage` 将 `refreshFromServerAsync` 改为返回 `Promise<boolean>` 并带代次守卫，归并 `DRAMA_CANVAS_AGENT_EVENT` 同批动作，失败告警不误记 ACK；顶栏时间线按钮在 Dock 收起时显示导出进行中徽标；
  - `CanvasTimelineDock` 渲染外部传入的导出进度条、成片就绪条（播放/下载/历史）及含下载按钮的 `MediaVideo` 播放弹窗（零硬编码色）。

### Step 5：自动化测试（SQLite + 隔离 PostgreSQL + 前端无头生命周期测试）
- [ ] 后端 SQLite 测试：
  - 更新 `backend/tests/test_drama_canvas_m6_agent.py`（10 工具清单、停用隐藏、Gemini SDK schema 校验）；
  - 新增 `backend/tests/test_drama_canvas_ai_director.py` 覆盖：
    1. `drama_canvas_get` 30 节点大画布 8000 字不截断、分视图分页、`shots`/时长/时间线与便签脱敏；
    2. `drama_canvas_set_timeline` 全序排列不变性（3 节点 6 排列）、零转场 `transition_ms=0` 与导出一致、自动音轨（直连 voiceover + 独立 bgm + 原声/裁剪告警）、自动字幕、损坏旧时间线修复、`preview_changed` 并发；
    3. `drama_canvas_export` 预览零残留、活跃冲突 409、空时间线拒绝、两步顺序确认（`set_timeline` → 自动续跑 → `export`）及同批非空时间线 `preview_changed` 刷新重确认、真实 FFmpeg 产出 MP4（含零转场验证）、物理缺失文件渲染失败反馈、协作者 `grant` 继承与撤权拒绝、系统 drain 拒绝；
    4. `drama_canvas_sync_assets` 混合批量存回已有 `look|scene|prop|shot|episode_shots`、预览零物理拷贝、累计配额拦截、整集 `replace` 生命周期（清理旧视频/海报、`drama.merge`/视频生成中 409、回滚不误删旧媒体、同批替换+旧分镜写视频拒绝）、派生缩略图失败/外层回滚/根提交失败/取消/提交结果未知均零物理孤儿且不误删已提交资产、跨用户/跨项目慢存储不阻塞全局锁验证；
    5. `auto_execute=True` 3 工具全部强制确认；直接撤销 `drama_canvas_*` 被拒；混合轮次（2 核心修改 + 1 画布修改）整轮撤销成功；
    6. 四阶段端到端闭环（FakeLLM：建图 → 产图/视频 → 排时间线 → 导出 MP4 → 资产入库）。
- [ ] 后端隔离 PostgreSQL 专项测试（`backend/tests/test_drama_canvas_ai_director_postgresql.py`）：
  - 在隔离 PG 测试库（`pytest -n 0`）验证真实 `REPEATABLE READ` 下的预览 SAVEPOINT 回滚、唯一活跃导出冲突恢复、`40001` 序列化冲突与暂存媒体回收、根提交失败/未知结果处理、无锁暂存并发不阻塞跨项目写操作与 `personal_projection` 身份校验。
- [ ] 前端测试：
  - 更新 `frontend/src/components/agent/agentUI.test.ts`（新工具 `toolLabel`、`canUndoChange`、混合轮次 `snapshotAgentTurn`、`extractCanvasExportTask`、`AgentChangeCard` 中性回执与非 AI 说明、`AgentConversationView` 只读/封存门控与导演快捷指令）；
  - 更新 `frontend/src/plugins/drama/canvas/model.test.ts`（3 节点跨行边界全排列不变性）；
  - 更新 `frontend/src/plugins/drama/canvas/taskState.test.ts` 与新增 `exportController.test.ts`（使用 `vi.useFakeTimers()` 真实驱动：收起重开保持轮询、刷新自动恢复、终态任务注入、乱序 `listExports` 丢弃、精确匹配防错播与滞后重试、每任务仅自动弹窗一次、切画布与撤权清理、事件批次归并与刷新失败不误记 ACK）；
  - 验证 `frontend/src/theme/noHardcodedColors.test.ts` 全绿。

### Step 6：文档、规范与交付核查
- [ ] 同步更新 `.trellis/spec/backend/drama.md`、`README.md`、`frontend/src/components/developerDocs/pluginContent.ts` 与 `TODOS.md`。

---

## 2. 验证命令清单

### 后端（SQLite）
```bash
cd backend && uv run ruff check .
cd backend && uv run pytest tests/test_drama_canvas_m6_agent.py tests/test_drama_canvas_ai_director.py tests/test_drama_canvas_m5.py tests/test_drama_canvas_subtitles_and_erase.py tests/test_drama_canvas_notes_and_comments.py tests/test_drama_canvas_media.py tests/test_agent_tools.py tests/test_agent_runtime.py tests/test_agent_api.py tests/test_agent_effects.py tests/test_agent_providers.py tests/test_agent_context.py
# 终验全量 SQLite 门禁
cd backend && uv run ruff check . && uv run pytest -n 4 --dist loadfile --durations=20
```

### 后端（隔离 PostgreSQL，串行 `-n 0`）
```bash
# 需配置隔离 PG 测试连接串（详见 .trellis/spec/backend/quality-guidelines.md）
cd backend && uv run pytest -n 0 tests/test_drama_canvas_ai_director_postgresql.py
```

### 前端与分包核查
```bash
cd frontend && npm run lint
cd frontend && npm run build
cd frontend && npx vitest run src/components/agent/ src/theme/noHardcodedColors.test.ts src/plugins/drama/
cd frontend && npm test
grep -rn "react-flow__" frontend/dist/assets/
```

---

## 3. 高风险文件与回滚点

1. `backend/app/media/service.py`：`staged=True` 必须严格默认 `False` 且仅新增两个纯辅助函数，不改变任何现有媒体上传/复制/清理行为。
2. `backend/app/services/agent/service.py`：两阶段暂存与 `finally` `drain(discard_staged)`、导出任务队列唤醒与 `drama_canvas_*` 撤销跳过，严守不改动既有协作锁序、外部 MCP 屏障与 `view_version` 契约。
3. `backend/app/plugins/drama/services/canvas_writeback.py` 与 `canvas_export.py`：两处既有缺陷修复均具备明确单元测试覆盖并保持原接口契约兼容。
4. `frontend/src/plugins/drama/canvas/exportController.ts` / `CanvasPage.tsx` / `CanvasTimelineDock.tsx`：严格保持 `@xyflow/react` 懒加载分包与零硬编码色。

---

## 4. `task.py start` 前置检查

- [x] 已完成 Codex 独立交叉审核，并逐条对照真实源码核实修正全部 6 项 CRITICAL、9 项 WARNING 与 2 项 SUGGESTION。
- [x] `prd.md` 已完成无损收敛（无未决阻塞项、无重复事实、验收标准可观测可测）。
- [x] `design.md` 与 `implement.md` 已闭合两阶段无锁媒体暂存、整集替换生命周期、分步提案依赖、前后端统一撤销、零转场修复与前端状态恢复契约。
- [x] `implement.jsonl` / `check.jsonl` 已通过 `task.py validate`。
- [ ] 待用户审阅并明确批准最新规划摘要后，再执行 `task.py start` 进入实施。
