# PRD：3D 导演台关键帧时间轴、打斗动画与 AI 对话搭景系统

## 1. 目标与用户价值

在现有轻量 WebGL 3D 导演台节点（`stage3d`，支持静态 3D-BOX 布景、16 关节骨骼摆姿与多机位静帧渲染）基础上，构建完整的 **3D 关键帧动画与 AI 对话搭景闭环**：
1. **真 3D 关键帧时间轴与动态预演（Animatic / Previs）**：无需外部 `.glb` 文件，直接在 3D 导演台内编排 0.5s~10s 的多人位移/朝向/16 关节骨骼动作与机位推拉环绕运镜，60fps 实时预览并导出标准 H.264 MP4 预演视频节点，直接拖入画布多轨时间线剪辑。
2. **按视频模型能力自适应联动下游 AI 视频链路**：支持「一键采样首尾帧 / 2~4 帧关键动作 PNG + 自动补齐下游精绘图片与 AI 视频链路」——针对支持尾帧约束的模型（如火山 Seedance）自动构建首尾帧精准动作约束链路；针对仅支持单图首帧的模型（如 OpenAI 兼容视频接口）明确提示能力差异并提供首帧起势链路或换模引导，绝不静默丢弃尾帧或生成不可运行连线。
3. **自然语言定制 3D 初始舞台 + 精确增量修改 + 节拍编舞**：AI 导演可按自然语言定制**人物数量/角色绑定/站位/朝向/动作/手持物、道具清单与布局、机位景别/仰俯角/焦段，以及多人动作节拍与运镜时间轴**，并支持带明确对象定位的增量修改（`patch`）与整场重建（`replace`）。
4. **3D 导演台内嵌悬浮 AI 搭景对话面板（类 LibTV 交互，复用项目智能体内核与模型选择）**：在 3D 视口底部时间轴上方悬浮可折叠的「描述想搭建的场景 / 继续补充描述」对话条、显眼紧凑的文本模型选择器（`AIConfigSelect`）与「历史对话」抽屉，完整复用项目智能体会话、状态机与权限体系。

## 2. 已确认的产品决策与现有仓库事实

### 已确认决策（全部由用户明确确认）
- **D1 — 双出口闭环（选项 A）**：同时支持导出 **3D 动态预演视频（派生可播放、可进时间线的 `video` 节点）** 与 **一键采样首尾帧 / 2~4 帧关键动作 PNG 联动下游 AI 生图与生视频**。
- **D2 — 动画轨道与内置动作库（选项 A）**：第一期支持 **角色轨道（位移/朝向 + 16 关节）** + **机位运镜轨道（位置/注视点/焦段）**，内置 10 套单人多帧武打/动作片段、6 套镜头运镜预设与 2 套整场打斗动画预设。
- **D3 — AI 导演结构化定制搭景与节拍编舞（选项 A + 用户补充 1）**：支持自然语言指定机位景别/角度/焦段、人物数量/站位/朝向/姿态/手持物/同剧角色绑定、道具清单与布局，以及由后端确定性编译器展开为 16 关节关键帧的动作节拍编舞；支持 `replace` 与带显式操作定位的 `patch`。
- **D4 — 画布落地与按能力自动建链（选项 A）**：
  - 动画视频由前端离屏逐帧采样 + 本地 FFmpeg 合成标准 MP4，派生独立 `video` 节点（`source="rendered"`，支持更新或新建）；
  - 关键帧采样派生独立 `image` 节点（带 `time_ms` 空间提示词与独立过期判定），可选一键自动补齐下游精绘与视频连线（按当前画布所选视频模型真实能力适配首尾帧或首帧模式）；
  - 保持 `stage3d` 节点 `output_kind == "image"` 的既有 DAG 契约不变。
- **D5 — 3D 导演台内嵌悬浮 AI 搭景面板（用户补充 2 & 3，参考 LibTV 交互）**：
  - 悬浮于 `CanvasStage3DModal` 视口底部时间轴上方：左侧 `<` 收起/展开、`+` 快捷菜单、首轮 `描述想搭建的场景` / 后续 `继续补充描述` 输入框、显眼紧凑的 `AIConfigSelect` 模型选择胶囊、发送 `↑` / 停止 `■`、向上展开的 `历史对话` 浮层（显示用户气泡与 `3D场景搭建中…` / `3D场景搭建完成` / `3D场景搭建失败`）；
  - 底层严格复用项目智能体内核（`AgentConversation` + `useAgentConversation` 状态与权限协议 + `AIConfigSelect`）。

