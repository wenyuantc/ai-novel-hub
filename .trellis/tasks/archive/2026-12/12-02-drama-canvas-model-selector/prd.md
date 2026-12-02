# PRD：短剧画布顶部多类型模型动态切换

## 1. 目标与用户价值

当前短剧无限创作画布中，大多数节点运行、批量/分组执行、宫格分镜生成以及各类图像精修/摄影/视频擦除弹窗在未单独绑定节点模型时，全部默认回退到账号或作者的默认模型。创作者在同一画布中希望按需切换不同模型（例如在多套文生图、图生视频、TTS 配音或文本脚本模型间对比或切换）时，不得不逐个打开节点详情修改或频繁修改全局默认配置。

本需求在短剧画布顶部工具栏新增**文本模型、图片模型、视频模型、音频 / 配音**四类模型的快捷选择条，并按「画布 + 操作账号」持久化保存，使创作者可在画布顶部动态切换模型并立即作用于后续创建的所有对应任务，同时保留单节点特例覆盖能力。

## 2. 已确认的产品决策与边界

1. **展示模型类型（4 类）**：展示画布实际使用的 4 类模型——`文本模型`（`text`）、`图片模型`（`image`）、`视频模型`（`video`）、`音频 / 配音`（`audio`）。不展示画布无调用场景的 `向量模型`（`embedding`）。
2. **持久化方式**：后端按 `(canvas_id, user_id)` 持久化（新增 `drama_canvas_model_preferences` 表与 `GET/PATCH /api/v1/plugins/drama/canvases/{cid}/models`），对齐分集工作台的 `EpisodeModelSettings` 机制：多端同步、协作者各自独立、携带 `expected_instances` 实例校验防误扣费、不纳入单书备份。
3. **生效优先级**：`节点/弹窗单独指定` > `画布顶部模型` > `账号默认 / 作者授权默认模型`。
   - 未单独绑定 `node.settings.ai_config_id` 的节点与工坊/宫格弹窗，动态跟随画布顶部对应类型的模型选择；切换顶部模型后下次发起任务立即生效。
   - 通过画布顶部模型发起的宫格生图、图像精修、角色三视图等任务，**不**把画布顶部模型写死进新建/源节点的 `settings.ai_config_id`，确保后续再次切换顶部模型仍可动态生效。
   - 单节点在右侧「节点详情」或弹窗内显式选择的模型仍优先于画布顶部模型；清空单节点绑定后自动回退到画布顶部模型。

## 3. 功能需求

### R1. 后端画布模型偏好存储与接口

- **R1.1 数据表与迁移 `0093`**：新增 `drama_canvas_model_preferences` 表（`canvas_id` PK+FK `drama_canvases.id CASCADE`、`user_id` PK+FK `users.id CASCADE`、`text_config_id` / `image_config_id` / `video_config_id` / `audio_config_id` 可空 FK `ai_configs.id SET NULL` 及索引）。支持安全可逆降级（存在非空偏好时拒绝有损降级；PostgreSQL 先取 `ACCESS EXCLUSIVE` 锁）。
- **R1.2 读写接口与并发安全**：
  - `GET /api/v1/plugins/drama/canvases/{cid}/models`：返回 `{text, image, video, audio, instances}`，`Cache-Control: private, no-store`，通过 `EditorUser` 核验跨标签页身份头（不匹配返回 409）。若原保存配置已被改类，读出时自动投影为 `null`。
  - `PATCH /api/v1/plugins/drama/canvases/{cid}/models`：需 `content.edit` 权限与作品写锁、账号配置读锁；支持按字段部分更新（显式 `null` 清空该项，省略字段保留）；校验配置归属本人（否则 404）、`model_type` 匹配（否则 400）、`expected_instances` 实例一致（复用数值 ID 或被替换返回 409 `drama_model_changed`）；四项全空时删除偏好行。
