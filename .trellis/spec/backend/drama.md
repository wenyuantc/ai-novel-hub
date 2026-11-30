# 短剧剧本与分镜

## 适用范围

内置插件 `drama` 将作品章节改编为可编辑的剧本、角色造型、场景、道具和分镜。管理员在全站启用插件后，作品内的「改编 → 短剧」入口可用。停用保留业务数据，备份与作品生命周期继续处理这些数据。

## 接口与存储

接口统一位于 `/api/v1/plugins/drama`。作品可以有多部剧，资产属于剧，集通过关联表选用资产。数据库迁移为 `0083`。

| 操作 | 接口或字段 |
| --- | --- |
| 建剧和建集 | `POST /projects/{pid}/series`、`POST /series/{sid}/episodes` |
| 原文快照 | `chapter_ids` 指定同书连续章节，按章节顺序复制正文。手填 `source_text` 可以覆盖初始快照。删除章节将来源 ID 置空，保留原标题和正文 |
| 剧级与集级素材库 | `GET /series/{sid}/assets`、`GET /episodes/{eid}/assets`，响应包含 `characters[].looks`、`scenes`、`props` |
| 整集分镜排序 | `PUT /episodes/{eid}/shots/order`，提交 `{revision, shot_ids}`，包含本集每条分镜且各出现一次 |
| 任务受理 | `POST /episodes/{eid}/tasks`，剧级素材提示词也可用 `POST /series/{sid}/tasks`。使用核心任务详情、流与取消接口 |
| 文档导出 | `GET /episodes/{eid}/export?format=md\|docx&parts=script,shots`，可单选一部分。按当前顺序渲染数据库已保存的内容，沿用作品导出权限 |
| 跨实例备份 | 单书格式 v21（schema `0088`）登记 18 张表（含 5 张画布表：画布、分组、节点、连线、文本结果），导入时重映射章、小说角色、世界观地点、剧集、素材、分镜及画布分组与节点引用 |

## 行为约定

- 每部作品最多 20 部剧，每部剧最多 200 集。每集最多 20 个连续来源章节、6 万字原文、200 条分镜。镜头时长 2 至 30 秒。
- 小说角色优先按姓名匹配，其次按别名。小说地点只匹配本书地点类型的条目。存在歧义时保留未关联状态。小说设定仅提供初值，后续修改短剧资产独立保存。
- 每个角色至少一套造型，恰好一套默认。分镜可以引用同剧造型、场景、道具。同一剧的多个集可复用资产。
- `drama.rewrite` 返回剧本，实时发布生成文本。`drama.extract` 合并资产，`drama.storyboard` 替换当集分镜，`drama.prompts` 按目标写入图片或视频提示词。结构化输出先解析、校验，并核对模型返回的引用。
- 受理和执行沿用作品授权与模型绑定，任务调用进入用量统计。写入在终态事务内完成。若期间有人修改相关内容，任务返回 `applied: false` 和草稿，界面显示差异风险后允许明确采纳。提交草稿时再次核对修订号和归属。
- 分批任务的断点绑定输入材料，重试沿用原模型和权限。成功重试仅提交一次最终结果。运行中取消后，保留原剧本、素材和分镜。

## 错误与边界

| 条件 | 契约 |
| --- | --- |
| 插件停用 | 框架返回 403 和 `plugin_disabled` |
| 无权访问作品、试图选其他作品的章节 | 隐藏资源，拒绝请求 |
| 保存旧修订、顺序基于旧集版本 | 409，保留本地编辑，重新读取后由用户选择 |
| 章节不连续、排序漏项或重复、分镜引用其他剧的资产 | 拒绝整笔变更 |
| 删除关联的小说设定 | 保留短剧资产并解除关联 |
| 作品回收、恢复、彻底删除 | 回收时停止作品访问，恢复可读，彻底删除时外键级联清除短剧资料 |

## 示例与常见错误