### 仓库基线事实（已核实）
- `backend/app/plugins/drama/canvas_models.py#L146-L158`：`DramaCanvasResult` CHECK 约束已允许 `kind='video'` 与 `source='rendered'`；`stage3d` 配置位于 `settings['stage3d']` JSON。因此本功能**不新增数据库迁移（维持 `0094`）、不升级单书备份版本号（维持 `v25`）**；静态未开动画节点序列化时省略 `animation` 键，确保旧版备份兼容。
- `backend/app/plugins/drama/manifest.py#L49-L56` 与 `backend/app/core/upload_limit.py#L3-L35`：上传请求体限额按路径 `fullmatch` 在 multipart 预解析前执行，新增 `/stage3d-render-video` 路由必须在 `manifest.py` 登记 `50MiB + MULTIPART_OVERHEAD` 限额。
- `backend/app/media/service.py#L261-L284` & `#L376-L403`：`store_staged` 返回 `(row, part_count)`（视频 1 行，海报图片自动附带缩略图为 2 行），`promote_staged` 强校验 `expected_rows == 实际晋升总行数`（双对象合计 `video_rows + poster_rows`）。
- `backend/app/services/agent/runner.py#L485`、`backend/app/services/agent/service.py#L821,#L984,#L1428,#L1605,#L1768`：所有 `drama_canvas_*` 强制走提案确认且禁止智能体一键撤销；确认最后一个提案后原 `paused` 任务会恢复并继续调用 LLM（可能总结或再次提案），直至进入终态前禁止发送下一轮消息。
- `backend/app/services/agent/tools/references.py#L36-L70` & `#L186-L202`：`character_id` 等键映射核心小说表，短剧角色绑定须使用 `drama_character_id` 并登记至 `extra_id_keys`；`backend/app/ai/providers/gemini.py#L56` 支持非循环 `$ref` 与 `anyOf/null`，但仍须禁用整数 `Literal` 枚举。
- `backend/app/ai/providers/video/base.py#L193`、`openai_video.py#L28-L32`、`canvas_handler.py#L576,#L708`：并非所有视频模型支持 `last_frame` 或任意时长；任务受理存在前置检查与写锁入队之间的时间窗，必须在写锁受理阶段复验派生节点只读身份。
- `backend/app/plugins/drama/services/canvas_stage3d.py#L466` 与 `frontend/src/plugins/drama/canvas/stage3d/schema.ts#L49,#L278`：前后端量化与帧数取整必须采用同一无歧义整数/正模规则，避免半值容差或 `round` vs `Math.round` 差异造成 409 指纹冲突。

## 3. 功能需求

### R1：向后兼容的 3D 关键帧动画 Schema、确定性数值求值与三级指纹
- `Stage3DSettings` 新增可选 `animation: Stage3DAnimation | None = None`（`duration_ms: 500..10000`、`fps: 15 | 24`、`actor_tracks`、`camera_tracks`），单轨上限 32 帧、`time_ms` 唯一递增且校验引用完整性；当 `animation is None` 时持久化与导出不写出 `animation` 键。
- **跨语言严格一致数值规范**：
  - 统一持久化与前端清洗精度至毫单位（`1e-3`），前端不得在加载已保存舞台时用不同舍入改写服务器浮点导致未编辑即触发 409；`quantizeMilli` 禁止使用半值容差近似；
  - 帧数与时间戳前后端统一使用纯整数公式：`expected_frame_count(duration_ms, fps) = min(240, max(2, (duration_ms * fps + 500) // 1000))`，第 `i` 帧时间戳 `((i * duration_ms * 2) + (count - 1)) // (2 * (count - 1))`（零浮点舍入歧义）；
  - 最短角弧插值统一使用正模公式 `((((b - a) % 360) + 540) % 360) - 180`；
  - 机位安全注视外推采用保证落在 `[-80, 80]^3` 边界内的确定性投影算法（主视向越界时按固定优先序列切换备选方向）。
