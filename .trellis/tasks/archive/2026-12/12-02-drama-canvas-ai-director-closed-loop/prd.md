# AI 导演全链路闭环升级（时间线编排、导出成片与资产自动入库）

## Goal

补齐短剧无限创作画布项目智能体的后半程闭环能力（`TODOS.md` 第 38 项），让创作者能够在画布内通过项目智能体以提案确认方式完成「分镜/生图/视频生成 → 时间线多轨编排 → 成片 MP4 导出 → 满意资产批量存回剧集与素材库」的完整制作链路，并提供「一句话全流程分阶段导演模式」降低长流程操作成本。

## Confirmed Facts

- 短剧插件通过 `backend/app/plugins/drama/manifest.py:55` 注入 `DRAMA_AGENT_TOOLS`（当前 7 个工具，位于 `backend/app/plugins/drama/agent_tools.py:992-1057`）；插件停用时由 `list_tools_for_db` / `get_tool_for_db` 隐藏并拦截确认执行，`backend/app/services/agent/context.py:663` 同步剥离 `drama_*` 页面上下文。
- `backend/app/services/agent/runner.py:485` 已强制所有 `drama_canvas_*` 工具跳过自动执行（即使 `auto_execute=True` 仍走提案确认卡）；`frontend/src/utils/agent.ts:28` 将 `drama_canvas_*` 排除在核心撤销按钮之外，但 `frontend/src/api/agent.ts:20-24` 的 `snapshotAgentTurn` 当前仅排除 `task/external`，必须统一口径避免混合轮次整轮撤销 409。
- `backend/app/services/agent/tools/references.py:36-70` 对核心保留 ID 字段名（含 `target_id`、`parent_id`、`type_id`）执行小说表归属校验；插件工具的非核心 `*_id` / `*_ids` 字段必须避开保留名并在 `Tool.extra_id_keys` 显式放行，由工具内部自检同项目与同剧归属。
- `CanvasExportHandler`（`backend/app/plugins/drama/canvas_export_handler.py:63-105`）声明 `non_ai_admission=True`、`collaboration_execution_ready=True`、`execution_identity_aware=True`、`atomic_finalization=True`，仅需 `content.edit` 权限且不消耗 AI 额度；其 `snapshot` 校验媒体元数据与 2GB 总量，实际文件可读性与字节完整性在后台 `_download_objects` 校验；`canvas_export.py:223` 当前存在 `transition_ms=0` 被 `or 400` 覆写为 `400` 的既有缺陷。
- `backend/app/services/agent/service.py:1541-1546` 当前仅在 `change.tool_name == "start_task"` 时于提交后调用 `engine.notify_queue_changed()`；`authorization_service.py:72,105` 的授权门禁行锁与 lease 持续至根事务结束，`media/service.py:188-238` 的 `_publish` 依赖短事务预留释放锁后再传输文件，且 `media/cleanup.py:46-47` 仅清理数据库中的 `deleting` 或超时 `pending` 行。
- `backend/app/plugins/drama/services/canvas_writeback.py:75-90` 在整集 `replace` 时绕过了 `media_lifecycle.discard_shots`（漏掉旧分镜视频/海报清理与 `drama.merge` 活动任务保护）。
- `frontend/src/plugins/drama/canvas/CanvasPage.tsx:296,1314-1368,2538` 当前条件挂载 `CanvasTimelineDock`，`refreshFromServerAsync` 吞掉异常，且 `taskState.ts:44` 未纳入 `drama.canvas_export` 恢复；`model.ts:1327` 的 `|Δy|>40` 比较不满足传递性。

## Requirements

### R1. 只读上下文增强与预算控制（`drama_canvas_get`）

