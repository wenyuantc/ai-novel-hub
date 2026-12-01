# PRD：画布便签节点与音视频帧级审片批注（#36）

## Goal

为短剧无限创作画布补齐两项高频协作与创作辅助能力：
1. **自由便签节点（`note`）**：在画布上记录导演笔记、场次说明、修改清单与参考备忘，支持标题、Markdown 备注、语义底色与分组归属，明确与 AI 生成 DAG 解耦；
2. **音视频帧级与多锚点审片批注（`drama_canvas_comments`）**：支持审片者与创作者在画布坐标、图片局部锚点、视频毫秒时间码及音频时间码处打点评论、嵌套回复与标记「已解决」，并通过顶栏未解决计数与审片抽屉一键定位到目标节点与对应视频帧。

## Background & Confirmed Facts

- 对应待办：[TODOS.md](../../../TODOS.md) 第 36 项「画布便签节点与音视频帧级审片批注（P1）」。
- 既有底座：短剧画布已具备 `text`/`script`/`image`/`audio`/`video` 5 类节点、分组框（6 语义色）、12 种批量 `ops`（含乐观锁 `revision` 与 409 重放）、会话级撤销重做、工作流模板、项目智能体 7 个白名单工具，以及迁移 `0089` / 单书备份 v22。
- 权限与协作先例：作品正文协作批注（第 28 项）确立了「仅作品作者与已接受协作者可见、查看者可参与批注与回复、非成员（含管理员与已撤权用户）统一 404 隔离、删号匿名化历史署名、内容严格隔离 AI 上下文与导出」的既有契约。
- 工程约束：前端禁止硬编码颜色（仅 `frontend/src/theme/palette.ts` 为白名单），`@xyflow/react` 必须保持在懒加载 chunk，新增与项目相关的数据库表必须通过单书备份反射测试与迁移升降级守护，且完成实现后须同步更新根目录 `README.md`、`.trellis/spec/backend/drama.md` 与 `TODOS.md`。

## Requirements

### R1：`note` 便签节点（结构、交互与 DAG 隔离）
1. **数据类型与字段**：
   - 节点类型 `NodeType` 新增 `"note"`，复用于 `drama_canvas_nodes`（扩展 `ck_drama_canvas_nodes_type` 约束）与 `ops`（`add_node`、`update_node`、`delete_node`）。
   - 正文复用 `DramaCanvasNode.text` 存储 Markdown 备注（最长 20,000 字）。
   - `DramaCanvasNode.settings` 对 `note` 仅允许 `title`（最多 100 字，自动去控制字符与首尾空白，可空）与 `color`（6 种语义底色：`default | blue | green | amber | purple | rose`，新建默认 `amber`）；其他 5 类节点严禁写入这两个字段。
   - 不允许设置 `ref_type`/`ref_id`，不允许产生 `DramaCanvasResult` 记录。
2. **DAG 与 AI 严格隔离**：
   - 前后端统一禁止 `note` 作为任何连线的起点或终点（含同步更新共享测试表 `connectionCases.json`），`NoteCanvasNode` 不渲染输入/输出端口且不可连线。
   - 禁止对 `note` 发起 AI 生成、输入预览、上传媒体、抽帧、图像编辑、视频擦除、回写存回或设置当前结果（服务端显式返回 400）。
   - `note` 永不标记 `is_stale`，也不影响任何上下游节点的过期状态。
   - 分组整组运行、多选批量运行与智能体 `drama_canvas_run_nodes` 自动跳过组内 `note` 节点；显式指定运行 `note` 节点时明确拒绝。
3. **编辑、排版、撤销与分组**：
   - 支持在画布顶栏（`+ 便签`）、空白处右键菜单、快捷新建菜单中创建便签节点。
   - 画布内便签卡片支持：标题展示与编辑、Markdown 安全预览（纯 React JSX 渲染，零 `dangerouslySetInnerHTML`，链接仅放行 `http(s)://`）、双击或点击编辑按钮切入源码编辑、6 语义底色切换、拖拽移动、调整尺寸与节点复制。
   - 右侧详情面板选中便签时展示专用便签编辑视图（不请求 `/results` 与 `/inputs`）。
   - 完整接入 `Ctrl/Cmd+Z` 撤销/重做、409 冲突重放、分组归属（`group_id`、打组、拖组跟随、移出分组）、个人工作流模板及小地图缩略展示（亮暗双主题适配）。
   - 自动排版保留未分组自由便签原位，仅对组内便签随其所属分组协同排布。