选择第二、三章建集后修改第三章，建集时复制的原文仍然可以复查。两个编辑者同时改同一条镜头，第二次保存须显示冲突。以浏览器显示的集序号代替数据库 ID、直接按传入资产 ID 写入或在流式生成期间逐段覆盖正式剧本，都会破坏以上契约。

## 回归入口

`test_drama_workflow.py` 走正式 HTTP、后台执行和 SSE；`test_drama_task_guards.py` 验证协作授权、取消、并发修改与断点；`test_drama_transfer.py` 验证迁移、备份重映射与级联；`test_drama_episodes.py`、`test_drama_assets.py` 和 `test_drama_prompts.py` 分别覆盖手动编辑、设定关联和模型输出校验。前端插件目录保留路由、章节选择、素材及分镜的回归用例。

## 素材库的角色造型图片

数据库版本 `0084` 为素材保存图片历史。在剧或集的任务入口提交 `{"kind":"drama.image","targets":[{"type":"look","id":7}]}`，支持 `look`／`scene`／`prop`，一次最多 30 个不重复目标。受理时核对图片模型、协作授权和总张数预算。同一素材的生成任务互斥。服务端先用已保存的图片提示词；留空时，用允许发给模型的素材描述和短剧风格组装输入。非默认造型可复用该角色默认造型的选定图，实际图片字节作为参考图随请求发送。

- 每项素材保留最多 10 条图片历史。成功生成的第一张图自动选定，后续结果可在历史中选用。单目标失败保留可读原因，批量继续其余目标；取消不再发送后续目标，并释放未发布的媒体资源。造型、场景使用 16:9，道具使用 1:1。
- 素材库列表携带默认展示图与历史计数，缩略图通过作品媒体接口读取。打开历史时再调用 `GET /assets/look/{id}/images`。选图使用 `PATCH /asset-images/{id}` 和 `{"is_selected":true}`，删除使用同一路径的 DELETE。删除当前选定图后选用剩余可用版本。
- 图片及缩略图的归属是本作品的 `drama` 插件。查看者可看图，生成、选用和删除仍需相应权限；停用后媒体读取被拒。单书备份仅保留造型资料和提示词。整库恢复图片需要同一时间点的数据库与媒体存储。
- 通用图片接口为 `/assets/{owner_type}/{owner_id}/images`，上传 POST `/upload`，小说带入 POST `/from-novel`。角色和场景分别复制关联小说角色、地点的缩略图；道具无关联来源时明确拒绝。上传文件头校验与 10MB 限制复用核心媒体服务；框架在 multipart 解析前执行清单上传上限。
- 回归入口为 `test_drama_look_image_workflow.py`、`test_drama_image_task.py`、`test_drama_look_images.py` 和 `test_drama_image_lifecycle.py`。断言包括参考图属于相同角色、历史结果与原图对应、用量入账、预算不足不发送，以及清理原图和缩略图。

## 剧集工作台模型选择

工作台首行显示文本、图片和视频三类选择。数据库迁移 `0085` 按账号和剧集存储偏好。作品协作者各自保存个人配置，单书迁移排除私人偏好。删除配置时对应引用置空。

- `GET /episodes/{eid}/models` 返回本人的 `{text, image, video, instances}`。前三项为个人配置 ID 或 `null`，`instances` 对应配置实例 UUID。PATCH 可单独更新任一字段；显式 `null` 清除该项，其他项保留。新页面同时提交 `expected_instances`，两类请求均支持核对页面账号的身份头。
- 配置属于其他账号或不存在返回 404，错误模型类型返回 400。查看者不能修改。协作者借用作者的默认模型沿用作品授权与任务受理逻辑。
- 改写、提取、拆分镜、生成图片或视频提示词均使用文本选择；实际素材生图、分镜视频分别使用图片和视频选择。新页面任务携带 `ai_config_id` 和 `expected_config_instance_key`，受理预检和锁内绑定核验原实例，删除后复用整数 ID 返回 409 `drama_model_changed`。选择仍在加载或保存时应等待确认；旧客户端省略实例字段的格式保持兼容。