- 保持既有顶层键兼容，并为 `drama_canvas_get` 增加 `view: "summary" | "nodes" | "sources" | "timeline"`（默认 `"summary"`）与分页参数（`page`、`page_size`），确保任意规模画布/剧集都能在核心 8000 字 `RESULT_LIMIT` 内返回完整结构化 JSON，不发生 `timeline` 或 `available_sources` 被静默截断：
  - 节点条目补充 `duration_ms`（就绪视频/音频/分镜引用时长）与 `script_shot_count`（就绪脚本节点的结构化分镜数）；便签节点继续仅返回 `text=""` 与 `settings={"color": ...}`（字段白名单）；
  - `available_sources` 补充同剧 `shots` 列表摘要（`id`、`episode_id`、`episode_number`、`position`、`title`），且全部来源分类均附带总数与分页续查提示；
  - 返回当前 `timeline` 轨道摘要（`clip_count`、`audio_track_count`、`subtitle_count`、片段/音轨摘要与字幕计数/预览），保留既有 `timeline_clip_count`；
  - `summary` 模式下按节点数动态控制文本摘要长度并给出 `nodes_truncated` / `total_nodes` 及 `view="nodes"|"sources"|"timeline"` 续查指引。

### R2. 新增 3 个强制提案确认的插件白名单工具

延续全站安全契约：插件停用不可见且拒绝确认；所有写/运行/导出工具在 `auto_execute=True` 下也强制走提案确认卡；严格校验 `ctx.project_id`、同剧归属及操作权限（作者或原轮次具备 `ai.use` 的 accepted editor，查看者与非成员拒绝）；全部工具 Schema 必须通过 Gemini SDK 校验，参数名避开 `references._MODELS` 保留名。

- **R2.1 `drama_canvas_set_timeline`（`kind="small"`）**：
  - 支持自动编排与显式编排（可组合）：
    - **自动视频收集**（`auto_collect_videos=True`）：采用前后端共用的**确定性严格全序**拓扑排序收集就绪视频节点（修复 `model.ts` 非传递性 `|Δy|>40` 比较），确定性生成 `clip.id`，支持 `default_transition` 与 `default_transition_ms`（正确支持 `0`）；
    - **自动音轨收集**（`auto_collect_audios=True`）：明确契约——直连入已入轨视频的就绪音频按对应视频片段起点对齐为 `voiceover`（`volume=1.0`, `loop=False`），未连接任何入轨视频的独立就绪音频按同全序作为 `bgm`（`offset_ms=0`, `volume=0.5`, `loop=False`），总数受 50 条上限约束；保留视频原声（当关联视频开启 `generate_audio` 或存在 `trim_start_ms > 0` 时在预览中给出明确告警）；
    - **自动字幕生成**（`auto_collect_subtitles=True`）：按上游音频台词优先、其次拆镜 `dialogue` 生成不重叠字幕；
    - **显式编排**：支持直接传入 `clips`、`audio_tracks`、`subtitles`，省略某轨且未开启对应自动收集时保留原轨道。
  - 修复 `canvas_export.py:223` 中 `transition_ms=0` 被误改为 `400` 的缺陷，统一前后端与导出器的零转场及缺省语义。
  - 预览（`preview_operation`）：**新时间线严格校验**（全部 `node_id` 属本画布且具备对应就绪媒体）；**旧时间线宽松解析**（若旧时间线引用已删除/未就绪节点或缺失时长，不得阻断修复，旧预计时长显示为未知并附提示）；展示**预计成片总时长**（明确注明以 FFmpeg 实际归一化编码为准）及三轨前后差异；绑定 `drama_canvases.revision` 与关键结果指纹守卫。
  - 执行：通过 `canvas_svc.apply_ops` 写入 `OpSetTimeline` 并递增 `revision`，返回更新后的轨道统计与预计总时长。