- **R1.3 备份与恢复边界**：
  - `MANIFEST.not_exported` 登记 `drama_canvas_model_preferences`，单书备份排除私人模型偏好（保持单书格式 v24 不变）。
  - `sqlite_restore.py` 按迁移版本 `>= 93` 校验快照中的 `drama_canvas_model_preferences` 表与 6 个必备列。

### R2. 后端画布任务受理与输入预览联动

- **R2.1 输入预览（`GET /canvases/{cid}/nodes/{nid}/inputs`）**：当 `access.can_use_ai` 且查询参数 `ai_config_id` 与节点 `settings.ai_config_id` 均为空时，回退读取当前用户在该画布的对应类型偏好模型，用于计算 `max_reference_images` 与裁剪预览；查看者与无 AI 权限者不读偏好。
- **R2.2 节点运行（`POST /canvases/{cid}/nodes/{nid}/run`）**：当请求体省略 `ai_config_id` 且节点自身未绑定 `ai_config_id` 时，回退读取画布偏好；显式传入 `ai_config_id: <id>` 时用指定配置；显式传入 `ai_config_id: null` 时走系统/作者默认模型（防止多端未同步时静默切模）；所有路径仍走 `expected_config_instance_key` 实例校验与原有预算/协作授权预检。
- **R2.3 宫格分镜生成（`POST /canvases/{cid}/nodes/{nid}/generate-grid`）**：当请求体未指定 `ai_config_id` 时，新建宫格图片节点不写死 `settings.ai_config_id`，`auto_run=True` 时走画布图片模型偏好并核验 `expected_config_instance_key`。
- **R2.4 图像编辑与角色三视图（`/edit-image`、`/character-sheet`）**：
  - 显式传 `ai_config_id: <id>`：保持原行为，使用并写入节点/派生节点 `settings.ai_config_id`。
  - 显式传 `ai_config_id: null`（用户在弹窗未单独指定或清空单节点绑定）：不写入派生节点 `settings.ai_config_id`，`new_version` 清除原节点绑定，本次执行回退读取画布图片模型偏好（无则默认）并核验 `expected_config_instance_key`。
  - 省略 `ai_config_id`：若节点有绑定则继承，否则不污染 `new_node_settings`，执行回退读取画布图片模型偏好（无则默认）。

### R3. 前端画布顶部模型条 UI（位置对应需求图二）

- **R3.1 位置与权限**：在 `CanvasPage.tsx` 顶部工具栏内（`返回短剧 / 画布名 / 保存状态 / 节点数` 信息区与 `+ 文本 / + 剧本分镜 / + 图片 / + 音频 / + 视频 ...` 操作区之间的顶部区域；宽屏紧贴信息区右侧或独立紧凑条、窄屏自动折行），仅当 `access.canEdit && access.canUseAI` 时展示。
- **R3.2 四类选择器与交互**：
  - 并列展示 4 类：`文本模型`、`图片模型`、`视频模型`、`音频 / 配音`（复用 `MODEL_TYPE_LABELS`）。
  - 每项支持搜索选择、清空切回默认（`allowClear`），下拉选项展示配置名、厂商、模型名及默认标记；`popupMatchSelectWidth={false}` 避免截断。
  - 留空占位文案区分本人默认（`默认：配置名`）、作者授权回退（`作者默认` + Tooltip 提示费用归属）与未配置提示（引导前往 `/settings/ai`）。
  - 提供保存中轻提示、一键「刷新模型」按钮（同步刷新全局 `aiConfigs` 与画布偏好）与新标签打开 `/settings/ai` 的「模型配置」快捷按钮。
  - 若某类已保存偏好与当前配置目录不匹配或 `instance_key` 失配，自动重试同步一次；仍无法确认时该槽位显示警告与「重新读取 / 清除」操作，并阻止误用该类型发起任务。
- **R3.3 视觉与主题约束**：样式全部写在 `canvas.css`，严禁硬编码颜色值，完全使用主题 CSS 变量并适配响应式断点。

### R4. 前端画布全链路模型联动

