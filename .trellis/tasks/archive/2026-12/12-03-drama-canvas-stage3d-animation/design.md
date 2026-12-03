# 技术设计：3D 导演台关键帧时间轴、打斗动画与 AI 对话搭景系统

## 1. 架构总览与边界

本设计在既有 `stage3d` 轻量 WebGL 3D 导演台与项目智能体（Project Agent）基础上扩展，坚持**零数据库迁移、严格保留项目智能体服务端安全契约、前后端确定性数值同构、懒加载有向分包隔离**四大原则：

```
┌───────────────────────────────────────────────────────────────────────────────┐
│ 前端懒加载分包（CanvasStage3DModal chunk — 唯一静态可达 three 的 UI 边界）     │
│  CanvasStage3DModal (draft + draftEpoch + savedBaseline + 只读 previewDraft)  │
│   ├── Stage3DViewport (结构同步 vs imperative RAF 60fps 原地 Rig 更新)        │
│   ├── Stage3DAgentDock (复用 useAgentConversation 状态机 + AIConfigSelect)    │
│   ├── Stage3DTimeline (底部可折叠轨道/插帧/动作库/运镜面板)                    │
│   └── offscreenRender.ts (单帧 PNG & 全局 Depth 范围逐帧 S3DF 帧包)           │
└──────────┬────────────────────────┬──────────────────────────────┬────────────┘
           │ 纯 TS（零 three）       │ Project Agent API + SSE      │ Multipart (<=50MiB)
           ▼                        ▼                              ▼
  animation.ts / schema.ts   /projects/{pid}/agent/*       POST /stage3d-render (time_ms)
  (纯整数帧率 / 正模 / 指纹)  (page_context 含              POST /stage3d-render-video
                             drama_stage3d_node_id)        (manifest 限额 → S3DF → FFmpeg)
                                    │                              │
                                    ▼                              ▼
┌───────────────────────────────────────────────────────────────────────────────┐
│ 后端（FastAPI + SQLAlchemy + Project Agent + 硬化本地 FFmpeg）                 │
│  canvas_stage3d_anim.py (Animation Schema / 求值 / 场景与节拍编译器 / 指纹)    │
│  agent_tools.py (drama_canvas_design_stage3d + stage3d_fight_anim_shot)       │
│  canvas_media.py (逐帧尺寸校验 + 断连可取消 FFmpeg + 双 store_staged 3行晋升) │
│  canvas_handler.py / canvas_run.py (写锁受理层复验派生节点只读防 TOCTOU)       │
│  canvas_fingerprint.py (派生 video 动画 stale & 按时刻 image 快照 stale)       │
└───────────────────────────────────────────────────────────────────────────────┘
```