- **R2.2 `drama_canvas_export`（`kind="task"`）**：
  - 提议发起 `drama.canvas_export` 成片导出任务，默认复用画布已保存时间线（也支持显式覆盖 `resolution`、`aspect_ratio` 或完整片段/音轨/字幕）；若有效视频片段为空则拒绝。
  - **提案依赖契约（明确顺序，不弱化预览比较）**：不要求同批一次确认 `set_timeline + export`；默认在阶段 ④ 按「先确认 `drama_canvas_set_timeline` → 自动续跑或用户继续后再提议并确认 `drama_canvas_export`」两步推进；若同批在非空时间线上同时发出两项，严格保留 `revision` 预览比对，后继导出触发 `409 preview_changed` 刷新最新预览后再确认。
  - 预览（`preview_operation`）：在预览 SAVEPOINT 内校验任务受理开放态、无活跃同画布导出冲突，并调用真实 `CanvasExportHandler.validate_and_claim` 核验 `content.edit`、FFmpeg 可用性、媒体元数据（`ready`/归属/类型）及 2GB 总量上限（回滚零残留；实际物理文件可读性与字节完整性在后台渲染 `_download_objects` 阶段校验）；预览确定性可比对（不含自增 ID），明确提示「本地 FFmpeg 合成，不消耗 AI 模型额度；任务启动后仅可取消不可撤销」。
  - 执行：在确认事务内通过 `task_service.create_task` + `DeferredEngine` 沿用 `CanvasExportHandler`（`non_ai_admission=True`、`content.edit`）受控受理入队，校核任务归属 `ctx.project_id`/`ctx.user_id` 与协作 `grant` 一致性；根提交后由 `agent/service.py` 立即触发 `engine.notify_queue_changed()` 唤醒本机与对端调度；返回经 `personal_projection` 验签的可追踪任务身份（`canvas_id`、`export_id`、`task_id`、`task_key`、`task`）。

- **R2.3 `drama_canvas_sync_assets`（`kind="small"`）**：
  - 目标范围（已确认）：**仅存回当前短剧已存在**的角色造型（`look`）、场景（`scene`）、道具（`prop`）、分镜（`shot`）或整集分镜表（`episode`），不自动新建短剧实体。
  - 支持单批最多 30 项：图片→`look|scene|prop`（默认 `select=True`）、视频→`shot`（默认 `select=False`）、脚本→`episode_shots`（`append|replace`，默认 `append`）。
  - **两阶段无锁媒体暂存 + 事务内原子关联（核心安全/性能契约）**：
    - 严禁在持有全局授权门禁 / User / Project 业务根锁期间执行任何磁盘或 S3 文件读取/拷贝；
    - 确认流程（`decide_change`）在 `conversation_operations.hold` 串行保护下、**取得业务根锁之前**，于独立短事务会话中先完成预校验并调用暂存拷贝（`media.service.copy(..., staged=True)`）：每份媒体先短事务写入 `MediaObject(status="pending")` 并提交释放锁，再无锁传输原件及缩略图/海报至存储；
    - 进入业务根锁与预览比对后，`Tool.execute` 复验来源结果未变、同剧目标有效、累计容量未超限与整集替换冲突，再在同事务内条件 CAS 将暂存 `MediaObject` 由 `pending` 原子推进为 `ready` 并关联 `DramaAssetImage`/`DramaShotVideo`（纯数据库操作，零文件 I/O）；
    - 任一阶段失败（含派生缩略图失败、`preview_changed`、SAVEPOINT 回滚、外层快照/根提交失败、`40001`、取消或提交结果未知）均由独立清理路径仅对仍处于 `status="pending"` 的本批暂存行置为 `deleting` 交由 `cleanup.sweep` 可重试删除（已成功提交为 `ready` 的行永不误删；即使进程崩溃，`pending > 24h` 也会被 `cleanup.sweep` 自动回收），保证跨失败场景零物理孤儿文件。
  - **整集替换生命周期修复**：同步修复 `canvas_writeback.py::writeback_episode_shots`，在 `replace` 模式删分镜前统一执行 `media_lifecycle.require_idle`（含 `drama.video`/`drama.merge` 检查）与 `media_lifecycle.discard_shots`（标记旧视频/海报待清理，随事务原子回滚）；批内预检禁止同时「替换某集分镜」与「向该集旧分镜写入视频」，且每集在同批最多一条 `episode_shots` 项。
  - **前后端统一撤销契约**：前端 `snapshotAgentTurn` 复用 `canUndoChange` 排除 `drama_canvas_*`；后端 `_undo_changes` 拒绝直接撤销 `drama_canvas_*`，`undo_turn` 跳过 `drama_canvas_*` 并在 `notice` 说明，确保含核心小说修改与画布修改的混合轮次整轮撤销正常工作。