### R2：音视频帧级与多锚点审片批注（独立表 `drama_canvas_comments`）
1. **独立数据模型与锚点形态**：
   - 新增独立数据库表 `drama_canvas_comments`（迁移 `0090`），批注生命周期独立于画布结构修订号（增删回复解决批注不递增 `DramaCanvas.revision`）。
   - 支持 5 种审片定位类型（`target_type`）：
     - `canvas`：画布自由坐标打点（`node_id = NULL`，必填画布流坐标 `anchor_x, anchor_y`）；
     - `image`：图片节点/图片灯箱局部锚点（必填 `node_id` 与归一化坐标 `anchor_x, anchor_y ∈ [0, 1]`，可选关联当前 `result_id`）；
     - `video`：视频节点/视频灯箱毫秒时间码打点（必填 `node_id` 与 `timecode_ms ∈ [0, 3_600_000]`，可选叠加画面归一化坐标 `anchor_x, anchor_y ∈ [0, 1]`，可选关联当前 `result_id`）；
     - `audio`：音频节点毫秒时间码打点（必填 `node_id` 与 `timecode_ms ∈ [0, 3_600_000]`，可选关联当前 `result_id`）；
     - `node`：通用节点级审片批注（必填 `node_id`，无坐标/时间码）。
   - 节点类型与 `target_type` 服务端强校验：`image` 仅限图片节点、`video` 仅限视频节点、`audio` 仅限音频节点、`canvas` 必须无 `node_id`；`result_id` 若提供必须属于该 `node_id`。
   - **嵌套回复**：支持对顶层批注（`parent_id IS NULL`）发表多条回复（`parent_id = root_id`，两层清晰线程结构，禁止自引用、跨画布回复或对子回复再套娃），保留发言顺序与时间。
   - **幂等保护与上限**：支持可选客户端 `operation_id` 防止弱网重复提交；单条批注正文 1–2000 字（清洗控制字符并去首尾空白）；单画布批注总数上限 1000 条（防 DoS）。
2. **状态流转**：
   - 顶层批注支持标记「已解决（`resolved = true`）」与「重新打开（`resolved = false`）」，记录 `resolved_by_name` 与 `resolved_at`。
   - 删除关联的媒体版本（`DramaCanvasResult`）时通过 `result_id ON DELETE SET NULL` 保留审片批注历史，前端在原版本已被替换或删除时给出非阻塞提示（如「关联媒体版本已更新」），仍允许按当前媒体和时间码定位。
3. **前端审片与精准定位体验**：
   - **画布顶栏与审片抽屉**：顶栏常驻「审片批注」入口并显示未解决计数徽标（查看者亦可见）；点击展开审片抽屉（兼容 375px 窄屏），支持按状态（全部 / 未解决 / 已解决）与类型（全部 / 画布 / 图片 / 视频 / 音频 / 节点）筛选、查看线程与嵌套回复、发表回复、标记已解决/重开或删除。
   - **画布图钉层与坐标打点**：通过 ReactFlow `ViewportPortal` 渲染画布坐标图钉（跟随平移缩放、不干扰节点拖拽）；支持开启「画布打点」模式点击任意坐标发表评论；从抽屉点击画布坐标批注平滑居中聚焦至 `(anchor_x, anchor_y)` 并高亮图钉。
   - **图片灯箱局部打点**：升级图片高清灯箱为「左侧图片与锚点叠加层 + 右侧图片批注面板」，支持在缩放任意比例下点击图片精准落点（归一化 `[0, 1]`），图钉与批注列表双向联动；从抽屉点击图片批注自动聚焦画布节点、打开灯箱并高亮该锚点。
   - **视频审片灯箱与帧级时间码定位**：为视频节点（含分镜引用节点）提供独立视频审片灯箱：
     - 原生 `<video>` 播放器支持播放/暂停、`MM:SS.d` 精确时间码显示、`±40ms` / `±100ms` 步进微调与进度条拖拽；
     - 进度条上可视化标记全部视频批注时间点（区分未解决与已解决配色），点击标记直接跳转对应帧；
     - 点击「在当前帧批注」或点击视频画面（自动暂停并同步采集画面归一化坐标与当前毫秒时间码 `timecode_ms`）发起评论；
     - 从审片抽屉点击视频批注（例如 `00:02.4`）时，自动平移缩放聚焦画布视频节点、打开视频审片灯箱，并在元数据就绪后精确暂停定位到 `2400ms` 对应帧。
   - **音频时间码批注入口**：音频节点与详情面板支持读取当前播放毫秒位置添加时间码批注，点击抽屉中音频批注聚焦节点并定位至目标时间码试听。