## 场景：图片、分镜视频与成片

### 1. 范围与触发

`0086` 新增 `drama_shot_videos`、`drama_exports`，不改已导出的文字表。图片、视频、导出与个人模型偏好表整表排除单书迁移；整库恢复需要数据库和媒体文件配对。有视频或成片记录时禁止有损降级至 `0085`。

### 2. 接口与签名

| 操作 | 契约 |
| --- | --- |
| 参考预览 | `GET /shots/{id}/references?ai_config_id=...` → `{references, missing, dropped, prompt, max_reference_images}` |
| 生成视频 | `POST /episodes/{eid}/tasks`，`{kind:"drama.video", shot_ids:[...], ai_config_id?, expected_config_instance_key?}` → 202 `TaskOut` |
| 读取版本 | `GET /shots/{id}/videos`、`GET /episodes/{eid}/videos` |
| 选用／删除版本 | `PATCH /shot-videos/{id}`，`{is_selected:true}`；同路径 DELETE |
| 导出成片 | 相同任务入口，`{kind:"drama.merge", shot_ids:[...]}`，不含模型配置 |
| 读取／删除成片 | `GET /episodes/{eid}/exports`、`DELETE /exports/{id}` |

`references.resolve(db, shot, *, max_images)` 同时用于预览与生成受理。参考顺序为场景、造型（默认在前）、道具，去重后按模型上限截断。缺图与被丢弃条目分别返回，不能隐式替换为其他造型。`@名称` 最长匹配，`·`／`・`／`•` 等价；已编号的提示词再次处理保持不变。短角色名不能匹配长角色名前缀；长角色缺图也不能回退成另一个短角色。

参考预览本身只需 `content.read`。不能使用 AI 的查看者和管理员代管读取完整素材参考，`max_reference_images=null` 表示未按任何模型裁剪；此路径忽略模型 ID，不查询私人配置或个人偏好，前端不能宣称已取得实际发送上限。生成者的预览继续绑定其选用模型和能力。素材图片上传、选用或删除时须提升工作台刷新键，重新读取已挂载的视频参考预览，同时保留分镜编辑器的未保存草稿。

### 3. 数据与执行契约

- 视频版本状态为 `pending/generating/ready/failed/cancelled`；`params` 冻结提示词、模型、时长、画幅、参考 UUID 和资产图 ID。每镜最多 10 版，数据库部分唯一索引保证至多一版选定，第一版成功自动选用。
- 一次最多 30 镜，受理事务同时预留版本、外部台账并按总秒数预算预检。运行最多 3 路，单条失败继续其余；页面从业务记录刷新逐条进度。`drama.episode:{eid}:video` 与文字任务互不占键。
- `resume_after_interrupt=True` 沿原台账继续等候。显式重试原任务复用台账，已提交或成功项不得重提；单镜重新生成则创建新版本。实际出站沿核心外部任务配置指纹、授权和预算围栏，视频用量按原付费人结算一次。
- 视频海报保存独立图片 UUID，前端 `MediaVideo` 传 `posterObjectId`；不能误用视频的派生 `poster` 地址。取消通知未结束台账并收尾版本，父级删除同时清理已发布对象、海报预留和台账结果。
- 成片受理冻结版本及文件顺序，`resource_key=drama.episode:{eid}:merge`，全局 `serial_key=drama.merge`。输入总大小最多 2GiB；从原存储读取到临时目录，FFmpeg 归一化尺寸／帧率／音轨后转 H.264＋AAC，输出存回媒体服务，临时目录始终清理。
- 成片使用 `content.edit`，不依赖任何 AI 模型。处理器 `non_ai_admission=True` 与原协作邀请、服务端 `_local_media.project_owner_id` 共同绑定执行；这些内部字段不允许客户端提交。发布文件后须 `flush` 最终业务状态，再通过中央终态门禁，与任务成功同事务。
- 插件 handler 的 `scope_out(task)` 向通用 `TaskOut.plugin_scope` 投影剧／集 ID；前端按该作用域恢复本人活动任务。核心不得读取短剧专有字段。合成轮询 `TaskOut`，生成任务继续使用受控流。