### R3. 「一句话全流程分阶段导演模式」引导与快捷指令

- 更新 `backend/app/ai/prompts/templates/agent.system.system.j2`：说明全部 10 个 `drama_canvas_*` 工具及四阶段导演模式（① 拆剧本与分镜提案 → ② 资产参考与首帧生图提案 → ③ 首尾帧视频与配音生成提案 → ④ 先确认时间线组装提案，再确认成片导出与按需资产存回提案），要求每步列明节点变化与预计模型调用次数，允许用户随时修改画布后继续。
- 在 `frontend/src/components/agent/AgentConversationView.tsx` 中（严格遵守 `!historySealed && writable` 与 `blocked` 门控）：
  - 空白画布会话快捷区置顶提供「一句话全流程分阶段导演模式」、时间线编排/导出、资产存回快捷指令；
  - 进行中画布会话提供紧凑「导演快捷指令」下拉入口，支持随时填入下一阶段/编排时间线/导出成片/存回资产指令。

### R4. 前端画布与提案卡片联动闭环

- `frontend/src/utils/agent.ts`：`toolLabel` 补齐 3 个新工具中文名；提供 `extractCanvasExportTask` 验证导出任务身份。
- `frontend/src/components/agent/AgentChangeCard.tsx`：
  - `drama_canvas_export` 提案与已执行态使用准确非 AI 本地 FFmpeg 说明及中性可追踪回执（「已受理画布成片导出任务（#ID），可在对应画布底部时间线或任务列表查看进度与成片」），不因历史回放或跨页误宣称「当前页已关联」；
  - 为 `drama_canvas_set_timeline` 与 `drama_canvas_sync_assets` 已执行态补充中文摘要。
- `frontend/src/plugins/drama/canvas/exportController.ts`（新增无头状态控制器）+ `CanvasPage.tsx` + `CanvasTimelineDock.tsx`：
  - **状态上提与持久化恢复**：导出任务轮询、成片历史拉取与 `latestReadyExport` 状态托管在 `CanvasPage` 级控制器中（关闭/重开底部时间线不丢轮询）；扩充 `taskState.ts` 识别 `drama.canvas_export`，页面刷新或重进画布时从权威任务列表自动恢复活动导出任务；切画布或失权立即中止并清空状态。
  - **事件归并与刷新守卫**：`refreshFromServerAsync` 返回刷新成败布尔值并校验 `(projectId, canvasId, 权限/请求代次)`；`DRAMA_CANVAS_AGENT_EVENT` 先归并同批全部动作，仅在刷新成功且代次仍匹配时执行展开/成功提示与 ACK（刷新失败提示警告并保留重试机会）；确认 `set_timeline` 自动展开并刷新底部时间线；确认 `export` 自动展开时间线并接管导出任务追踪（定义已有手动导出任务时的仲裁规则）；确认 `sync_assets` 刷新左侧剧内素材源。
  - **精确成片匹配与播放入口（已确认）**：导出任务进入 `succeeded` 后，`loadExports` 直接返回本次列表并按 `canvas_id` + `export_id` / `task_id` 精确匹配 `status === "ready" && media_object_id`（禁止回退任意旧成片，匹配滞后允许单次重试，仍无则提示去历史查看）；匹配成功后在底部时间线展示**成片就绪条**（含「立即播放」「下载 MP4」「查看历史」），并按 `${task.id}:${task.task_key}` 去重**自动弹出一次 `MediaVideo` 成片播放弹窗**（弹窗内提供下载入口）。全部新增样式遵循主题 Token 与 `noHardcodedColors.test.ts`。

