# 37. 专业摄影控制面板：一键角色三视图与电影灯光控制器（P1）

## Goal

在短剧无限创作画布中补齐专业级角色设定表生成与电影级可视化布光控制能力：支持从角色造型引用节点或普通图片节点一键生成「正/侧/背三视图」与「2×2 多表情设定表」并借助 M2 宫格切图快速拆分为多角度/多表情独立参考节点；提供可视化三灯球面电影布光控制器（`CanvasLightingModal.tsx`），并将结构化布光参数贯穿图像精修工坊（新增 `lighting` 重打光模式）、3D 导演机位台组合重拍、图片节点 `settings`、DAG 过期追踪与跨剧工作流模板复用，形成角色一致性定妆到电影级光影控制的一体化闭环。

## Background & Confirmed Facts

- 既有短剧画布已具备角色造型引用节点（`ref_type="look"`）、M2 宫格切图（`canvas_storyboard.py:slice_grid_image`，当前支持 `2×2`/`3×3`）、M3 图像精修工坊（`CanvasImageStudioModal.tsx`）与 2D 球面 3D 导演机位台（`CanvasDirectorRigModal.tsx`），均统一走 `drama.canvas` 后台任务、作品模型预检、按张预算计费与协作授权链路。
- 数据库当前版本 `APP_SCHEMA = "0092"`、单书备份 `VERSION = 24`；`DramaCanvasNode.settings`、`DramaCanvasResult.params` 与 `DramaCanvasWorkflow.graph` 均为 JSON 列，本次扩展无需新增数据库表或 Alembic 迁移，兼容合法 v1–v24 备份（媒体结果不随单书备份迁移）。
- 源码复核确认的关键架构边界（详见 `research/codebase-survey.md`）：
  1. 派生节点创建与 `settings` 写入必须在 `CanvasHandler.validate_and_claim` 单一受理事务内原子提交（参考 `canvas_video_erase_handler.py:164`），同时对派生任务保护源节点与源历史版本不被删除。
  2. `openai_compat` 中 `gpt-image-1*` 仅支持 `1:1`、且画幅为空时默认请求 `1024×1536` 竖图，故 Relight 必须继承源图实际画幅并在受理前校验“模型 × 参考图 × 画幅”能力。
  3. 设定表切图元数据须绑定具体结果版本（`current_result.params`）而非仅靠节点 `settings`，且无边框白底设定表切图不得执行会移动三等分线的整图自动去边。

## Requirements

### R1. 一键角色三视图与 2×2 多表情设定表生成
1. **入口覆盖**：在画布中的角色造型引用节点（`ref_type="look"`）与普通图片节点（`type="image" && ref_type==null`）提供「三视图 / 设定表」快捷动作（节点图片浮层、右键菜单与右侧详情面板）。场景/道具/分镜引用节点及非图片节点不提供且服务端明确拒绝（400）。
2. **两种设定表规格**：
   - `turnaround_3view`（正/侧/背三视图）：`3×1` 水平三栏等宽构图，默认画幅 `16:9`（支持用户在弹窗内按模型能力切换为 `1:1` 等支持画幅），依次呈现同一角色「正面全身视图」「左侧 90° 侧面全身视图」「背面全身视图」；严格保持五官、发型、体型比例与服饰细节一致，纯中性棚拍背景、人物全身不裁头脚、严禁生成文字标注或外边框。
   - `expression_2x2`（2×2 多表情设定表）：`2×2` 等分四宫格近景/胸像构图，默认画幅 `1:1`，默认四格表情为「开心微笑 / 愤怒凌厉 / 悲伤含泪 / 惊讶微怔」，支持用户自定义 4 个表情标签，严格保持角色身份与发型服饰一致、无文字水印。
3. **参考图自动装配与能力校验（服务端权威）**：
   - 角色造型引用节点：优先携带该造型的当前选定图片；若为非默认造型且自身尚无选定图，自动回退携带同角色默认造型的选定图片；若均无可用图，返回明确 400 提示。
   - 普通图片节点：优先携带节点当前就绪结果图片（支持显式传 `result_id`）；若节点尚无结果但上游已连入就绪图片节点，自动携带首个上游就绪图片；若无任何参考图，返回明确 400 提示。
   - 自动汇集角色名、造型名、造型提示词、短剧风格（`series.style`）与补充说明，组装高一致性设定表提示词；并在受理前按“模型 × 参考图 × 画幅”能力矩阵校验（例如 `gpt-image-1*` 请求 `16:9` 或 `dall-e-3`/`imagen` 带参考图时，受理前直接给出明确可操作提示，前端弹窗同步展示能力提示并允许切换画幅或模型）。