### 4. 验证与错误矩阵

| 条件 | 行为 |
| --- | --- |
| 外部模型审核失败／单镜失败 | 该版本 failed 并保存安全原因，其余镜头继续，可单独新建版本 |
| 参考图过多／缺图 | 预览列明截断和缺图；实际发送使用同一份解析结果 |
| 查看者制作、跨作品引用、预算不足 | 受理前拒绝，不部分预留或出站 |
| 提交中丢失厂商回执 | 显示结果未知，不自动重发扣费 |
| 未完成视频／活动导出引用该视频 | 删除返回 409；先取消任务，终态导出不永久阻止删旧版 |
| 导出缺选定版本／无 FFmpeg | 明确拒绝；处理失败保存原因并清临时文件 |
| 损坏成片引用指向素材图或分镜视频 | 校验 owner、project、kind、root、plugin 与 `source=drama_export` 后拒绝误删 |
| 删除父级／替换整集分镜时有活动媒体任务 | 返回冲突；终态资料可按所属范围清理，别的集和独立成片保留 |
| 插件停用／恢复 | 媒体普通地址不可访问／原文件重新可读 |

### 5. 正常、基本与异常示例

正常：5 镜有 1 镜失败，另外 4 镜 ready；单独重试后得到新版本。选用新版本并按第 5、1、3 镜导出，成片使用此次受理的三版快照。基本：已有手工视频版本的编辑者无模型也可导出。异常：其他作品的媒体 UUID、被替换的模型实例或损坏的成片引用须拒绝。

### 6. 必需测试

`test_drama_asset_media.py` 覆盖三类图片、批量失败与预算；`test_drama_videos.py` 覆盖原台账续等不重提、运行取消、协作计费与 Range；`test_drama_media_exports.py` 覆盖真实时长和顺序像素、无模型编辑者、S3、清理；`test_drama_media_integration.py` 覆盖迁移形状、原生恢复、单书往返、模型 ID 复用和父级生命周期；`test_drama_media_review.py` 覆盖长短名、活动成片输入保护和损坏媒体引用。

### 7. 易错与正确方式

错误：前端临时拼参考图、用任务历史推导视频版本、重启后重新 submit、合成强行借一个文本模型。正确：服务端统一解析并冻结参考图；独立持久版本关联外部任务收据，原收据继续查询；本地合成按编辑权限和原执行身份受理。

## 场景：无限创作画布

### 1. 范围与触发

数据库迁移 `0087` 新增 4 张表：`drama_canvases`、`drama_canvas_nodes`（UUID 主键，带 `use_alter=True` 的 `current_result_id` 指向结果表）、`drama_canvas_edges`、`drama_canvas_results`（含 `duration_ms`、`poster_object_id`、`job_id`、`task_id`）。数据库迁移 `0088` 新增 2 张表与 1 列：`drama_canvas_groups`（画布分组框，UUID 主键，6 种主题语义色 CHECK、正宽高 CHECK）、`drama_canvas_nodes.group_id`（可空外键 `ON DELETE SET NULL`，节点保持绝对坐标以便 `canvas_run.py` 按 `(y, x, node_id)` 稳定排序）及 `drama_canvas_workflows`（个人跨剧工作流模板，账号级归属 `owner_id -> users.id`）。有画布数据时禁止有损降级至 `0086`，有分组或工作流模板数据时禁止有损降级至 `0087`。单剧最多 10 张画布，单画布最多 300 个节点、50 个分组框，单节点最多 10 条历史结果，单账号最多 100 个个人工作流模板。

### 2. 接口与签名

前缀 `/api/v1/plugins/drama`，读需 `content.read`，结构改动/上传/复制/存回需 `content.edit`，生成需 `ai.use`。