### R3：作品协作权限契约、身份生命周期与数据隔离
1. **权限矩阵**（服务端每次读写均经 `project_access.resolve_access` 在事务内实时复验，写操作持有项目写屏障）：
   - `owner`（作品作者）：查看、发起批注、回复、标记已解决/重新打开、删除任意批注。
   - `accepted editor`（协作编辑者）：查看、发起批注、回复、标记已解决/重新打开、删除本人发表的批注。
   - `accepted viewer`（协作查看者 / 审片者）：查看、发起批注、回复；禁止标记已解决/重开（403）与删除批注（403）；同时保持画布结构（含便签增改删）只读（403）。
   - 非作品成员（包括未接受邀请者、已撤权协作者、陌生人及非成员管理员）：统一返回 **404**，绝不暴露画布或批注内容。
   - `drama` 插件停用时由插件守卫统一返回 **403 `plugin_disabled`**。
2. **撤权与删号**：
   - 撤权后，原协作者对批注列表与写接口实时返回 404；其在撤权前发表的历史批注保留快照署名供现有成员查阅。
   - 管理员删除用户账号前，`admin_service` 同事务将 `drama_canvas_comments` 中该用户的 `author_name` 与 `resolved_by_name` 匿名化为 `"已注销用户"` 并清空 `operation_id`，外键 `author_id`/`resolved_by_id` 经 `ON DELETE SET NULL` 置空。
3. **AI 与导出严格隔离**：
   - 便签内容与审片批注内容严禁进入任何画布 AI 生成提示词、上游输入预览或时间线成片导出。

### R4：单书备份 v23、级联清理与数据库迁移 `0090`
1. **单书备份升版至 v23（`APP_SCHEMA = "0090"`）**：
   - 便签节点随 `drama_canvas_nodes` 原样导出导入并校验 `settings`；
   - `drama_canvas_comments` 登记进入 `CANVAS_TRANSFER_RULES`（排在 `drama_canvas_results` 之后），随核心数据完整保留顶层批注、嵌套回复树、坐标/时间码锚点、署名快照、解决状态与时间戳；
   - `result_id`、`author_id`、`resolved_by_id`、`operation_id` 在单书备份中显式 `exclude`（符合媒体结果不跨书迁移与用户隔离契约，且通过 `test_project_transfer.py` 全部反射测试）；`canvas_id`/`node_id`/`parent_id`（`deferred`）完整重映射并保持原 `updated_at`；
   - 导出并发快照守卫 `canvas_backup_state` 纳入批注状态指纹，防止导出期间并发修改批注产生不一致备份；
   - 兼容导入 v1–v22 合法旧备份（自动补空 `drama_canvas_comments = []`）；拒绝 `version < 23` 的旧备份夹带非空 `drama_canvas_comments` 或 `type == "note"` 节点（400）。
2. **级联清理**：
   - 删除节点：清理该节点关联的所有批注及回复，不影响画布自由坐标批注及其他节点批注；
   - 删除画布 / 删除短剧 / 彻底删除作品（回收站 purge）：级联彻底清理关联的所有 `drama_canvas_comments`。
3. **迁移 `0090` 与 SQLite 快照恢复**：
   - 兼容 SQLite 与 PostgreSQL，SQLite 改约束使用 `_sqlite_fk_guard()`；
   - `downgrade()` 实施有损保护（存在 `note` 节点或批注记录时拒绝降级回 `0089`）；
   - 同步更新 `sqlite_restore.py` 对版本 `0090` 的表与列完整性校验。