### 关键不变量
1. **无迁移与兼容边界**：`DramaCanvasResult` 已支持 `kind='video'` 与 `source='rendered'`（[canvas_models.py#L146-L158](file:///Users/wenyuantc/IdeaProjects/my/aiNovel/backend/app/plugins/drama/canvas_models.py#L146-L158)）；`Stage3DSettings` 在 `animation is None` 时序列化省略 `animation` 键（保持旧版读取静态节点/v25 备份兼容）。回滚边界明确：新版读取旧数据 100% 兼容；一旦已持久化含 `animation` 的新场景，回滚目标须为保留新字段兼容读取的构建（或先清理/备份 `animation` 字段），不能直接回滚到 `extra="forbid"` 且不认识 `animation` 的旧构建。
2. **服务端安全契约不动摇**：[runner.py#L485](file:///Users/wenyuantc/IdeaProjects/my/aiNovel/backend/app/services/agent/runner.py#L485) 对全部 `drama_canvas_*` 仍强制走 `proposed` 确认；[agent/service.py#L1768](file:///Users/wenyuantc/IdeaProjects/my/aiNovel/backend/app/services/agent/service.py#L1768) 保持禁止画布提案直接智能体撤销。
3. **`references.py` 与 Gemini 兼容**：短剧角色绑定命名 `drama_character_id` 并登记至 `Tool.extra_id_keys`（避开 [references.py#L36-L70](file:///Users/wenyuantc/IdeaProjects/my/aiNovel/backend/app/services/agent/tools/references.py#L36-L70)）；所有智能体 Spec 使用独立模型（不暴露持久化 `version: Literal[1]`），禁用整数 `Literal`。
4. **有向分包隔离与零硬编码色**：主入口（`index-*.js`）与 `CanvasPage-*.js` 的静态传递可达模块图不得包含 `three`、`CanvasStage3DModal`、`Stage3DTimeline`、`Stage3DAgentDock`（允许共享 React/Ant Design/`AIConfigSelect` 等基础依赖）；全部视觉 Token 托管于 [palette.ts](file:///Users/wenyuantc/IdeaProjects/my/aiNovel/frontend/src/theme/palette.ts)。

---

## 2. 数据契约、跨语言确定性数值规范与三级指纹

### 2.1 `Stage3DAnimation` Schema（`canvas_stage3d_anim.py` & `animation.ts`）
- 常量：`duration_ms: 500..10000`、`fps: 15 | 24`、`STAGE3D_MAX_KEYFRAMES_PER_TRACK = 32`、`STAGE3D_MAX_EXPORT_FRAMES = 240`。
- 枚举：
  - `Stage3DEasing`：`linear | ease_in_out | ease_out_snap | ease_in_rush | step`
  - `Stage3DActionClipKey`（10 套）：`idle_breathe | walk_forward | dash_sprint | draw_sword_slash | thrust_lunge | spin_slash | guard_retreat | dodge_sidestep | knockback_stagger | turn_look_back`
  - `Stage3DCameraMotionKey`（6 套）：`static | dolly_in | dolly_out | orbit_left | orbit_right | whip_rise_low`
- 轨道模型：
  - `Stage3DActorKeyframe(time_ms, easing, position, rotation_y, pose_preset, joints)`
  - `Stage3DCameraKeyframe(time_ms, easing, position, target, focal_mm)`（校验 `dist(pos, target) >= 0.05`）
  - `Stage3DActorTrack(actor_id, keyframes[1..32])`、`Stage3DCameraTrack(camera_id, keyframes[1..32])`（`time_ms` 唯一递增且在 `[0, duration_ms]` 内）
  - `Stage3DAnimation(duration_ms, fps, actor_tracks, camera_tracks)`
- `Stage3DSettings` 新增 `animation: Stage3DAnimation | None = None`；`model_dump()` 通过封装助手在 `animation is None` 时省略该键（或 `exclude_none` 定向排除 `animation`），避免静默向旧静态节点写入 `"animation": null`。

### 2.2 跨语言精确数值与插值规范（彻底消除 Python vs JS 漂移）
1. **统一毫单位量化（精确半偶 / 零容差歧义）**：
   - 后端所有 `Stage3D*` 浮点在持久化校验入口即规范量化到毫单位（`Decimal(str(v)).quantize(Decimal("0.001"), rounding=ROUND_HALF_EVEN)` → `float`）或保留精确毫整数比对；
   - 前端 `quantizeMilli(v)` 实现精确 IEEE-754 毫单位半偶舍入（**严禁**使用 `Math.abs(frac - 0.5) < 1e-9` 这类会把 `0.0005000000001` 误判为 `0` 的容差！改为 `scaled = v * 1000`，仅在精确半值 `Math.abs(scaled - Math.trunc(scaled)) === 0.5` 时取偶，其余走最近整数）；
   - 前端 `CanvasStage3DModal` 载入已保存舞台时保持与服务端同一量化精度，禁止加载清洗把 `0.0005` 改写为 `0.001` 却仍标记为“未修改”。
2. **帧数与时间戳纯整数公式（零浮点舍入差异）**：
   - `expected_frame_count(duration_ms, fps)`:
     - Python & JS 完全一致：`min(240, max(2, (duration_ms * fps + 500) // 1000))`（JS：`Math.min(240, Math.max(2, Math.floor((durationMs * fps + 500) / 1000)))`）。例如 `700ms × 15fps = 10500 → (10500+500)//1000 = 11`，两端必然一致！
   - 第 `i` 帧时刻（`0 <= i < count`）：
     - `((i * duration_ms * 2) + (count - 1)) // (2 * (count - 1))`（`i=0 → 0`，`i=count-1 → duration_ms`，纯整数半上舍入）。
3. **正模最短角弧插值 `lerpAngleDeg(a, b, t)`**：
   - 统一使用正模公式：`delta = ((((b - a) % 360) + 540) % 360) - 180`（在 JS 中由于 `%` 可为负，必须先 `const rem = ((b - a) % 360 + 360) % 360; const delta = ((rem + 180) % 360) - 180`；Python 同等结果落在 `[-180, 180)`），最终值规范至 `[-360, 360]`。
4. **边界安全的机位最小距离投影**：
   - 插值后若 `dist(pos, target) < 0.05`，依次尝试 7 个固定单位方向：`[起点视向量单位化, (0,0,1), (0,0,-1), (1,0,0), (-1,0,0), (0,1,0), (0,-1,0)]`，取第一个使 `target + 0.5 * dir` 三轴均满足 `[-80.0, 80.0]` 的方向作为修正后 `position`；保证对任意合法端点都满足 `Stage3DCamera` 严格校验，帧指纹绝不返回 `None`。

### 2.3 三级指纹
- `compute_stage3d_camera_fingerprint(stage3d, cam_id, channel)`：既有静态指纹零改动；
- `compute_stage3d_frame_fingerprint(stage3d, cam_id, channel, time_ms)`：先 `evaluate_stage3d_at_time(stage3d, time_ms)` 再计算 `camera_fingerprint`；
- `compute_stage3d_animation_fingerprint(stage3d, cam_id, channel, fps)`：量化 `{version, kind:"animation", channel, fps, duration_ms, camera, camera_track, actors, actor_tracks, props}` 后取 SHA-256 前 24 位。

---

## 3. 自然语言定制 3D 场景与精确 `patch` / 节拍编舞编译器

### 3.1 `replace` vs 显式定位 `patch`（解决轨道悬空与字段误覆盖）
- **`mode="replace"`**：接受完整声明式 `AgentStage3DSceneSpec`（`base_preset`、`actors`、`props`、`cameras`、`active_camera_index`、`inject_spatial_prompt`），重建初始舞台；
- **`mode="patch"`**：接受显式增量操作列表，**严格保留未删除对象的原 `actor.id`/`camera.id`/`prop.id`**：
  - `actor_ops: list[AgentStage3DActorOp]`：`op: Literal["add", "update", "remove"]`、`index: int | None`（`update`/`remove` 必填，按当前列表 0-based 定位；`update` 仅覆写本次非 `None` 字段，绝不用默认值覆盖原身高/姿态/道具；`remove` 级联删除对应 `actor_track`）；
  - `prop_ops: list[AgentStage3DPropOp]`：`op: Literal["add", "update", "remove"]`、`index: int | None`、道具字段（使用 `prop_kind`，禁用 `kind`）；
  - `camera_ops: list[AgentStage3DCameraOp]`：`op: Literal["add", "update", "remove"]`、`index: int | None`、景别/俯仰角/焦段/聚焦角色索引（`update` 保留原 `camera.id` 与运镜轨道，`remove` 级联删除对应 `camera_track`，至少保留 1 个机位）；
  - `active_camera_index: int | None`、`inject_spatial_prompt: bool | None`、`clear_animation: bool = False`。
- 专用工具 `drama_canvas_design_stage3d`、`drama_canvas_build_graph` 与 `drama_canvas_update_nodes` 全部共用同一编译入口 `compile_stage3d_design(...)`，并在全部涉及工具中将 `"drama_character_id"` 加入 `extra_id_keys`，复用 [canvas.py#L608](file:///Users/wenyuantc/IdeaProjects/my/aiNovel/backend/app/plugins/drama/services/canvas.py#L608) 同剧角色校验。

### 3.2 逐轨 32 帧编译预算与节拍重叠规则
- 对每条角色 `beats` 按 `(start_ms, end_ms)` 排序：
  - 若同一角色存在时间区间重叠（`next.start_ms < prev.end_ms`），直接抛出清晰 `ValueError`（“角色 #i 的动作节拍存在时间重叠，请按先后顺序排布起止时间”）让 LLM 当轮自纠，不静默吞掉；
  - 若相邻节拍首尾相接（`next.start_ms == prev.end_ms`），自动衔接上一段末态坐标/朝向并去重共享边界时间点；
  - 编译前统计该角色生成的关键帧总数，超过 `STAGE3D_MAX_KEYFRAMES_PER_TRACK (32)` 立即返回明确 `ValueError`（“角色 #i 展开后共 N 帧，超出单轨 32 帧上限，请精简该角色节拍数量”），严禁静默截帧。
- 对「持续跑动」类需求，单条 `dash_sprint` / `walk_forward` 节拍按区间时长自适应生成循环步态关键帧（上限受单轨 32 帧预算约束，例如 4s 跑动生成 16 帧平滑周期循环）。

### 3.3 `PageContext` 扩展与 `drama_canvas_design_stage3d`
- [schemas/agent.py](file:///Users/wenyuantc/IdeaProjects/my/aiNovel/backend/app/schemas/agent.py) 的 `PageContext` 增加 `drama_stage3d_node_id: str | None = None`；[context.py](file:///Users/wenyuantc/IdeaProjects/my/aiNovel/backend/app/services/agent/context.py) 校验归属当前 `drama_canvas_id` 且 `type == 'stage3d'` 后写入 `safe_page["drama_stage3d_node_id"]` 与紧凑 `safe_page["drama_stage3d_summary"]`（含角色/道具/机位 0-based 索引表，供 `patch` 精准定位！）；
- `drama_canvas_get(view="sources")` 补充同剧 `characters: [{"id", "name"}]`；
- `drama_canvas_design_stage3d`（`kind="small"`）：`preview_operation` 返回 `stage3d_draft`、结构化 `diff` 与 `guards: [{"table": "drama_canvases", "pk": {"id": cid}, "revision": rev}]`；`operation` 在写锁内重验修订号、同剧角色与节点空闲后写入 `node.settings = {"stage3d": next_stage3d}` 并递增 `revision += 1`。

---

## 4. `S3DF` 帧包、前置限额、逐帧解码校验与无锁 FFmpeg 合成

### 4.1 中间件前置限额（防 multipart 落盘 OOM/磁盘打爆）
- 在 [manifest.py#L49-L56](file:///Users/wenyuantc/IdeaProjects/my/aiNovel/backend/app/plugins/drama/manifest.py#L49-L56) 登记：
  ```python
  ("POST", "/plugins/drama/canvases/{cid}/nodes/{nid}/stage3d-render-video",
   MAX_STAGE3D_VIDEO_BUNDLE_BYTES + MULTIPART_OVERHEAD, "3D 动画渲染帧包过大，上限为 50MB"),
  ```
- 同时在服务层流式读取保留 `50MiB` 硬上限，覆盖带 `Content-Length` 与 chunked 分块传输两种场景。

### 4.2 `S3DF` 逐帧完整性与防解码炸弹校验
- 20B 大端头：`b"S3DF"`, `version=1`, `frame_count (2..240)`, `width (256..1920 偶数)`, `height (256..1920 偶数)`；
- 校验 `frame_count == expected_frame_count(meta.duration_ms, meta.fps)` 且总像素 `width * height <= 1920 * 1080`；
- **逐帧校验**（非仅首帧！）：
  - 单帧字节数 `1 <= byte_len <= 2 * 1024 * 1024`，且整包读完后**必须零尾随字节**；
  - 所有帧必须为同一编码格式（统一 JPEG `image/jpeg` 或统一 PNG `image/png`，禁止混编）；
  - 每帧用 Pillow（设 `Image.MAX_IMAGE_PIXELS` 上限保护）执行 `img.size == (width, height)` 与完整解码/verify 校验，彻底拦截“第 2 帧超大 PNG 炸弹”或截断损坏帧。

### 4.3 三阶段无锁事务、断连取消、幂等与 3 行原子晋升
- **方法签名严格对齐 [ffmpeg.py](file:///Users/wenyuantc/IdeaProjects/my/aiNovel/backend/app/media/ffmpeg.py)**：
  - 新增 `encode_image_sequence_to_mp4(frame_pattern, output_path, *, fps, width, height, settings=None, deadline=120.0)`，调用 `_run("ffmpeg", ..., deadline=deadline)`；
  - `probe_duration(output_path, settings=settings)` 返回毫秒 `int`；`extract_poster(output_path, poster_path, at=0.0, settings=settings)` 返回 `None`。
- **断连取消与幂等收据**：
  - `Stage3DVideoRenderMetaIn` 支持可选 `client_request_id: str | None`（UUID/alnum 8..64），写入 `result.params["client_request_id"]`；阶段 A/C 若发现同节点已有相同 `client_request_id` 的 ready 结果，直接幂等返回该结果不重复建节点；
  - 在阶段 B FFmpeg 编码期间运行轻量 watcher 轮询 `await request.is_disconnected()`（间隔 250ms），一旦断连立即 cancel 编码协程（`_run` 的 `finally` 自动 `_stop(process)` 终止 FFmpeg 子进程）；阶段 C 写锁提交前再检查一次 `is_disconnected()`，最大限度避免“前端已取消但后端仍落盘”。
- **精确 `expected_rows` 累加（P1-07 关键契约）**：
  - `video_obj, video_rows = await service.store_staged(..., kind="video", mime="video/mp4", ...)`（通常 `video_rows == 1`）；
  - `poster_obj, poster_rows = await service.store_staged(..., kind="image", mime="image/jpeg", ...)`（原图 + 自动缩略图，`poster_rows == 2`）；
  - 阶段 C 单写锁事务中调用：`await service.promote_staged(db, [video_obj.id, poster_obj.id], owner_id=owner_user_id, project_id=project_id, expected_rows=video_rows + poster_rows)`（共 3 行原子晋升！）；
  - `finally` 未提交时调用 `service.discard_staged(sessionmaker, staged_root_ids, ...)` 清理两个根及其派生缩略图。

---

## 5. 派生节点全生命周期与写锁防 TOCTOU 竞态

1. **写锁受理层防 TOCTOU**：
   - 将「禁止 AI 运行 `stage3d` 与派生 `rendered` 快照/视频」的校验不仅放在 `canvas_run.py:start_run` 前置检查，**更下沉到任务受理写锁事务内**（[canvas_handler.py#L576](file:///Users/wenyuantc/IdeaProjects/my/aiNovel/backend/app/plugins/drama/canvas_handler.py#L576) / 共用 admission 校验函数），同时覆盖普通 `/run`、Agent `drama_canvas_run_nodes` 与任务重试入口，彻底堵死并发渲染覆盖普通视频节点后被收费运行的窗口。
2. **派生节点在复制、擦除与导入后的明确语义**：
   - **时间线 / 成片 / `promote_result` / `extract_frame` / `sync_assets`**：派生 `video(source="rendered")` 天然兼容直接复用；
   - **`duplicate_node`**（[canvas_media.py#L672](file:///Users/wenyuantc/IdeaProjects/my/aiNovel/backend/app/plugins/drama/services/canvas_media.py#L672)）：复制产生的新节点无父 `stage3d` 入边，明确剥离 `from_node_id` / `scene_fingerprint` / `animation_fingerprint` / `render_kind` 并将 `source` 转为 `"uploaded"`（独立媒体副本，可正常再编辑/擦除，不受原 3D 舞台 stale 误导）；
   - **`video_erase`**（[canvas_video_erase_handler.py#L165](file:///Users/wenyuantc/IdeaProjects/my/aiNovel/backend/app/plugins/drama/canvas_video_erase_handler.py#L165)）：擦除后结果 `source` 变为 `"edited"`，天然退出 3D 预演只读保护并脱离旧 3D 舞台 stale 追踪（界面显示已转为精修独立视频）；
   - **单书备份 / 模板**：媒体结果不随备份/模板转移，恢复后的空节点自动作为普通 `image`/`video` 节点，不触发误报 stale。

---

## 6. 前端视口、时间轴、能力感知建链与悬浮 AI 搭景面板

### 6.1 `Stage3DViewport` 与 `offscreenRender` 确定性渲染
- **结构更新 vs 动画采样更新解耦**：
  - 计算 `sceneStructureKey`（角色 ID/颜色/身高/手持物 + 道具列表 + 机位 ID/画幅）；仅当 `sceneStructureKey` 或 `palette` 变化时才调用 `syncStage3DScene` 重建网格并重新绑定 `TransformControls`；
  - 播放/拖动时间轴时通过 imperative `playheadRef` + `applyStage3DEvaluatedPose` 在同一 RAF 帧内原地更新骨骼关节、机位视锥、相机矩阵与选中环位置后执行 `renderer.render()`，**零几何体分配**；
  - 播放态（`isPlaying === true`）自动 `transformControls.detach()` 且禁用 Gizmo 拖拽，暂停后立即根据当前选区重挂至稳定 `actorRoot`；暂停编辑时若 `animation` 存在且 `autoKey=true` 写入当前 `playheadMs` 关键帧，否则仅编辑基础静态姿态。
- **全帧保守 Depth 范围**：
  - `renderStage3DAnimationFrames` 在像素渲染循环前，先执行一次纯矩阵预扫描遍历**全部 `frameCount` 个导出时刻**（`i=0..count-1`），合并 `collectSceneViewDepths` 极值求取全局稳定 `[uNear, uFar]`，再在第二遍用固定 `[uNear, uFar]` 渲染全部帧，确保 0.5s 突冲向镜头也不会裁成纯白或闪烁。

### 6.2 `Stage3DAgentDock` 严谨状态机、并发隔离与单步撤回
- **复用 `useAgentConversation` 完整协议**：抽取或直接复用 [useAgentConversation.ts](file:///Users/wenyuantc/IdeaProjects/my/aiNovel/frontend/src/components/agent/useAgentConversation.ts) 的活动任务恢复、`paused` 5 秒可见轮询、前台重读、请求代次、`createAgentAccessRecovery` 与协作失权停止；会话存储键为 `stage3d_agent_conv:${userId}:${projectId}:${canvasId}:${nodeId}`。
- **模型选择显眼易用**：在悬浮输入条旁与展开的 `历史对话` 顶栏直接集成紧凑模式 `AIConfigSelect`（`size="small"`），支持随时切换可用文本模型，自动继承作者回退提示与无模型引导，轮次进行中禁用切换。
- **草稿三态隔离与 `draftEpoch`**：
  - `draft`（用户可编辑态，每次手工改动递增 `draftEpoch`）；
  - `savedBaseline`（最近确认与服务端一致的快照，保存回调只更新匹配 `epoch` 的基线，绝不回写覆盖保存期间的新手工修改）；
  - `previewDraft`（只读预览态，仅当提案为当前 `canvasId + nodeId` 的 `drama_canvas_design_stage3d` 时显示，**绝不参与自动保存**）。
- **两阶段状态展示与一次性版本绑定自动确认**：
  - 发送成功后记录 `activeAutoApplyTurn = { conversationId, turnTaskId, turnTaskKey, sentDraftEpoch, consumed: false }`；
  - 当轮次 `paused` 且开启「直出应用」时，仅当满足全部 6 条才执行一次 `agentApi.change(pid, change, 'confirm')`（用同步 `ref` 锁 + `consumed=true` 一次性消费账本防重入与 StrictMode 重复触发）：
    1. 属于本次 `activeAutoApplyTurn`（绝不对重开弹窗恢复的历史提案自动确认）；
    2. 当前未失权且 `draftEpoch === sentDraftEpoch`（期间若有手工改动，停止自动应用转为人工确认）；
    3. 本轮待确认提案数 `=== 1`；
    4. `change.tool_name === 'drama_canvas_design_stage3d'`；
    5. `change.arguments.canvas_id === canvasId && change.arguments.node_id === node.id`；
    6. 首次尝试（若返回任何 `409 preview_changed` 或错误，立刻标记 `consumed=true` 并**强制转为人工确认**，绝不重读新版身份后自动重试！）。
  - **严格区分「场景已应用」与「轮次已结束」**：
    - `confirm` 成功后立刻拉取最新画布刷新 3D 视口、记录单步撤回凭据 `{before, after, appliedRevision, changeIdentity}`，并在状态行显示「3D 场景已应用，AI 正在收尾总结…」；
    - **保持禁用下轮输入**，继续追踪同一 `task_key` 直到权威终态（`succeeded` → 显示 **`3D场景搭建完成`** 并解锁 `继续补充描述`；若续跑再次提出新提案 → 转为人工确认卡片；若续跑失败/取消 → 提示总结中断但保留已应用场景）。
- **可验证单步撤回**：
  - 仅针对最新一步已确认结果开放「撤回此步」；点击时校验当前服务端/本地基线舞台指纹仍等于该步 `after`，通过则携带当前 `canvas.revision` 经 `onSaveScene(node.id, before)` 写回并同步画布控制器历史；若期间已被协作者或用户修改，提示「舞台已有后续变更，请使用画布撤销或手动调整」而非盲目覆盖。

### 6.3 关键帧采样与能力感知自动建链
- 采样 `k` 帧并勾选自动建链前：
  1. 预检总节点数上限：`canvas.nodes.length + (autoLink ? (3 * k - 1) : k) <= maxNodesPerCanvas`（以服务端最终校验兜底）；
  2. 查询/核对画布当前所选视频模型能力（`supports_last_frame`、支持时长集合与画幅）：
     - 支持 `last_frame`：2 帧建 `snap_0 → img_0 (first_frame)` + `snap_1 → img_1 (last_frame)` → `vid_0`（时长收敛至模型允许合法值）；3~4 帧建 `k-1` 段首尾衔接视频；
     - 不支持 `last_frame`（如仅支持单参考图模型）：界面明确提示「当前视频模型不支持尾帧约束」，提供「仅建首帧起势链路」或引导切换支持首尾帧的视频模型，**绝不静默丢弃尾帧或建不可运行连线**；
  3. 逐帧上传严格滚动推进最新 `canvas.revision`，维护批次已创建映射 `Map<timeMs, nodeId>`，中断/失败后重试优先传入 `target_node_id` 复用而非重复建节点。