4. **原子受理、元数据绑定与即时任务追踪**：
   - 角色造型引用节点强制派生新普通 `image` 节点并建立 `role="reference"` 连线；普通图片节点默认推荐派生新节点，也允许存为当前节点新版本。
   - 节点派生/更新、`canvas.revision` 递增、`pending` 结果预留与 `Task` 创建在同一受理事务内原子完成；任何后续校验失败（忙碌/预算/模型/插件/维护）全量回滚，零孤儿节点、零部分写入。
   - 设定表元数据（`sheet_type`、`cols`、`rows`、`panel_labels`、`from_node_id`、`from_result_id`、`from_object_id`）冻结写入该次 `DramaCanvasResult.params`（节点 `settings` 仅保存未来默认配置 `grid_cols`/`grid_rows`/`sheet_mode`/`aspect_ratio`），响应同步返回完整 `task` 与最新画布快照，前端立即显式订阅并在短任务提前终结时刷新。

### R2. M2 宫格切图扩展（支持 3×1 三视图、结果版本校验与无偏裁切）
1. 扩展 `CanvasNodeSettings.grid_rows`、`AgentNodeSettings.grid_rows`、`CanvasSplitGridRequest.rows` 与后端 `slice_grid_image`：在保留既有 `2×2` / `3×3` 分镜宫格的基础上，新增支持 `3×1`（合法网格集合为 `(3, 1)`、`(2, 2)`、`(2, 3)`、`(3, 2)`、`(3, 3)`）。
2. `CanvasSplitGridRequest` 新增可选字段：`panel_labels`（最多 9 项，须与 `cols * rows` 匹配）、`result_id`（指定目标图片版本并在写锁内校验归属与就绪状态，防并发切换版本切错图）、`auto_trim_border`（默认 `true` 保持分镜接触表兼容；设定表无边框切图传 `false`）。
3. **无边框设定表零串栏裁切与分辨率告警**：
   - 当 `auto_trim_border=false` 时，严格按原图精确等分坐标切分（`trim_margin_ratio` 允许为 `0.0`），确保无边框白底三视图不会因左右留白被误裁而导致三栏边界偏移或串栏。
   - 当切出的单张参考图宽或高低于推荐阈值（`256px`）时，响应返回可读质量告警 `warnings`（保留硬下限避免切出无效微图）。
4. **基于当前结果的一键切图入口**：
   - 卡片底部与右键菜单仅依据 `current_result.params` 中该版本自身的 `sheet_type`/`cols`/`rows`/`panel_labels` 展示「拆分为 3 张参考图」或「拆分为 4 张表情图」（回切普通旧图或新任务失败留旧图时不会误展示，切回旧版设定表时自动恢复该版本的自定义表情标签），默认以 `spawn_videos=false`、`auto_trim_border=false` 切分为独立参考图片节点并装入分组框；原有 `2×2`/`3×3` 分镜宫格展开（`spawn_videos=true`）行为不变。

### R3. 可视化电影布光控制器（`CanvasLightingModal.tsx`）
1. 新增独立电影布光弹窗 `CanvasLightingModal.tsx` 及可复用交互组件 `CanvasLightingControls.tsx`，提供交互式 2D 球面布光盘（SVG 极坐标舞台）：
   - 支持直接环绕中心角色拖拽 **主光（Key）**、**补光（Fill）**、**轮廓光（Rim）** 三个光源圆点，实时调整各自方位角（`azimuth: -180°..+180°`）与俯仰高度（`elevation: -30°..+85°`），舞台同步渲染方向光束与冷暖光晕，且拖拽与数值滑块双向同步。
   - 支持单灯开关（校验至少启用 1 盏光强 `> 0` 的光源）、光强（`0–100%`）、色温（`2700K–8000K`，含实时色标与中文描述）与可选电影色纸滤片（`none / warm_amber / cool_blue / cyan / magenta / red / emerald`）。
   - 支持调节明暗光比（`1:1` / `2:1` / `4:1` / `8:1` / `16:1`）与主体身份锁定开关（`keep_subject`）。
2. 内置 5 套一键电影经典布光预设（**伦勃朗光** `rembrandt`、**蝴蝶光** `butterfly`、**赛博双色霓虹** `cyber_neon`、**黄金时刻逆光** `golden_hour`、**低调悬疑** `low_key`），拖动任一参数后自动转为 `custom`。
3. 实时展示中文摄影布光摘要（如「右侧 60° 高位暖橙主光 3200K + 左侧后方冷蓝轮廓光 7500K · 光比 4:1」）。