- 三级字节级一致指纹：既有静态 `camera_fingerprint` 保持黄金向量不变；按时刻 `frame_fingerprint` 基于 `evaluateStage3DAtTime` 计算；整段动画 `animation_fingerprint` 覆盖 `(channel, fps, duration_ms, camera + camera_track, actors + actor_tracks, props)`。

### R2：内置武打/动作片段库、运镜预设与整场动画预设
- 内置 10 套单人多帧动作片段（`idle_breathe`、`walk_forward`、`dash_sprint`、`draw_sword_slash`、`thrust_lunge`、`spin_slash`、`guard_retreat`、`dodge_sidestep`、`knockback_stagger`、`turn_look_back`）、6 套镜头运镜预设（`static`、`dolly_in`、`dolly_out`、`orbit_left`、`orbit_right`、`whip_rise_low`）及 2 套整场动画舞台预设（`sword_clash_anim`、`chase_dodge_anim`），保留原 4 套静态预设。

### R3：前端 3D 时间轴编辑器与 60fps 零分配实时播放
- `sceneBuilder.ts` 缓存 `ActorRigRefs` 与机位对象引用，提供 `applyStage3DEvaluatedPose` 原地更新通路；`Stage3DViewport` 严格区分「结构变更（重建网格）」与「时间采样更新（imperative RAF 原地更新骨骼、机位、选中环后同帧渲染）」，播放中自动禁用 `TransformControls` 拖拽并在暂停后安全恢复挂载，明确暂停编辑时 `autoKey` 写关键帧与非动画态写基础姿态的规则。
- `CanvasStage3DModal` 底部新增可折叠 `Stage3DTimeline` 面板（播放/暂停 `Space`、归零、循环、时间读数、总时长 1~10s、15/24fps、`autoKey`、加/删关键帧 `K`、5 种缓动、快捷插动作/套运镜、可拖拽时间标尺与菱形关键帧）；全部色彩托管于 `frontend/src/theme/palette.ts`；Viewer 只读模式支持播放预览但禁用编辑与导出。

### R4：确定性离屏 MP4 导出、多关键帧采样与派生节点全生命周期
- **后端动画导出接口**：新增 `POST /api/v1/plugins/drama/canvases/{cid}/nodes/{nid}/stage3d-render-video`：
  - 在 `manifest.py` 登记 `50MiB + MULTIPART_OVERHEAD` 中间件前置限额；
  - 接收 `S3DF` 单文件帧包（头部 20B + 顺序帧）与 JSON `meta`（含幂等键 `client_request_id`）；**逐帧**验证图片完整性、真实宽高等于包头、像素上限、单帧字节上限 2MB、统一编码格式、零尾随垃圾与累计字节上限；
  - 三阶段无锁事务：阶段 A 短读预检 + FFmpeg 可用性预检 + 幂等回执查重 → 阶段 B 锁外逐帧解包校验 + 监测断连可取消的本地 FFmpeg H.264 `yuv420p` `+faststart` 编码 + `probe_duration` / `extract_poster` + 双 `store_staged` 并精确累加 `expected_rows = video_rows + poster_rows` → 阶段 C 前复核请求未断连，单一写锁事务全量重验 + `promote_staged` + 新建/更新派生 `video` 节点与 `stage3d -> video (reference)` 连线 → `finally` 未提交时全量 `discard_staged` 清理两根及缩略图零孤儿。
- **后端关键帧采样扩展**：`/stage3d-render` 扩展可选 `time_ms`、`frame_label`，按该时刻求值帧校验指纹并在空间提示词附带时刻/节拍标签。
- **派生 3D 视频全生命周期与竞态防线**：
  - 写锁受理阶段（`canvas_handler.py` / 统一 admission helper）复验 `is_stage3d_rendered_snapshot` 与 `is_stage3d_rendered_video`，彻底堵死普通 `/run`、Agent 运行与重试的 TOCTOU 竞态；
  - 明确派生节点生命周期：直接播放/入时间线/导出成片/抽帧均原生兼容；若对派生视频执行「复制节点」或「视频擦除（`source="edited"`）」，则显式剥离 `from_node_id` / `render_kind` 转为独立普通视频节点（不再受 3D 只读运行限制与旧舞台 stale 误导）；单书备份与模板导入后无媒体时按普通空节点处理；
  - `canvas_fingerprint.py` 对派生 `video` 按 `(camera_id, channel, fps)` 独立计算 `is_stale`，对带 `time_ms` 派生 `image` 按时刻独立计算 `is_stale`。