- **R4.1 节点运行与批量/整组/过期/智能体运行**：`executeNodeRun` 按 `节点绑定 > 画布偏好 > 默认` 解析有效模型及 `expected_config_instance_key`；若节点无独立绑定且画布对应类型偏好处于加载/保存/不可确认状态，给出清晰轻提示并阻止静默回退默认模型。
- **R4.2 宫格分镜生成**：`handleGenerateGrid` 不再写死默认图片模型，改为读取画布图片模型偏好与实例校验（未确认时拦截提示），且不把画布模型静态写死到新建宫格节点。
- **R4.3 四大图片弹窗联动**：`CanvasImageStudioModal`、`CanvasDirectorRigModal`、`CanvasLightingModal`、`CanvasCharacterSheetModal` 及其共用 `CanvasImageModelPicker` 感知当前画布图片模型：
  - 节点未单独绑定时，选择器占位明确显示 `跟随画布模型：xxx（model）`，且前端模型能力矩阵预检（参考图/蒙版/画幅）按画布图片模型实时计算。
  - 发起任务时携带有效模型的 `expected_config_instance_key`；未手动改选时保持 `ai_config_id: null` 以避免固化到节点。
- **R4.4 视频擦除弹窗联动**：`CanvasVideoEraseModal` 在 `external_api` 自动选择服务时，按 `节点绑定 > 画布视频模型（若为 openai_compat） > 默认配置 > 首个配置` 排序。
- **R4.5 右侧节点详情联动**：`NodeDetailsPanel` 的输入预览请求传入有效模型 ID（`node.settings.ai_config_id ?? canvasModelConfigId`）并在顶部模型切换时自动刷新；单节点模型选择器在留空时占位显示 `跟随画布模型：xxx` 或 `跟随作品/账号默认模型`。

## 4. 验收标准

- **AC1（顶部展示与持久化）**：有编辑与 AI 权限的用户打开短剧画布，可在顶部工具栏看到 `文本模型`、`图片模型`、`视频模型`、`音频 / 配音` 4 个选择器；切换任意几类模型后刷新页面或跨设备重新打开仍保持已选模型；不同画布、不同协作者之间选择互不干扰；只读查看者不展示模型条且无法调用 `PATCH`。
- **AC2（动态切换创建任务）**：未单独设置节点模型的 `text`/`script`/`image`/`video`/`audio` 节点、分组/多选批量运行、脚本节点 2×2/3×3 宫格生图、图像精修/3D 机位/电影灯光/角色三视图弹窗、视频擦除外部 API，在切换顶部对应模型后立即使用新模型创建任务，且派生的宫格/精修/三视图节点在再次切换顶部模型后仍能动态跟随。
- **AC3（优先级与覆盖）**：若某节点在「节点详情」或弹窗内显式指定了模型，运行该节点时仍优先使用节点指定模型；清空该节点绑定后自动跟随画布顶部模型；清空画布顶部模型后回退账号/作者默认模型。
- **AC4（安全与异常边界）**：配置删除、改类、数值 ID 复用（`instance_key` 变更）、跨标签页切号（409）、偏好保存中或未确认状态下不会静默切换计费账号或误发给错误模型；单书备份不包含 `drama_canvas_model_preferences`；整库 SQLite 快照校验与 Alembic `0092 <-> 0093` 升降级（含非空拒绝降级）均通过。
- **AC5（回归与门禁）**：新增后端单元测试/迁移测试与前端单元测试全部通过；既有短剧画布前后端测试、单书备份反射测试、`noHardcodedColors.test.ts`、前端 lint/build 全部通过。

## 5. 不在范围内（Out of Scope）

- 不在画布顶部加入「向量模型（`embedding`）」选择（短剧画布无调用场景）。
- 不修改右侧「AI 导演」独立对话面板的模型选择器（其已有独立 `AIConfigSelect`）。
- 不修改单书导出格式版本（维持 v24），不迁移个人模型偏好至单书 JSON。
- 不改变「剧级/分集工作台」原有 `EpisodeModelSettings` 行为。