### R5. 文档与规范同步

- 同步更新 `.trellis/spec/backend/drama.md`、根目录 `README.md`、`frontend/src/components/developerDocs/pluginContent.ts` 与 `TODOS.md`（交付验证完成后更新第 38 项状态）。

## Acceptance Criteria

- [ ] **AC1（安全、白名单与撤销契约）**：`drama` 插件停用时 10 个 `drama_canvas_*` 工具全部隐藏且拒绝确认；启用后全部可见且通过 `test_drama_agent_tool_schemas_accepted_by_gemini_sdk`；`auto_execute=True` 时 3 个新工具均停留在 `proposed`；跨项目、跨剧目标、查看者与已撤权协作者均拒绝；混合轮次（2 核心修改 + 1 画布修改）整轮撤销前后端集合一致且正常撤销核心项、跳过画布项并提示。
- [ ] **AC2（上下文预算与时间线编排）**：30 节点大画布下 `drama_canvas_get` 不被 8000 字截断且支持 `view`/分页续查、便签脱敏；`drama_canvas_set_timeline` 前后端全序拓扑一致（含 3 节点跨行边界全排列不变）、支持零时长转场及导出一致、旧时间线损坏仍可覆盖修复、自动音轨与字幕按契约生效、并发修改触发 `preview_changed`；前端确认后自动展开并刷新时间线。
- [ ] **AC3（成片导出受控受理与前端闭环）**：`drama_canvas_export` 预览校验元数据/FFmpeg/2GB/活跃冲突且零残留；分步确认（先 `set_timeline` 后 `export`）及同批非空时间线 `preview_changed` 刷新重确认均成立；确认后通过 `non_ai_admission` 入队并唤醒引擎真实产出 MP4（含零转场与物理缺失失败反馈），协作者继承原 `grant`；前端支持收起重开/刷新恢复/精确匹配防错播/单次自动弹窗与就绪条，卡片历史回放文案准确。
- [ ] **AC4（两阶段无锁资产存回与整集替换生命周期）**：`drama_canvas_sync_assets` 支持单批混合存回已有 `look|scene|prop|shot|episode_shots`；文件拷贝不持有全局授权门禁/业务根锁（跨用户/跨项目并发不阻塞）；预览零拷贝并拦截累计超限、`drama.merge`/视频活动任务及同批替换冲突；整集 `replace` 正确清理旧分镜视频与海报（回滚不误删）；派生缩略图失败、外层回滚、根提交失败、取消与提交结果未知场景均无物理孤儿文件且不误删已提交资产。
- [ ] **AC5（分阶段导演模式与多维度验证）**：快捷指令（遵守只读/封存门控）与系统提示词落地四阶段导演模式；后端 `ruff`、SQLite 回归、隔离 PostgreSQL 专项（预览回滚、唯一冲突、40001、根提交失败与身份投影）、前端 `eslint`、`tsc -b && vite build`（`@xyflow/react` 懒加载隔离）与全量 Vitest（含 `noHardcodedColors.test.ts` 与无头控制器生命周期/假时钟/乱序测试）均通过。

## Out of Scope

- 不支持在 `drama_canvas_sync_assets` 中自动新建短剧角色、造型、场景、道具或剧集（仅存回同剧已有目标）。
- 本任务不新增 Alembic 迁移（数据库沿用当前 head `0093`），单书备份格式保持 v24（现有备份头 `APP_SCHEMA="0092"` 不变）。
- 不新增独立异步后端节点批量调度引擎（`drama_canvas_run_nodes` 继续复用现有前端拓扑调度）。
- 不接入新音视频外部厂商模型或多人实时协同（分别归属 `TODOS.md` #39–#44）。