| 操作 | 契约 |
| --- | --- |
| 画布增改删 | `GET/POST /series/{sid}/canvases`、`PATCH/DELETE /canvases/{cid}`、`GET /canvases/{cid}` |
| 批量结构写入 | `POST /canvases/{cid}/ops`，`{revision, ops:[...]}`（10 种 op：`add_group`/`update_group`/`delete_group`/`add_node`/`update_node`/`delete_node`/`add_edge`/`delete_edge`/`set_viewport`/`set_current_result`），单事务执行成功则 `revision + 1`；过期返回 409 `code="stale_revision"` 并附带服务端完整 `canvas` 快照 |
| 剧内素材源 | `GET /series/{sid}/canvas-sources` → `{looks, scenes, props, shots}`（同剧实时选定图/视频） |
| 输入预览与生成 | `GET /canvases/{cid}/nodes/{nid}/inputs?ai_config_id=...`；`POST /canvases/{cid}/nodes/{nid}/run` → 202 `TaskOut`（`kind="drama.canvas"`） |
| 历史结果与媒体 | `GET /canvases/{cid}/nodes/{nid}/results`、`DELETE /canvas-results/{id}`、`POST /canvases/{cid}/nodes/{nid}/upload`（图片 ≤10MB、视频 ≤200MB） |
| 复制与存回 | `POST /canvases/{cid}/nodes/{nid}/duplicate`（媒体独立复制）；`POST /canvases/{cid}/nodes/{nid}/promote`（图片→造型/场景/道具新图，视频→分镜新版本，`is_selected=False` 不自动选定） |
| 个人工作流模板 | `GET/POST /canvas-workflows`、`PATCH/DELETE /canvas-workflows/{wid}`（严格按 `owner_id == user.id` 隔离，他人返回 404；停用插件返回 403；单模板上限 100 节点 / 300 连线 / 20 分组，保存前剥离 `ai_config_id` 并以 `validate_connection` 校验无环与合法连线） |

### 3. 数据与执行契约