### R4. 布光接入图像精修工坊、机位组合、节点 `settings`、过期追踪与工作流模板复用
1. **图像编辑工坊新增 `lighting` 模式（Relight）与画幅继承**：
   - 扩展 `ImageEditMode`（后端 `canvas_schemas.py`、`ai/providers/base.py`、`canvas_handler.py` 与前端 `types.ts`）新增 `"lighting"`；`CanvasImageEditRequest` 增加结构化 `lighting` 字段（`mode="lighting"` 必填；`mode="camera_angle"` 可选；其他模式传非空 `lighting` 返回 422）。
   - **Relight 画幅保真**：省略 `aspect_ratio` 时，服务端按所选源图片的真实像素比例自动推断标准画幅（`1:1`/`16:9`/`9:16`/`4:3`/`3:4`）并冻结到任务参数，绝不回退默认竖图 `1024×1536`；若源图属非标准比例或当前模型不支持该画幅，受理前明确拒绝并引导用户显式选择可用画幅或更换模型。
   - 在 `CanvasImageStudioModal.tsx` 新增「电影布光（Relight）」标签页，与独立 `CanvasLightingModal.tsx` 共用 `CanvasLightingControls`；节点浮层、右键菜单与详情面板均提供快捷「布光」入口。
2. **与 3D 导演机位台（`camera_angle`）组合**：
   - `mode="camera_angle"` 支持可选携带 `lighting`，服务端将机位调度提示词与布光提示词无缝组合；`CanvasDirectorRigModal.tsx` 提供可折叠「叠加电影布光」开关（自动带入节点已保存的 `settings.lighting`）。
3. **节点 `settings`、普通生图注入与双源过期追踪**：
   - `CanvasNodeSettings`（及 `AgentNodeSettings`）为 `image` 节点新增可选 `lighting`（其他节点类型拒绝）；`CanvasLightingModal.tsx` 对普通图片节点同时支持「仅保存布光参数到节点」与「发起重打光任务（在同一受理事务中同步写回目标节点 `settings.lighting`）」，`NodeDetailsPanel.tsx` 展示布光摘要及编辑/清除按钮。
   - 普通 `image` 节点存在 `settings.lighting` 时，`canvas_run.py` 生图与 `GET /inputs` 预览自动附加布光提示词（保留主体提示词非空守卫）。
   - **完整过期追踪**：`canvas_fingerprint.py` 将 `"lighting"` 纳入 `_STALE_RELEVANT_SETTINGS`（覆盖普通 `generated` 结果），同时为 `lighting` / `camera_angle+lighting` / `character_sheet` 产出的 `edited` 结果记录专门依赖指纹，使修改节点布光参数或替换上游源参考图后准确触发 `is_stale` 且刚完成瞬间绝不误报过期。
4. **跨剧工作流模板、撤销重做、三方冲突安全与备份往返**：
   - 统一封装深拷贝工具覆盖 `model.ts`、`history.ts`（含 `undoOps`/`redoOps`）、`layout.ts`（含剪贴板捕获、粘贴、`extractWorkflowGraph`、`buildWorkflowInsertOps`）与 `controller.ts`（含请求在途与返回快照的三方合并 `reconcileServerCanvas`，不静默覆盖并发 `settings` 编辑）。
   - 智能体 `AgentNodeSettings` 与 `drama_canvas_apply_workflow` 完整兼容 `lighting` / `sheet_mode` / `grid_rows=1`；内置工作流预设（`workflowPresets.ts`）新增 1 套「角色定妆与电影布光流」。

## Non-Functional & Security Constraints

- **原子性与源素材忙碌保护**：`start_image_edit` 与 `start_character_sheet` 遵循中央锁序（锁外预检 → `CanvasHandler.validate_and_claim` 单事务原子写入派生节点/`settings`/`revision`/`pending result`/`Task`）；派生编辑任务运行/排队期间禁止删除源节点与被冻结的源历史结果（409 `canvas_node_busy`），终态或取消后自动释放；任务重试复用原目标节点不重复派生。
- **权限、计费与协作安全**：三视图与重打光需 `content.edit` + `ai.use`，走既有模型预检、协作者授权围栏、按张预算与用量入账；切图与保存布光需 `content.edit`；只读查看者隐藏写/生图入口且后端返回 403/404；跨剧/跨项目与停用插件统一拦截。
- **主题配色守卫、快捷键隔离与包体积**：所有颜色与 `kelvinToColor()` 集中定义在 `frontend/src/theme/palette.ts`，零豁免通过 `noHardcodedColors.test.ts`；新增弹窗在 `CanvasPage.tsx` 与 `CanvasGraph.tsx` 两层均阻断画布快捷键并在提交期间锁定关闭；保留在画布懒加载 chunk 内。
- **文档同步**：交付完成后须同步 `.trellis/spec/backend/drama.md`、`README.md` 与 `TODOS.md`。

