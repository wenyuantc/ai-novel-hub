# 轻量 WebGL 3D 导演台节点（3D-BOX 空间布景与人体骨骼摆姿）

## Goal

在短剧无限创作画布中新增轻量 WebGL 3D 导演台节点（`stage3d`），补齐现有 M3 2D 球面导演机位（[CanvasDirectorRigModal.tsx](frontend/src/plugins/drama/canvas/CanvasDirectorRigModal.tsx)）无法控制 3D 空间建模、多角色相对站位、身高差、前后景深透视与人体关节摆姿的短板。

创作者可在画布中按需打开独立懒加载的 3D 导演台编辑器，快速搭建 3D-BOX 空间布景、摆放多个人体素模并绑定剧内角色、套用动作预设或微调单关节角度、切换多机位与画幅裁切框，一键离屏渲染素模着色图（Clay）或深度图（Depth）作为下游 `image` / `video` 节点的空间构图参考输入，从而稳定控制多角色互动镜头的人物左右站位、前后景深与透视关系。

来源需求：[TODOS.md](TODOS.md#L448-L459) 第 39 项（P2）。

## Confirmed Architecture & Constraints

- **数据层与迁移**：[canvas_models.py](backend/app/plugins/drama/canvas_models.py#L25-L32) 中 `DramaCanvasNode.type` 与 `DramaCanvasResult.source` 存在数据库级 `CHECK` 约束，`DramaCanvasResult` 声明 `sqlite_autoincrement=True`（line 158）；当前最新迁移为 `0093_drama_canvas_model_preferences.py`。需新增迁移 `0094_drama_canvas_stage3d.py` 扩展 `type` 包含 `'stage3d'`、`source` 包含 `'rendered'`：SQLite 重建 `drama_canvas_results` 须参照 [0089_drama_canvas_libtv_parity.py](backend/alembic/versions/0089_drama_canvas_libtv_parity.py#L75-L78) 显式传入 `table_kwargs={"sqlite_autoincrement": True}`，并用 `_sqlite_fk_guard()` 与 PostgreSQL `ACCESS EXCLUSIVE` 防有损降级守卫保护；在 [sqlite_restore.py](backend/app/services/backups/sqlite_restore.py) 中增加 `revision >= 94` 对命名 CHECK 枚举的双向一致性校验。
- **单书备份**：当前备份格式为 `ainovel.project` `VERSION = 24`、`APP_SCHEMA = "0092"`（[exporter.py](backend/app/services/project_transfer/exporter.py#L37-L39)）。需升级至 `VERSION = 25`、`APP_SCHEMA = "0094"`，在 [importer.py](backend/app/services/project_transfer/importer.py#L718-L775) 增加原始版本前置拦截（`v < 25` 拒绝夹带 `stage3d` 节点与 `source='rendered'` 结果）及 `v24 -> v25` 迁移步骤，在 [canvas_transfer.py](backend/app/plugins/drama/canvas_transfer.py) 仅于 `remap_node_settings` 单次重映射 `DramaCharacter.id`（媒体结果仍排除单书备份）。
- **媒体与上传护栏**：图片上传经 [manifest.py](backend/app/plugins/drama/manifest.py#L49-L54) 声明 multipart 上限、由 [media/service.py](backend/app/media/service.py) 经两阶段暂存（`staged=True` 锁外传输 + 最终业务写锁事务内 `promote_staged` 原子晋升）落地，写入 `media_objects` 与 `drama_canvas_results`（受动态配额 `max_results_per_node` 约束）；删除节点/画布/剧时由 [canvas.py](backend/app/plugins/drama/services/canvas.py#L268-L309) `discard_result_media` 自动标记清理。
- **前端构建隔离与主题守卫**：[vite.config.ts](frontend/vite.config.ts#L27-L49) 采用 Vite 8 / rolldown，重型弹窗通过 `React.lazy` 且仅在打开时条件挂载（参见 [CanvasPage.tsx](frontend/src/plugins/drama/canvas/CanvasPage.tsx#L2845)）；[noHardcodedColors.test.ts](frontend/src/theme/noHardcodedColors.test.ts) 禁止除 [palette.ts](frontend/src/theme/palette.ts) 外硬编码 CSS 颜色，另针对 Three.js 增加源码颜色字面量静态守卫覆盖 `0x...` / 颜色名 / `setRGB()`。
- **协作权限与审片**：读需 `content.read`，编辑与渲染保存需 `content.edit`（viewer 只读可预览 3D 舞台但不可保存/出图）；审片批注 `target_type="node"` 天然支持 `stage3d` 节点，派生出的 `image` 节点继续支持局部坐标审片批注。

## Functional Requirements

### R1. 前端轻量 WebGL 3D 引擎与严格懒加载分包
- 引入 `three`（及 `@types/three`）构建轻量 WebGL 3D 舞台。
- 3D 引擎、编辑器弹窗及所有 `three` 导入严格隔离在独立懒加载 chunk（`React.lazy(() => import('./stage3d/CanvasStage3DModal'))`）中，且仅在用户打开 3D 导演台时条件挂载；访问主站、普通小说页及未打开 3D 编辑器的短剧画布时，零加载 `three` 代码、不污染主包与画布首屏静态依赖图。
- 3D 舞台全部渲染配色（天空/背景、地板与网格、选中高亮、角色 8 色板、道具材质、机位视锥线、Gizmo 辅助色）统一托管于 [palette.ts](frontend/src/theme/palette.ts)，兼容亮色/暗色主题切换，严格通过 [noHardcodedColors.test.ts](frontend/src/theme/noHardcodedColors.test.ts) 与 Three.js 专属零硬编码色测试。
- 兼容 React 18 `StrictMode`（[main.tsx](frontend/src/main.tsx#L10)）双重挂载；WebGL 上下文缺失或丢失（`webglcontextlost`）时展示友好降级提示不崩溃；弹窗关闭或组件卸载时幂等释放 `WebGLRenderer`、Controls、RAF、监听器、几何体、材质与离屏临时资源，并取消未完成的异步导出回调。

### R2. `stage3d` 画布节点类型与全生态兼容
- 扩展画布节点类型新增 `stage3d`（中文标签「3D 导演台」），在工具栏、右键菜单、快捷创建、节点卡片、右侧详情面板、小地图（[CanvasMiniMap.tsx](frontend/src/plugins/drama/canvas/CanvasMiniMap.tsx)）完整接入。
- 紧凑场景描述 JSON 持久化于 `DramaCanvasNode.settings.stage3d`（含场景版本、角色素模列表与骨骼姿态、基础场景道具列表、命名机位列表、激活机位 ID、是否向提示词注入空间语义开关等），服务端以严格 Pydantic Schema 校验数值有限性、范围与数量上限（拒绝布尔数字、NaN/Inf、超限数组）。
- 完整兼容 `POST /canvases/{cid}/ops` 批量更新、本地 `Ctrl/Cmd+Z` 撤销/重做（全链路深拷贝 `settings.stage3d` 防止历史串改）、409 冲突重放、编辑器基线冲突保护（打开弹窗捕获场景基线，防止远端同步后静默覆盖他人布景）、复制/粘贴、分组归属、跨剧工作流模板（经 [layout.ts](frontend/src/plugins/drama/canvas/layout.ts#L630) `extractWorkflowGraph` 与后端模板保存剥离单剧专属 `character_id`，保留角色显示名、色板、身高、姿态与道具）与单书备份 `v25` 往返迁移（重映射同剧 `DramaCharacter.id`，原角色已删或跨剧时安全清零/拦截）。
- 节点卡片展示最近一次渲染缩略图（未渲染时显示 3D 舞台摘要：角色数、道具数、机位数、当前机位）与「打开 3D 导演台」主操作；打开 3D 编辑器弹窗时在 `CanvasPage` 与 `CanvasGraph` 双层屏蔽画布快捷键。
- `stage3d` 节点不可作为 AI 直接生成目标（显式 `/run` 返回 400），整组运行、多选运行与拓扑运行自动跳过 `stage3d`；允许作为上游图像输出源（`output_kind == "image"`）连出至 `image`（`default` / `reference`）和 `video`（`default` / `reference` / `first_frame` / `last_frame`），不允许连入任何上游边，同步更新 [connectionCases.json](frontend/src/plugins/drama/canvas/connectionCases.json)。

### R3. 3D-BOX 空间布景编辑器
- **人体素模管理**：支持添加、复制、删除、重命名多个人体素模（上限 12 个），支持绑定当前短剧的 `DramaCharacter`（数据源经 `GET /series/{sid}/canvas-sources` 补齐 `characters` 列表，取消绑定保留自定义名称）。
- **程序化关节人偶与区分标识**：采用零外部 `.glb` 模型依赖的 Three.js 程序化层级关节人偶（骨盆根、躯干/胸、颈/头含清晰正面朝向五官标识、左右肩/肘/手、左右髋/膝/脚），支持身高缩放（`0.60–1.40` 倍）与 8 档预设语义区分色（`cobalt` / `vermilion` / `emerald` / `amber` / `violet` / `teal` / `rose` / `slate`，全部映射至 `palette.ts`），舞台视口叠加清晰名称浮标（离屏出图时默认不烧录杂乱 UI 浮标，保持画面干净）。
- **手持互动道具挂点**：支持为角色的左手/右手挂接轻量几何影视道具（`none` / `sword` 长剑 / `spear` 长枪法杖 / `dagger` 短刀 / `pistol` 手枪 / `shield` 盾牌 / `fan` 折扇 / `cup` 杯盏），随对应手部骨骼同步运动。
- **基础几何场景道具（3D-BOX）**：支持添加、复制、删除、调整基础几何道具（上限 48 个），内置类型涵盖：地面平台（`floor`）、墙体（`wall`）、柱子（`pillar`）、桌子（`table`）、椅子（`chair`）、门框（`doorway`）、窗框（`window`）、台阶（`stairs`）及通用方块（`box`）。
- **交互操控与网格吸附**：提供轨道视角操作（Orbit 旋转/平移/缩放）、物体点击选中、基于 Three.js `TransformControls` 的平移（`W`）/旋转（`E`）/缩放（`R`）Gizmo，支持开关网格吸附（平移步进 `0.25m`、旋转步进 `15°`）与编辑器内独立局部撤销/重置。

### R4. 人体素模骨骼摆姿控制
- 内置至少 8 套常用影视动作预设，一键套用并支持左右镜像：
  - 站立（`idle`）、行走（`walk`）、奔跑（`run`）、格斗对峙（`combat_stance`）、挥剑劈砍（`sword_slash`）、防御格挡（`guard`）、坐谈（`sit_talk`）、回眸（`look_back`）。
- 支持单关节精确角度滑块调节，完整覆盖：头部（俯仰/左右转）、躯干（前倾/扭转）、左右肩（俯仰/外展/旋转三自由度）、左右肘（屈曲）、左右髋（俯仰/外展）、左右膝（屈曲），附合理人体解剖学角度限位及一键复位站姿。

### R5. 虚拟多机位、离屏双通道出图与双模式落盘
- **虚拟多机位管理**：支持创建、重命名、复制、删除、切换多个命名机位（上限 12 个），内置常见影视机位一键模板（全景、中景、正反打 A/B、越肩拍、低仰拍、高俯拍），每个机位保存三维相机位置、目标注视点、等效全画幅焦段（`16mm–200mm`，实时换算垂直 FOV）与画幅比例（`16:9` / `9:16` / `1:1`）。
- **画幅裁切框与机位预览**：支持在「导演自由视角」与「当前机位取景视角」间切换；自由视角可直观看到各命名机位的 3D 视锥与机位标记并直接拖拽调整，机位取景视角实时叠加精确的 `16:9` / `9:16` / `1:1` 电影遮幅裁切框与三分构图辅助线。
- **离屏双通道渲染**：渲染前若存在未保存布景改动须先落盘保存，锁定权威场景基线后以目标机位焦段与画幅裁切框离屏渲染两类构图参考图：
  - **素模着色图（`clay`）**：清晰三点软光 + 语义区分色素模 + 场景道具轮廓与地面阴影，直观表达人物站位、朝向、姿态、手持道具与景深遮挡关系；
  - **深度图（`depth`）**：基于相机观察空间沿光轴的自适应近远裁剪线性灰度深度通道（近亮远暗、背景远黑、空场景与相机后方物体安全回退），强化空间层次与景深透视。
- **双模式落盘（决策 1 = A）**：
  - **保存到本 `stage3d` 节点历史（默认）**：写入 `DramaCanvasResult(kind="image", source="rendered")` 并设为当前结果（不递增 `canvas.revision`），保留完整历史切换与删除保护，`stage3d` 直接连向下游 `image` / `video` 节点；
  - **派生为独立 `image` 节点（含一键多机位批量派生）**：支持将当前机位或勾选的多个命名机位分别离屏渲染并原子创建独立 `image` 节点（写入 `source="rendered"` 结果并从 `stage3d` 牵出 `reference` 连线），使同一 3D 舞台同时并行驱动多个不同机位的下游分镜生图节点。
  - **派生机位参考节点运行语义**：当前结果为 `source="rendered"` 的派生 `image` 节点作为「3D 机位固定构图参考快照」，整组/多选/智能体拓扑运行自动跳过（直接向其右侧下游 `image` / `video` 节点提供参考输入，不误读父舞台其他机位结果或覆盖自身构图）；显式单节点 `/run` 明确返回引导性 400（提示在其右侧新建下游节点生成成图，或使用图像编辑工坊/重打光/回到上游 3D 导演台重渲该机位）。
- **机位级独立过期追踪**：渲染结果 `params` 记录服务端权威 `camera_id`、`camera_name`、`channel`、`focal_mm`、`aspect_ratio`、`scene_fingerprint`、`spatial_summary`。修改 3D 舞台布景或对应机位后，`stage3d` 节点及其对应机位的派生 `image` 节点与下游已生成节点自动通过 [canvas_fingerprint.py](backend/app/plugins/drama/services/canvas_fingerprint.py) 标记 `is_stale=True`；仅修改机位 A 而不影响舞台公共布景与机位 B 时，机位 B 派生节点及其下游保持有效不误标过期。

### R6. 下游空间构图提示词注入（决策 2 = A）
- 离屏渲染时由 3D 引擎按目标机位视角投影（与出图共用同一相机矩阵与可见性规则）自动计算紧凑结构化空间语义摘要写入结果 `params`（画面内可见角色的左右/前景中景后景位置、色块标识、绑定剧内角色名、当前动作与手持道具、机位等效焦段与俯仰视角、通道类型 `clay` / `depth`）。
- 下游 `image` / `video` 节点经 [canvas_run.py](backend/app/plugins/drama/services/canvas_run.py) `assemble_inputs` 组装输入时，根据确定的空间注入开关优先级（`image` 节点自身 `settings.inject_spatial_prompt` 覆盖 > 来源 `stage3d` 节点 `settings.stage3d.inject_spatial_prompt` > 渲染快照 `params.inject_spatial_prompt` > 默认 `true`）决定是否注入结构化空间构图引导词，并同步将最终生效的空间提示词纳入 `compute_input_fingerprint` 过期追踪与右侧「输入预览」。创作者可在 `stage3d` 节点或派生 `image` 节点详情中随时切换该开关（支持 `ops` 持久化与撤销/重做）。

### R7. AI 导演与工作流模板联动（决策 3 = A）
- [agent_tools.py](backend/app/plugins/drama/agent_tools.py) 全面兼容 `stage3d`，并保持面向 LLM 的工具参数模型与数据库个人工作流内部模型的分层解耦：
  - `drama_canvas_get` 仅输出紧凑摘要（角色数量与绑定名列表、道具数、机位名列表、当前渲染状态），不展开海量骨骼角度，保持 `<= 7200` 字符预算；
  - `drama_canvas_build_graph` 仅向 LLM 暴露轻量字符串枚举预设（`stage3d_preset`，符合 Gemini SDK Schema 且零 `_id` 保留键冲突）；`drama_canvas_apply_workflow` 对个人已保存工作流中的完整 `stage3d` 场景绕过 `AgentNodeSettings`、经内部严格模型校验后无损实例化为画布节点；
  - `drama_canvas_run_nodes` 自动跳过 `stage3d` 节点与 `source="rendered"` 派生机位参考节点。
- 分别新增内置工作流预设：前端 [workflowPresets.ts](frontend/src/plugins/drama/canvas/workflowPresets.ts)（现有 5 套 → 新增第 6 套 `preset-stage3d-director`「3D 空间导演构图流」），后端 [agent_tools.py](backend/app/plugins/drama/agent_tools.py#L88) `_BUILTIN_WORKFLOWS`（现有 4 套 → 新增第 5 套 `stage3d_director_shot` 并更新 `preset_id` Literal）。

## Out of Scope

- 不引入外部 `.glb` / `.gltf` / `.fbx` 模型导入、纹理贴图材质库、物理引擎碰撞或 3D 关键帧动画导出视频。
- 不对接本地 ComfyUI / ControlNet 专有 Depth 预处理器端点（继续复用项目现有的多模态图片/视频模型驱动管线）。
- 本期不让项目智能体通过工具直接编写三维坐标与单关节骨骼旋转角度。
- 不将 3D 实时渲染画布直接嵌入 React Flow 节点卡片内部（画布卡片仅显示静态渲染缩略图与摘要，避免百节点画布触发浏览器 WebGL Context 数量上限）。

## Acceptance Criteria

- [ ] **懒加载隔离**：执行 `cd frontend && npm run build` 后，检查产物静态 `import` 依赖图，入口 chunk 与普通画布 `CanvasPage` chunk 均零静态/传递引用 `three`；真实浏览器打开普通画布时不发起 3D chunk 请求，仅点击打开 3D 导演台时条件挂载并加载独立 3D chunk。
- [ ] **空间布景、角色绑定与并发保护**：在画布新建 `stage3d` 节点并打开 3D 导演台，摆放一高一矮两个角色素模（分别绑定剧内 `DramaCharacter` 并配置不同语义色、身高缩放及手持长剑），添加墙体/地面/柱子/台阶等几何道具，使用平移/旋转/缩放 Gizmo 与网格吸附调整位置，保存后刷新、执行撤销/重做、409 重放及远端同步后的编辑器基线冲突保护均无损正确。
- [ ] **骨骼摆姿控制**：对角色套用「格斗对峙」「挥剑劈砍」等动作预设与左右镜像，并微调单关节（含肩部俯仰/外展/旋转三自由度、头部、躯干、肘、髋、膝）角度，3D 视图实时生效并正确持久化。
- [ ] **多机位与双通道离屏渲染**：保存「越肩机位」与「低仰拍机位」（设置 16mm–200mm 焦段与 16:9 / 9:16 / 1:1 画幅裁切框），分别渲染素模着色图（Clay）与线性深度图（Depth，真实浏览器验证 PNG 尺寸与非全黑/全白像素层次）；支持保存到本节点历史与一键批量派生独立 `image` 节点，且派生节点不被整组/智能体运行误重绘。
- [ ] **下游参考图、空间提示词注入与机位级过期追踪**：将 `stage3d` 或派生 `image` 节点连入下游 `image` / `video` 节点，在「输入预览」中可见参考图与空间构图提示词；在 `stage3d` 或派生节点切换注入开关后输入预览与下游 `is_stale` 指纹即时同步；仅修改机位 A 时不误标机位 B 派生节点过期。
- [ ] **权限、备份、工作流、迁移与质量门禁**：viewer 仅可只读浏览 3D 舞台不可修改/保存/出图；跨剧工作流模板往返（含智能体应用个人复杂 3D 模板）自动剥离 `character_id` 并无损还原姿态道具；单书备份 `v25` 往返正确单次重映射同剧 `DramaCharacter.id`（含新旧 ID 数值交叠用例）且拒绝 `v1–v24` 旧版夹带 `stage3d`/`rendered`；迁移 `0094` 在 SQLite 保留 `drama_canvas_results` 的 `AUTOINCREMENT` 高水位且双库非空拒绝降级；前后端 lint、type-check、build、主题与 Three.js 零硬编码色测试、后端全量受影响测试（含全部历史版本断言、迁移与快照恢复）及真实浏览器生命周期/渲染走查全部通过。