- **连线规则（DAG）**：前后端共享 `frontend/src/plugins/drama/canvas/connectionCases.json`（22 条用例）验证一致。禁止自连、重复边、成环、连入引用节点；`text`（及 `ref_type="shot"` 分镜引用，对外输出 `video_prompt` 文本）可连 `text`/`image`/`video`；`image`（含 `look`/`scene`/`prop` 引用）可连 `image`/`video`，不可连 `text`；普通 `video` 不可作为连线起点。
- **输入汇集**：`services/canvas_run.py` 按上游节点 `(y, x, node_id)` 从上到下、从左到右拼接文本与排序参考图；超出模型参考图上限时按序截断并在预览中显式列出 `dropped_image_nodes`；若任一上游普通节点未就绪或引用来源已删除，生成受理拒绝（`400 canvas_upstream_not_ready`）并指出 `node_id`。
- **任务与修订隔离**：`CanvasHandler` 注册 `drama.canvas`，`resource_key="drama.canvas_node:{nid}"`（同节点互斥，不同节点可并行），`scope_out` 投影 `{series_id, canvas_id}`；生成结果写入 `drama_canvas_results` **不改变 `drama_canvases.revision`**，避免后台生成打断画布编辑。任务引擎通过通用钩子 `should_resume_after_interrupt` 仅对视频节点开启重启续等，通过 `admission_model_type_for(payload)` 支持失败任务按节点类型动态重试校验。视频未显式填时长/分辨率时按厂商 `capabilities.durations` / `resolutions` 选合法默认值（`openai_compat` 默认 4 秒）。
- **引用、分组、模板与存回**：引用节点仅存 `(ref_type, ref_id)`（校验同剧，不建跨表外键），读取时实时解析源头最新选定图/视频与提示词；源被删时显示「来源已删除」且不能再作为输入。删除分组（`delete_group`）自动解绑成员 `group_id=None` 保留节点。工作流模板抽取时剥离 `ai_config_id` 并把造型/场景/道具引用转为图片占位、分镜引用转为文本占位，保持下游连线不断裂；插入模板以原子批次 `CanvasOp[]` 入队，天然支持乐观秒显、409 重放与整体撤销。存回使用 `media.service.copy` 复制媒体及视频海报并遵守目标表 10 条容量上限，之后画布与流水线互相独立。
- **单书备份 v21**：`canvas_transfer.py` 导出 `drama_canvases`、`drama_canvas_groups`、`drama_canvas_nodes`（剔除 `current_result_id` 与 `settings.ai_config_id`，保留 `group_id`）、`drama_canvas_edges` 以及 `drama_canvas_results` 中 `kind='text' AND status='ready'` 的文本结果；导入时重生成分组与节点 UUID，重映射 `group_id` 及按 `ref_type` 重映射 `ref_id`（原来源已删时用 `0` 占位继续呈现「来源已删除」），媒体节点导入为空且可读；`v19` 夹带画布表、`v20` 夹带分组表或非空 `group_id` 均在预览拒绝。`drama_canvas_workflows` 为用户级资产（不引用 `projects`），不登记单书备份规则，但纳入 SQLite 原生快照完整性校验（`revision >= 88`）。
- **前端状态与交互约定**：画布路由 `drama/:sid/canvas/:cid` 通过插件 `load` 懒加载，`@xyflow/react` 严禁进入入口与 `vendor-*` chunk；自定义三类业务节点、`GroupCanvasNode` 与 `DramaCanvasEdge` 均用 `React.memo` + 精确 props 比较，不订阅整图状态；开启 `onlyRenderVisibleElements`；`CanvasGraph` 维护 `selectedEdgeIds`（支持四通道删线与端点改接）及 `measuredSizes`（确保 `MiniMap` 正常渲染节点色块）；`CanvasUndoRedoHistory` 通过逆向 `CanvasOp` 提供跨防抖提交的 50 步会话级 Undo/Redo；单击节点不强制弹出右侧详情栏（按需通过「详情/历史」/双击节点头/右键打开）；分组框采用底层绝对坐标容器，拖动分组时实时同步平移成员并原子提交；「整组运行」由前端按 `computeTopologicalLevels` 逐层并发调用单节点任务并等待终态推进；DAG 自动排版（`layout.ts`）零外部图库依赖；瞬时反馈使用 `App.useApp().message`，顶部横幅仅保留冲突/持久错误/未映射任务；所有颜色与 6 种分组语义色通过 CSS 变量与 `palette.ts` 管理，无写死颜色；查看者隐藏所有编辑/生成/右键写操作。

### 4. 验证与错误矩阵

| 条件 | 行为 |
| --- | --- |
| 节点运行中尝试删除画布/节点/结果或同节点二次发起生成 | 409 拒绝，必须先取消或等待结束 |
| 跨剧引用或跨剧存回 | 400/404 拒绝，不泄露目标信息 |
| 跨用户访问他人工作流模板或模板连线成环/非法 | 跨用户 404；非法图结构 400 |
| 过旧 `revision` 提交 `ops` | 409 `stale_revision` 附完整 `canvas`，前端保留未提交内容并重放/提示 |
| 备份夹带媒体结果、重复 UUID、成环边、跨画布 `group_id` 或跨剧 `ref_id` | 导入预览阶段拒绝 |
| 删除节点、画布或剧 | 服务层先对关联结果的媒体与海报调用 `media.service.mark_deleted` 再级联删除 |

### 5. 回归入口

- 后端：`test_drama_canvas_migration.py`、`test_drama_canvas_ops.py`、`test_drama_canvas_workflows.py`、`test_drama_canvas_refs.py`、`test_drama_canvas_generation.py`、`test_drama_canvas_media.py`、`test_drama_canvas_transfer.py`、`test_drama_backup_notice.py`。
- 前端：`frontend/src/plugins/drama/canvas/{model,controller,history,layout,taskState}.test.ts`、`frontend/src/plugins/drama/{drama,mediaState}.test.ts`、`frontend/src/theme/noHardcodedColors.test.ts`。