## Out of Scope

- 不新增数据库表或 Alembic 迁移，不引入 WebGL/Three.js 3D 渲染引擎（属于 #39）。
- 不新增独立于现有图片提供方之外的专有 Relight 协议（复用全站已配置的 OpenAI 兼容 / Gemini 图片模型）。
- 不新增 #38 的智能体时间线/导出/资产入库新工具（仅确保既有智能体工具兼容新 `settings` 字段）。

## Acceptance Criteria

- [ ] **一键三视图/多表情与无偏切图（自动化合同）**：角色默认造型引用节点生成 `turnaround_3view`（`3×1`）携带默认造型图，非默认造型无图回退默认造型图，无图或场景/道具引用返回 400；完成后一键切图读取 `current_result.params` 并校验 `result_id`，以 `spawn_videos=false`、`auto_trim_border=false` 对白底无边框三视图实现零串栏切分并产出 3 张独立参考图；`expression_2x2` 支持自定义 4 表情标签生成与历史切换后准确恢复标签；过低分辨率切片返回明确 `warnings`。
- [ ] **原子受理、并发安全与源素材保护（自动化合同）**：`new_version` 与 `new_node` 在忙碌、预算不足、模型实例变化（409）或插件停用失败时，目标节点 `settings`、`revision` 与画布节点数完全不变；并发双请求（L1/L2）不会产生出图与保存参数错配；派生任务运行期间删除源节点或源历史返回 409 `canvas_node_busy`，终态/取消后释放；失败重试复用原目标节点不重复派生；短任务在响应处理前终结时前端仍能立即刷新不卡 `pending`。
- [ ] **电影布光、Relight 画幅保真、机位组合与提供方合同（自动化合同）**：5 套布光预设与“左侧冷蓝轮廓光 + 右侧暖橙主光”映射准确；Relight 省略画幅时按源图真实像素比例继承（横图不被请求成 `1024×1536` 竖图）；`camera_angle + lighting` 组合提示词正确；真实 provider 适配器合同测试覆盖 `gpt-image-1` 方形成功/非方形拒绝、Gemini 原生多画幅参考图与 `_verify_ratio` 拒绝。
- [ ] **节点 `settings`、双源过期追踪、深拷贝、工作流与备份（自动化合同）**：图片节点支持 `ops` 保存/修改/清除 `settings.lighting`（非图片节点拒绝）；普通生图自动注入布光，修改布光或上游源图对 `generated` 与 `edited`（Relight/设定表）均准确触发 `is_stale` 且刚完成不误报；撤销/重做、剪贴板、在途编辑三方合并（`reconcileServerCanvas`）、个人工作流保存/插入（含智能体 `drama_canvas_apply_workflow`）与 v24 单书备份往返完整无损且剥离 `ai_config_id`。
- [ ] **真实浏览器交互与真实成图验收（人工/环境依赖项，分别如实记录）**：
  - 本机浏览器在浅/暗双主题下验证三灯 SVG 拖拽与滑块双向同步、两层快捷键阻断、提交期关闭锁定、查看者入口隐藏与撤权隔离；
  - 若环境配有真实支持参考图的图片模型，实测「角色默认造型图 → 一键三视图 → 切分 3 张独立参考图（全身完整、服饰五官一致、无串栏）」与「首帧图 → 左侧冷蓝轮廓光 + 右侧暖橙主光 Relight（人物身份与原构图一致、光影方向准确）」；若当前环境未配置真实外部图片模型，必须在 `TODOS.md` 中明确标注仅完成自动化合同与浏览器交互验证、真实模型成图效果待实测，不得以纯提示词测试替代真实成图验收。
- [ ] **质量门禁**：后端 `ruff check .` 与受影响 + 全量 `pytest` 全绿；前端 `npm run lint`、`npm run build`、`npm test`（含 `noHardcodedColors.test.ts`）全绿。