## Non-Functional & Security Constraints

- **XSS 防护**：便签 Markdown 渲染严禁 `dangerouslySetInnerHTML`，原始 HTML 一律转义文本，外链仅允许 `http://` 与 `https://`；批注正文纯文本渲染（`white-space: pre-wrap`）。
- **主题与色彩守卫**：零硬编码色值，全部便签 6 语义底色、小地图 `note` 节点色、批注图钉与时间轴标记色统一集中定义于 `frontend/src/theme/palette.ts` 并覆盖亮/暗双主题，`noHardcodedColors.test.ts` 必须通过。
- **响应式与性能**：375px 移动端无横向溢出，抽屉宽度 `min(480px, 100vw)`，审片灯箱使用 `useModalWidth` 并在窄屏切单列；`@xyflow/react` 严格隔离在画布懒加载 chunk 内，视频审片灯箱按需 `React.lazy` 分包。
- **文档同步**：交付完成同一轮同步更新 `README.md`、`.trellis/spec/backend/drama.md`、`.trellis/spec/backend/project-transfer.md` 与 `TODOS.md`。

## Out of Scope

- 不实现 WebSocket 多人实时光标/实时推送批注（留待第 44 项）；批注通过接口请求与显式/切页刷新保持一致。
- 不将画布审片批注接入全站 `notifications` 通知铃铛（对齐第 28 项，不改动 `notifications.kind` 约束）。
- 不支持批注内上传图片附件或视频涂鸦画笔（首版聚焦坐标点、时间码点与文本讨论）。
- 不为普通便签节点开放 AI 生成、连线端口或入轨时间线。

## Acceptance Criteria

1. **端到端审片闭环（验收示例）**：
   - 审片者（`viewer`）打开共享短剧画布，打开某视频节点审片灯箱，定位至 `00:02.4`（`2400ms`）添加批注「镜头推进过快」；
   - 导演（`owner` 或 `editor`）在顶栏看到未解决批注计数 +1，打开审片抽屉点击该批注，画布自动平移缩放聚焦该视频节点、打开视频审片灯箱并精确暂停在 `00:02.4` 帧；
   - 导演发表嵌套回复、修改运镜提示词重跑后将该批注标记为「已解决」，未解决计数归零。
2. **便签全链路闭环**：
   - 创建 `note` 便签节点，设置标题、Markdown 正文（含标题/列表/代码块/合法链接及 XSS 载荷测试）与语义底色，归入分组框并拖动分组跟随移动；
   - `Ctrl/Cmd+Z` 可撤销/重做便签编辑与配色切换，409 冲突重放不丢便签；
   - 尝试将 `note` 连入/连出任意节点、尝试运行 `note` 或对含 `note` 的分组执行整组运行（含智能体工具）均满足隔离契约（连线拒绝、单跑拒绝、整组自动跳过、零 `is_stale` 传播）。
3. **权限、撤权、删号与级联**：
   - `viewer` 可看可评可回复但改不了画布/解决/删除（403）；撤权后所有批注读写立即返回 404；非成员管理员与陌生人返回 404；
   - 删号后该用户历史批注保留且署名变为 `"已注销用户"`；
   - 删节点、删画布、删剧、彻删作品均正确级联清理 `drama_canvas_comments`，删媒体结果时保留批注且 `result_id` 置空。
4. **迁移与单书备份 v23**：
   - Alembic `0089 <-> 0090` 升降级与有损保护测试、SQLite 原生快照恢复校验均通过；
   - 含便签节点与多锚点/嵌套回复/已解决批注的项目导出 v23 → 导入新书 → 再次导出逐表一致，且旧版 v22/v21/v20/v19 兼容及旧版夹带拦截测试全过。
5. **质量门禁**：
   - 后端 `uv run ruff check .` 与受影响全套 pytest（及迁移/备份/协作回归）全绿；
   - 前端 `npm run lint && npm run build && npm test`（含 `noHardcodedColors.test.ts` 与 chunk 隔离检查）全绿；
   - `README.md`、`.trellis/spec/backend/drama.md`、`TODOS.md` 同步完成。