- **前端导出与能力感知自动建链**：
  - 导出 MP4 时对 Depth 通道先在 CPU 遍历**全部 `frameCount` 个导出时刻**计算保守全局 `[uNear, uFar]`，杜绝瞬时近镜动作裁切或闪烁；支持取消（取消或网络中断后自动重读画布核对是否已提交，重试携带幂等键防重复建节点）；
  - 采样关键帧支持 1/2/3/4 帧；开启「自动搭好下游精绘与视频链路」前先检查总节点配额（`current + 3k - 1`）并检测当前画布所选视频模型能力（支持 `last_frame` 则建首尾帧/分段首尾衔接视频链路，仅支持单图首帧则明确提示并提供首帧起势链路或换模引导）；每次上传滚动推进 `revision` 并记录批次已创建节点以便重试复用 `target_node_id`。

### R5：AI 导演自然语言定制 3D 舞台、精确增量更新与节拍编舞
- 新增确定性 **3D 场景与编舞编译器**（`compile_stage3d_scene_spec` + `compile_stage3d_choreography`），由 `drama_canvas_design_stage3d`、`drama_canvas_build_graph`、`drama_canvas_update_nodes` 共用：
  - `mode="replace"`：按自然语言声明完整初始舞台（人数、姓名、同剧 `drama_character_id`、语义站位区防重叠/显式坐标、朝向/面向角色、身高、姿态、左右手持物、道具清单 `prop_kind`、多机位景别/俯仰角/焦段/聚焦角色索引）；
  - `mode="patch"`：采用带对象定位的显式增删改列表（`actor_ops` / `prop_ops` / `camera_ops`，`op: "add" | "update" | "remove"` + `index`），更新时保留原 `actor.id`/`camera.id` 且只覆写显式提供的非空字段，删除时级联清理轨道，确保已有动画轨道永不悬空；
  - 节拍编舞明确**逐轨帧数预算与重叠规则**：同角色相邻节拍共享边界帧、重叠节拍校验报错返回清晰中文提示供模型自纠、单轨编译超过 32 帧明确拒收不静默吞帧。
- 新增工具 `drama_canvas_design_stage3d`（`kind="small"`，`extra_id_keys={"canvas_id", "node_id", "drama_character_id"}`，`preview` 携带 `stage3d_draft`）、内置工作流 `stage3d_fight_anim_shot` / `preset-stage3d-fight-anim`、`drama_canvas_get(view="sources")` 补充同剧 `characters`、`PageContext` 扩展经服务端强校验的 `drama_stage3d_node_id` 与紧凑摘要。

### R6：3D 导演台内嵌悬浮 AI 搭景面板（复用项目智能体状态机与模型选择）
- 在 `CanvasStage3DModal` 视口底部时间轴上方悬浮可折叠 `Stage3DAgentDock`（类 LibTV 交互，全部配色托管于 `palette.ts`）：
  - 左侧 `<` 收起/展开、`+` 快捷菜单、输入框（`描述想搭建的场景` → `继续补充描述`）、**显眼紧凑的 `AIConfigSelect` 文本模型选择胶囊**、发送 `↑` / 停止 `■`、向上展开的 `历史对话` 浮层（显示用户气泡与 `3D场景搭建中…` / `3D场景搭建完成` / `3D场景搭建失败`）。
- **严格状态机、并发与安全边界**：
  - 复用 `useAgentConversation` 完整生命周期协议（活动任务恢复、`paused` 5 秒可见轮询、回前台重读、请求代次、`createAgentAccessRecovery` 撤权停止、会话缓存键包含 `userId`）；
  - **草稿隔离与 `draftEpoch`**：分离 `draft`（用户编辑）、`savedBaseline`（服务端基线）与只读 `previewDraft`（仅视口预览，绝不参与自动保存且必须校验目标为当前节点）；自动保存仅更新对应基线，不覆盖期间的手工修改；若发送后 `draftEpoch` 变化则禁止自动应用；
  - **严格两阶段状态显示**：分开维护「**场景已应用**」与「**本轮对话已结束**」——确认提案后继续追踪同一 `task_key` 直至权威终态（`succeeded`/`failed`/`cancelled`/`interrupted`），续跑期间保持禁用下轮发送防止 409，若续跑产生新提案则重新审核；
  - **一次性版本绑定自动应用**：在「直出应用」模式下，严格绑定本次发送返回的 `(conversationId, turnTaskId, turnTaskKey)`、经同步锁与消费账本使用真实 `agentApi.change(pid, change, 'confirm')`（携带 `change_key/view_version`），任何 409 `preview_changed`、预览变更、重开弹窗恢复的旧提案或非当前节点/非单一 `drama_canvas_design_stage3d` 提案一律转为人工确认，绝不自动重试；
  - **可验证单步撤回**：仅在确认成功后记录最新一步 `{before, after, appliedRevision, changeIdentity}`；点击「撤回此步」先校验当前节点内容仍等于 `after`，通过则携带当前 `revision` 经 `applyOps` 写回 `before` 并同步画布控制器历史，否则明确提示已被后续修改无法直接撤回。

## 4. 验收标准

1. **向后兼容与跨语言数值一致**：不含 `animation` 的既有 `stage3d` 节点与 v25 备份完全兼容（且不写出多余 `animation: null`）；Python 与 TypeScript 在正负半值、近半值（如 `0.0005000000001`）、`700ms × 15fps`、跨越 `±180°` 转身、边界 `±80m` 机位重合外推及三级指纹黄金向量上逐字节一致。
2. **时间轴与 60fps 播放**：支持 0.5~10s 播放、增删拖帧、5 种缓动、10 套动作片段、6 套运镜预设、2 套动画舞台预设；结构不变时仅走原地更新通路不重建几何体，播放中禁用 Gizmo 拖拽、暂停恢复，撤回/重做深拷贝隔离。
3. **离屏 MP4 导出与全链路保护**：`manifest.py` 前置拦截超 50MiB 上传（含分块传输）；`S3DF` 逐帧校验拦截第 2 帧超大炸弹/异尺寸/截断/混合编码/尾随字节；真实媒体服务下验证 `promote_staged` 3 行（视频 1 + 海报与缩略图 2）原子晋升及任一步失败/断连取消后零孤儿；派生 `video` 入多轨时间线可用，写锁受理层堵死 TOCTOU 并发误跑，复制/擦除后生命周期明确，按机位独立判 `is_stale`。
4. **关键帧采样与能力感知自动建链**：`POST /stage3d-render` 支持 `time_ms` 独立 `is_stale` 与时刻空间提示词；自动建链按视频模型能力（支持/不支持 `last_frame`、合法时长）精准建链或明确提示，预检总节点配额、滚动 `revision` 且重试幂等复用节点。
5. **自然语言定制舞台、增量 `patch` 与悬浮 AI 面板**：`drama_canvas_design_stage3d`（及 `build_graph`/`update_nodes`）支持定制初始舞台、显式 `patch`（保 ID 不悬空轨道）、逐轨 32 帧预算校验、同剧 `drama_character_id` 校验与 Gemini 兼容；悬浮面板通过状态机单测覆盖确认后总结/再提案/续跑失败/409 不自动重试/`draftEpoch` 冲突/撤权停止/单步撤回校验，并支持 `AIConfigSelect` 随时切模型。
6. **质量与工程门禁**：后端 `ruff` / `pytest`、前端 `lint` / `build` / `vitest`（含目录自动发现的 Three 零硬编码色扫描与 `noHardcodedColors.test.ts`、dist 模块图有向传递可达性审计证明主入口与 `CanvasPage` 均不可达 `three`/`CanvasStage3DModal`/`Stage3DTimeline`/`Stage3DAgentDock`）、`git diff --check` 全绿，同步更新 `.trellis/spec/backend/drama.md` 与 `README.md`；真实浏览器 GPU 交互走查列为交付后手工验收清单。

## 5. 明确不做（Out of Scope）

- 不支持外部 `.glb` / `.gltf` / `.fbx` / `.bvh` 文件导入。
- 不支持物理布料/刚体碰撞引擎、刀光/火花粒子特效或 3D 音频轨合成。
- 不支持场景道具运动关键帧轨道（首期支持道具初始布景清单与增删改，动画轨道聚焦角色 + 机位）。
- 不新增外部 Video-to-Video 公网视频参考上传链路。
- 不新增数据库 Alembic 迁移（保持 `0094`）或单书备份版本号（保持 `v25`）。
