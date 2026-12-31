# 短剧剧本与分镜

## 适用范围

内置插件 `drama` 将作品章节改编为可编辑的剧本、角色造型、场景、道具和分镜。管理员在全站启用插件后，作品内的「改编 → 短剧」入口可用。停用保留业务数据，备份与作品生命周期继续处理这些数据。

## 接口与存储

接口统一位于 `/api/v1/plugins/drama`。作品可以有多部剧，资产属于剧，集通过关联表选用资产。核心短剧从迁移 `0083` 建立，画布扩展至 `0090`，迁移 `0091` 将 `drama_shots.duration_seconds` 数据库约束放宽至 `1~300` 秒安全封顶并接入通用插件动态设置（`drama/settings.py`）。

| 操作 | 接口或字段 |
| --- | --- |
| 建剧和建集 | `POST /projects/{pid}/series`、`POST /series/{sid}/episodes` |
| 原文快照 | `chapter_ids` 指定同书连续章节，按章节顺序复制正文。手填 `source_text` 可以覆盖初始快照。删除章节将来源 ID 置空，保留原标题和正文 |
| 剧级与集级素材库 | `GET /series/{sid}/assets`、`GET /episodes/{eid}/assets`，响应包含 `characters[].looks`、`scenes`、`props` |
| 整集分镜排序 | `PUT /episodes/{eid}/shots/order`，提交 `{revision, shot_ids}`，包含本集每条分镜且各出现一次 |
| 任务受理 | `POST /episodes/{eid}/tasks`，剧级素材提示词也可用 `POST /series/{sid}/tasks`。使用核心任务详情、流与取消接口 |
| 文档导出 | `GET /episodes/{eid}/export?format=md\|docx&parts=script,shots`，可单选一部分。按当前顺序渲染数据库已保存的内容，沿用作品导出权限 |
| 跨实例备份 | 单书格式 v23（schema `0090`）登记 19 张表（含 6 张画布表：画布含 `timeline`、分组、节点含 `note`、角色化连线、文本/剧本结果及审片批注），导入时重映射章、小说角色、世界观地点、剧集、素材、分镜、画布分组与节点及批注父子引用；媒体结果、`drama_canvas_exports` 与媒体文件排除单书迁移 |

## 行为约定

- **动态业务配额（3 组 18 项，唯一声明位于 `drama/settings.py`）**：默认每部作品最多 20 部剧、每部剧最多 200 集、每集最多 20 个连续来源章节 / 6 万字原文 / 200 条分镜（镜头时长 2 至 30 秒）、每素材 10 张图 / 每分镜 10 个视频版本、单次批量生图 30 项 / 视频 30 镜 / 提示词 200 项、单剧 10 张画布、单画布 300 节点 / 50 分组 / 1000 批注、单节点 24 条历史结果、单账号 100 个工作流模板。管理员可在 `/admin/plugins/drama/settings` 实时调整并立即生效；调小上限后已有超限存量保留可读可编、仅限制继续新增；静态 Pydantic 护栏、数据库分镜时长约束与单书备份导入校验统一采用 `DRAMA_HARD_LIMITS` 安全封顶（保持 `parse_backup` 离线无 DB 纯函数契约）；媒体上传（10MB/50MB/200MB）与成片导出（2GB）及底层协议护栏保持代码硬上限。前端统一通过 `useDramaSettings()` 消费 `GET /api/v1/plugins/drama/settings`。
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

数据库迁移 `0087` 新增 4 张表：`drama_canvases`、`drama_canvas_nodes`（UUID 主键，带 `use_alter=True` 的 `current_result_id` 指向结果表）、`drama_canvas_edges`、`drama_canvas_results`（含 `duration_ms`、`poster_object_id`、`job_id`、`task_id`）。数据库迁移 `0088` 新增 2 张表与 1 列：`drama_canvas_groups`、`drama_canvas_nodes.group_id` 及 `drama_canvas_workflows`。数据库迁移 `0089` 对标 LibTV 全链路扩展：新增 `drama_canvas_edges.role`（`default|first_frame|last_frame|reference|audio`）、`drama_canvases.timeline`、`drama_canvas_results.input_fingerprint`、`drama_canvas_exports` 成片表，并将 `drama_canvas_nodes.type` 扩展至 `text|script|image|audio|video`、`drama_canvas_results.kind` 扩展至含 `script|audio`、`source` 扩展至含 `extracted|edited`、`ai_usage_calls.model_type` 扩展至含 `audio`。画布配额由插件设置动态驱动（默认单剧 10 张画布、单画布 300 个节点 / 50 个分组框 / 1000 条批注、单节点 24 条历史结果、单账号 100 个个人工作流模板；详见上文动态业务配额）。

### 2. 接口与签名

前缀 `/api/v1/plugins/drama`，读需 `content.read`，结构改动/上传/复制/存回/导出需 `content.edit`，AI 生成/图像编辑/配音需 `ai.use`。

| 操作 | 契约 |
| --- | --- |
| 画布增改删 | `GET/POST /series/{sid}/canvases`、`PATCH/DELETE /canvases/{cid}`、`GET /canvases/{cid}` |
| 批量结构写入 | `POST /canvases/{cid}/ops`，`{revision, ops:[...]}`（12 种 op：分组增改删、节点增改删、边增改删含 `role`、`set_viewport`、`set_timeline`、`set_current_result`），单事务执行成功则 `revision + 1`；过期返回 409 `code="stale_revision"` |
| 剧内素材源 | `GET /series/{sid}/canvas-sources` → `{looks, scenes, props, shots, episodes, chapters}` |
| 输入预览与生成 | `GET /canvases/{cid}/nodes/{nid}/inputs?ai_config_id=...`（含角色分桶 `first_frame`/`last_frame`/`audio` 与 `is_stale` 指纹）；`POST /canvases/{cid}/nodes/{nid}/run` → 202 `TaskOut`（`kind="drama.canvas"`，图片支持 `count=1|2|4` 多候选） |
| 视频抽帧与宫格拆图 | `POST /canvases/{cid}/nodes/{nid}/extract-frame`（首帧/尾帧/指定毫秒抽取为新图片节点）；`POST /canvases/{cid}/nodes/{nid}/slice-grid`（Pillow 切分 `3×1`/`2×2`/`3×3` 宫格，支持指定 `result_id`、`panel_labels` 与 `auto_trim_border=false` 零串栏直切，单格 `< 256px` 返回 `warnings`）；`POST /canvases/{cid}/nodes/{nid}/expand-shots`（将 `script` 拆镜展开为多镜图文视频流） |
| 角色三视图／设定表 | `POST /canvases/{cid}/nodes/{nid}/character-sheet` → 202 `CanvasCharacterSheetOut`（`{canvas, task, node, result}`，`turnaround_3view` 3×1 或 `expression_2x2` 2×2，支持 `ref_type="look"` 含默认造型图回退与普通图片节点） |
| 图像编辑工坊 | `POST /canvases/{cid}/nodes/{nid}/edit-image` → 202 `CanvasImageEditOut`（含 `task`，`inpaint`/`outpaint`/`upscale`/`remove_bg`/`camera_angle`/`lighting` 六模式，`camera_angle` 支持可选叠加 `lighting`） |
| 历史结果与媒体 | `GET /canvases/{cid}/nodes/{nid}/results`、`DELETE /canvas-results/{id}`、`POST /canvases/{cid}/nodes/{nid}/upload`（图片 ≤10MB、音频 ≤50MB 含 32 柱波形、视频 ≤200MB） |
| 复制与双向存回 | `POST /canvases/{cid}/nodes/{nid}/duplicate`（独立复制媒体）；`POST /canvases/{cid}/nodes/{nid}/promote`（图片→素材、视频→分镜版本）；`POST /canvases/{cid}/nodes/{nid}/writeback-shots`（`script` 拆镜批量写回整集分镜） |
| 时间线成片导出 | `GET/POST /canvases/{cid}/exports`（202 `kind="drama.canvas_export"`，`non_ai_admission=True`，FFmpeg `xfade` 转场 + 多轨混音导出 H.264/AAC MP4）、`DELETE /canvases/{cid}/exports/{eid}` |
| 个人工作流模板 | `GET/POST /canvas-workflows`、`PATCH/DELETE /canvas-workflows/{wid}`（按 `owner_id == user.id` 严格隔离，7 套前端 + 7 套智能体内置工作流；个人卡片经 `⋯` 菜单支持分享到[创作工坊](./workshop.md)，经 `POST /workshop/prepare` 脱敏 `stage3d` 单剧 `character_id` 与 `ai_config_id`、拦截内置预设原样投稿，工坊导入受插件启用态、`max_workflows_per_user` 与重名 `409 workshop_import_conflict` 守卫，前端选源固定走 `/api/v1/plugins/drama/canvas-workflows` 且工坊预览零 React Flow / Three.js 依赖泄漏） |
| 项目智能体工具 | 插件启用时经 `PluginManifest.agent_tools` 注入 11 个 `drama_canvas_*` 白名单工具（2 只读 + 9 写/运行，含 `drama_canvas_design_stage3d` 定制 3D 搭景/编舞、时间线编排、成片导出与资产批量入库）；即使 `auto_execute=True` 也一律走提案确认卡且不参与撤销；工具自声明 `extra_id_keys` 由插件层严检 `ctx.project_id` 与启用态 |

### 3. 数据与执行契约

- **连线规则与角色（DAG）**：前后端共享 `frontend/src/plugins/drama/canvas/connectionCases.json` 验证一致。支持 5 类节点（`text`/`script`/`image`/`audio`/`video`）与 5 种连线角色（`default`/`first_frame`/`last_frame`/`reference`/`audio`）；禁止自连、重复边、成环、连入引用节点；同一视频节点至多一条 `first_frame`、一条 `last_frame`、一条 `audio`；`audio` 节点可接收 `text`/`script` 作为台词并连出 `audio` 至 `video`。
- **输入汇集与过期追踪**：`services/canvas_run.py` 按上游角色分桶并按 `(y, x, node_id)` 稳定排序；`canvas_fingerprint.py` 计算并记录 `input_fingerprint`，当上游提示词或当前结果变更时自动标出 `is_stale` 与原因。四大视频厂商适配器（`volcengine`/`openai_compat`/`minimax`/`aliyun_wan`）统一支持首尾帧与音频联动参数。
- **音频 TTS 与用量计量**：全局 `AIConfig.model_type` 新增 `"audio"`（支持 `openai_compat` `/v1/audio/speech` 与 `minimax` T2A v2），扩展 `ai_usage_calls.model_type` CHECK 约束与计量落账；音频上传/合成均经 FFmpeg 提取时长与 32 柱归一化波形。
- **任务、修订与导出隔离**：`CanvasHandler`（`drama.canvas`）与 `CanvasExportHandler`（`drama.canvas_export`，`non_ai_admission=True`、`atomic_finalization=True`）均与画布 `revision` 隔离；`ffmpeg.render_timeline` 在 FFmpeg 4.4+ 下先做 `setpts=PTS-STARTPTS,format=yuv420p` 送入 `xfade` 并在链末统一 `fps={fps}` 避免丢帧。
- **单书备份 v23 / `0090`**：`canvas_transfer.py` 导出 `drama_canvases`（含 `timeline`）、`drama_canvas_groups`、`drama_canvas_nodes`（含 `note`，剔除 `current_result_id` 与 `ai_config_id`）、`drama_canvas_edges`（含 `role`）、`kind IN ('text','script') AND status='ready'` 结果及 `drama_canvas_comments`；合法 v1–v22 经逐级迁移兼容，`drama_canvas_exports` 与媒体文件不纳入单书备份。便签与批注详细契约见下节。
- **前端与智能体联动约定**：`@xyflow/react` 严格仅位于懒加载 `CanvasPage-*.js` chunk；所有样式使用 CSS 变量与 `palette.ts`（`noHardcodedColors.test.ts` 守卫）；`CanvasPage` 通过 `usePublishAgentContext` 同步当前 `drama_series_id`/`drama_canvas_id`/`selected_node_ids`，并监听 `DRAMA_CANVAS_AGENT_EVENT` 在用户确认智能体提案后自动刷新画布、聚焦新建节点或调用 `runNodesTopologically` 依次执行。

### 4. 验证与错误矩阵

| 条件 | 行为 |
| --- | --- |
| 节点运行中或成片导出中尝试删除画布/节点/结果 | 409 拒绝，必须先取消或等待结束 |
| 跨剧/跨项目引用、存回或智能体跨项目读/写画布 | 400/404 拒绝，`validate_page_context` 过滤跨项目 ID，不泄露目标信息 |
| 停用 `drama` 插件后调用智能体 | `list_tools_for_db`/`get_tool_for_db` 彻底隐藏 10 个 `drama_canvas_*` 工具并忽略 `drama_*` 上下文 |
| 过旧 `revision` 提交 `ops` 或并发确认智能体提案 | `ops` 返回 409 `stale_revision`；智能体提案通过 `guards.revision` 触发 `preview_changed` 强制刷新后二次确认 |
| 备份夹带媒体结果、重复 UUID、成环边、非法连线角色或跨剧 `ref_id` | 导入预览阶段拒绝 |
| 删除节点、画布、导出或剧 | 服务层先对关联结果/导出/海报调用 `media.service.mark_deleted` 再级联删除 |

### 5. 回归入口

- 后端：`test_drama_canvas_migration.py`、`test_drama_canvas_ops.py`、`test_drama_canvas_workflows.py`、`test_drama_canvas_refs.py`、`test_drama_canvas_generation.py`、`test_drama_canvas_media.py`、`test_drama_canvas_transfer.py`、`test_drama_backup_notice.py`、`test_drama_canvas_m1.py`、`test_drama_canvas_m2.py`、`test_drama_canvas_m3.py`、`test_drama_canvas_m4.py`、`test_drama_canvas_m5.py`、`test_drama_canvas_m6_agent.py`、`test_drama_canvas_photo_studio.py`、`test_drama_canvas_models.py`、`test_drama_canvas_ai_director.py`、`test_drama_canvas_ai_director_postgresql.py`。
- 前端：`frontend/src/plugins/drama/canvas/{model,controller,history,layout,taskState,directorRig,lighting,exportController}.test.ts`、`frontend/src/components/agent/agentUI.test.ts`、`frontend/src/plugins/drama/{drama,mediaState}.test.ts`、`frontend/src/theme/noHardcodedColors.test.ts`。

## 场景：时间线字幕与视频擦除

### 1. 范围与触发

画布时间线保存字幕、从音频／拆镜台词入轨、SRT 读写及成片烧录；视频节点支持本地 `delogo` 或第三方擦除。复用迁移 `0089`，单书备份保持 v22，不新增表或迁移。

### 2. 签名

- `set_timeline` 的 `timeline` 为 `CanvasTimelineIn {clips, audio_tracks, subtitles}`；旧客户端的 `{}` 或只含视频／音频轨仍合法。
- `POST /canvases/{cid}/exports` 接受可选 `subtitles`；省略时继承已保存字幕，显式 `[]` 清空本次烧录。
- `GET /canvases/{cid}/video-erase/capabilities` → `{ffmpeg_delogo, deployment_external_api, supports_openai_compat_config}`，需 `content.read`。
- `POST /canvases/{cid}/nodes/{nid}/erase-video` → 202 `TaskOut`，`kind="drama.canvas_video_erase"`。请求为 `{mode?, regions, result_id?, output_mode?, start_ms?, end_ms?, ai_config_id?, expected_config_instance_key?, mask_data_url?}`。

### 3. 数据、权限与执行契约

- 字幕最多 500 条：`id` 1–64 字符、清理控制字符并去首尾空白后的 `text` 1–1000 字符、`speaker` 最多 64 字符；整数毫秒 `0 <= start_ms < end_ms <= 3_600_000`。样式为 `font_size=24`（12–96）、`color="#FFFFFF"`、`outline_color="#000000"`（六位十六进制，规范为大写）、`position="bottom"`（`bottom|middle|top`）、`margin_v=36`（0–360）、有限 `bg_opacity=0`（0–1）。
- 导出受理时将字幕与输入视频／音轨一起冻结在 `DramaCanvasExport.params`，后续编辑不改变本次成片。运行时 `subtitle_burn_warning` 是唯一不参与冻结输入比对的服务端字段；写回前重新取得执行／作品写屏障，锁定导出记录并以 Python 比对原参数，避免 PostgreSQL 原生 JSON 不支持相等运算的问题。
- v22 导出 `timeline`，经 `CanvasTimelineIn` 校验后检查视频／音轨节点属于同一画布。导入先写 `{}`，节点 UUID 映射就绪后回填，保留全部字幕和原 `updated_at`。v19–v21 及缺时间线的 v22 可导入；旧版夹带非空时间线拒绝。
- 擦除区域为 1–8 个归一化 `{x,y,w,h}`，坐标有限且矩形在画面内；可提供 PNG 数据 URL 蒙版及毫秒时间窗。`ffmpeg_delogo` 只需 `content.edit`；`external_api` 还需 `ai.use`，个人配置必须是 `openai_compat` 视频配置，经 `project_ai_config` 校验归属、原协作授权及实例身份。省略配置时使用部署级 `VIDEO_ERASE_API_URL`。
- `CanvasVideoEraseHandler` 使用 `non_ai_admission=True`、`atomic_finalization=True`、`collaboration_execution_ready=True`、`execution_identity_aware=True`；`resource_key=drama.canvas_node:{target_node_id}`。本地编辑者无需 AI 权限也可发起、刷新重连及取消任务；页面卸载只断开订阅。
- 普通节点默认新增 `DramaCanvasResult(kind="video", source="edited")` 并切换当前版本，保留原历史且不提升画布 revision；`new_node` 和分镜引用派生新视频节点，结构新增才提升 revision。活动擦除同时保护来源和目标节点／历史结果，删除返回 409。
- 每次外部 HTTP 发送和最终媒体发布均重验执行身份、授权、配置及插件启用态；取消、撤权或停用后不发布结果，未关联的视频与海报按原归属及 `source="drama_canvas_video_erase"` 清理。
- 字幕编辑、拖拽、撤销及冲突重放均保存完整字幕；查看者可预览和导出 SRT。网页顺序预览按裁剪／转场时间范围叠加样式，最终编码以 FFmpeg 输出为准。台词入轨优先关联音频，其次拆镜 dialogue；不进行 ASR 听译。

### 4. 校验与错误矩阵

| 条件 | 行为 |
| --- | --- |
| 字幕颜色、时间、数量或区域不合法 | 请求 422；备份在预览阶段 400 拒绝 |
| 查看者编辑／导出成片／擦除，或非本作品节点 | 403／404，受理前拒绝 |
| 配置被替换、来源或执行身份发生变化 | 409，不能切换凭据或发布旧结果 |
| 擦除期间删除来源／派生目标及其历史 | 409 `canvas_node_busy`；终态后恢复正常删除 |
| 缺 subtitles/libass 或致命字体错误 | 无字幕完成 MP4，历史展示 `subtitle_burn_warning` |
| 第三方内网结果地址／重定向／超限或伪视频 | 拒绝下载或发布，安全错误不含密钥或签名链接 |

### 5. 正常、基本与异常示例

正常：三段视频关联配音后生成字幕，编辑第二条样式并导出 SRT／带字幕 MP4。基本：无模型的编辑者使用本地擦除，完成后在历史中切回原视频。异常：擦除尚在运行时删除原视频版本应返回 409；不能通过派生新节点绕开源素材保护。

### 6. 必需测试

`test_drama_canvas_subtitles_and_erase.py` 覆盖 Schema、ASS 注入、真实三段转场与音轨烧录像素、降级／取消清理、v22 UUID 与时间戳往返、旧版兼容、双引擎擦除、历史回切、分镜派生、权限、SSRF、日志脱敏和忙碌保护；与 `test_drama_canvas_m5.py`、`test_drama_canvas_transfer.py`、`test_project_transfer.py`、`test_media_ffmpeg.py` 联跑。前端 `subtitles.test.ts`、`model.test.ts`、`taskState.test.ts` 分别验证时间计算／SRT／台词、无损重放、任务恢复；主题守卫不得豁免。

### 7. 错误写法与正确方式

错误：把字幕正文拼进 FFmpeg 滤镜、导入画布时立即映射尚未插入的节点、擦除覆盖原媒体或只锁派生目标。正确：正文只写受控 ASS 文件；节点插入后回填时间线并保持时间戳；擦除写独立媒体和历史，同时保护源／目标。媒体与外部协议细节见[媒体文件存储](./media-storage.md)。

## 场景：画布便签节点与音视频帧级审片批注

### 1. 范围与触发

迁移 `0090` 将 `drama_canvas_nodes.type` 扩展至 `note`，新增 `drama_canvas_comments`。便签是创作备忘，审片批注是成员讨论，二者均不进入 AI 生成输入或时间线成片内容。单书备份为 v23 / `0090`。

### 2. 接口与签名

前缀 `/api/v1/plugins/drama/canvases/{cid}`。批注写接口使用 `EditorUser`，由服务实时检查作品成员身份，不能用画布结构编辑权限阻止 viewer 发评。

| 方法与路径 | 请求与响应 |
| --- | --- |
| `GET /comments` | 查询 `status=all\|unresolved\|resolved`、`target_type`、`node_id`；返回 `{items, unresolved_count, total_count}` |
| `POST /comments` | `{target_type, body, node_id?, result_id?, anchor_x?, anchor_y?, timecode_ms?, operation_id?}` → 201 顶层线程 |
| `POST /comments/{comment_id}/replies` | `{body, operation_id?}` → 201 回复 |
| `PATCH /comments/{comment_id}` | `{resolved: bool}` → 顶层线程 |
| `DELETE /comments/{comment_id}` | 204，删除顶层时连同回复删除 |

顶层线程包含 `replies` 与计算字段 `result_outdated`，其余字段为模型的公开批注、锚点、署名、解决状态和时间戳。内部 `result_id_snapshot` 不进入接口。计数只含全画布顶层线程、不随筛选变化；1000 条容量上限包含回复。批注操作不递增画布 `revision`。

### 3. 数据、权限与执行契约

- `note.text` 为最多 20,000 字的 Markdown，`settings` 仅含 `title`（去控制字符与首尾空白后最多 100 字）和 `color=default|blue|green|amber|purple|rose`（默认 amber）。其他节点禁止这两字段，便签禁止引用、连线、运行、输入预览及媒体副作用，结果 `kind` 仍只有原 5 类。
- `update_node.settings` 整对象替换。前端通过 `buildNoteSettings(node, patch)` 保留未修改的便签标题或底色；文本、配色、尺寸通过同一画布操作与撤销栈保存。独立便签自动排版保持原位，组内便签随组排布。拓扑分层、整组／多选运行排除便签，显式单跑拒绝；`is_stale=false`，已有便签正文与标题也不进入智能体工具结果。
- `body` 清洗控制字符并去首尾空白，保留换行，清理后 1–2000 字。可选 UUID `operation_id` 按作者唯一，重放须匹配同画布、父批注、目标、结果版本、坐标、时间码和正文；容量检查前允许合法重放。回复只允许一层，继承根的节点与目标类型，自身锚点／时间码为空且不能解决。
- `canvas` 根批注只允许有限画布坐标（绝对值 ≤1,000,000），无节点／结果／时间码；`image` 要求图片节点和 `[0,1]` 坐标；`video` 要求视频节点和整数毫秒时间码 `0..3,600,000`，可选成对 `[0,1]` 坐标；`audio` 要求音频节点、同范围时间码且无坐标；`node` 可关联同画布任意节点（含便签），无坐标／时间码。`result_id` 必须属于目标节点。
- 每次读写均经 `project_access.resolve_access`，写入先持有 User／Project 屏障并重读画布及目标。仅 owner 与 accepted collaborator 可访问，非成员管理员也返回 404。owner/editor/viewer 均可创建／回复；解决／重开仅 owner/editor；owner 可删任意、editor 仅删本人，viewer 禁止删除。
- `result_id ON DELETE SET NULL` 保留历史；内部原结果快照保证删除／替换后 `result_outdated=true`，备份导入后未绑定结果为 false。删节点只清其线程，删画布／剧／回收站彻删全部级联。清理先删回复再删根，不能把无锚点的 canvas 回复临时变成根。
- 管理员删号在同事务、用户屏障内，条件更新作者署名与解决者署名为 `已注销用户`，清作者的 `operation_id`，随后外键清空作者／解决者 ID；没有相关行时不做空 UPDATE。
- 前端只有 `owner || isCollaborator` 请求批注并显示审片入口。账号、画布或授权变化使旧请求失效，撤权 404 清批注、徽标与审片界面。写接口经 `dramaWrite` 携带跨标签页身份，失败保留草稿并复用提交意图的幂等键。

### 4. 校验与错误矩阵

| 条件 | 行为 |
| --- | --- |
| 便签连线／运行／输入预览／媒体操作 | 400；结构 Schema 非法字段为 422 |
| 跨画布节点、跨节点结果、错误媒体类型或锚点组合 | 400；非法 UUID、非整数时间码等 Schema 输入为 422 |
| 重复操作 ID 载荷不同 | 409 `canvas_comment_operation_conflict` |
| 非成员、待接受邀请或已撤权 | 404，清前端批注状态 |
| viewer 解决／删除、editor 删除他人批注 | 403 |
| 插件停用 | 403 `plugin_disabled` |
| `0090` 降级时仍有便签或批注 | 拒绝有损降级；PG 先取 `ACCESS EXCLUSIVE` 锁，SQLite 重建复用外键守卫 |

### 5. 正常、基本与异常示例

正常：viewer 在视频 2400ms 附局部坐标发评，editor 从抽屉定位该帧、回复并解决，徽标减一。基本：导演只修改便签底色，标题和正文保留，撤销可恢复。异常：媒体版本删除后讨论仍在并提示版本更新；协作者撤权后迟到列表响应不能重新填回内容。

### 6. 必需测试

后端 `test_drama_canvas_notes_and_comments.py`、`test_drama_canvas_migration.py`、`test_drama_canvas_transfer.py` 覆盖权限、身份、锚点、幂等、级联、0090 快照／有损降级以及 v23 往返、原时间戳与并发状态摘要；继续联跑 ops、workflow、agent、project-transfer 反射测试。前端 `comments.test.ts`、`model.test.ts`、`layout.test.ts`、`history.test.ts`、`api.test.ts` 覆盖安全 Markdown、时间码、跳转、便签隔离与备份之外的交互契约，`noHardcodedColors.test.ts` 不得豁免。执行 lint/build/test，检查 `react-flow__` 仅在画布／既有关系图懒加载 chunk 中，视频审片独立按需加载。

### 7. 错误写法与正确方式

错误：便签改色只发 `{color}` 丢标题、用 `NodeType` 作为结果类型、向 AI 发送便签预览、非成员管理员自动请求批注、撤权后保留旧响应或渲染原始 HTML。正确：合并便签设置、独立 `ResultKind`、成员门控与请求代次守卫，Markdown 只解析 AST 并经 React 文本／白名单链接渲染。

## 场景：专业摄影控制面板（角色三视图与电影灯光控制器）

### 1. 范围与触发

在无限创作画布内新增一键角色三视图／多表情设定表生成与可视化电影灯光控制器，零数据库表变更、零 Alembic 迁移（保持 schema `0092` 与单书备份 v24）。复用 `drama.canvas` 任务处理器与统一图片模型接口，扩展 `ImageEditMode`（新增 `lighting`、`character_sheet`）、`CanvasNodeSettings` / `AgentNodeSettings`（新增 `lighting`、`sheet_mode` 并放宽 `grid_rows: 1..3`）、M2 宫格切图（`3×1`/`2×2`/`3×3`）及内置工作流模板。

### 2. 接口与签名

| 操作 | 契约 |
| --- | --- |
| 角色三视图／设定表 | `POST /canvases/{cid}/nodes/{nid}/character-sheet` → 202 `CanvasCharacterSheetOut`（`{canvas, task, node, result}`）。请求：`{mode: "turnaround_3view"\|"expression_2x2", source_result_id?, output_mode?, expressions?, background?, style_note?, aspect_ratio?, size?, ai_config_id?, expected_config_instance_key?}` |
| 图像编辑／重打光 | `POST /canvases/{cid}/nodes/{nid}/edit-image` → 202 `CanvasImageEditOut`（`{canvas, task, node, result}`）。`mode="lighting"` 必填 `lighting`；`mode="camera_angle"` 可选叠加 `lighting` 组合重绘；其他模式禁止传 `lighting` |
| 宫格切图扩展 | `POST /canvases/{cid}/nodes/{nid}/slice-grid` → `CanvasSplitGridOut`（新增 `warnings: list[str]`）。请求允许合法形状 `VALID_GRID_SHAPES={(3,1),(2,2),(3,3)}`，新增可选 `result_id`、`panel_labels`（长度须等于 `cols*rows`）、`auto_trim_border: bool = True` |
| 节点设置与智能体 | `CanvasNodeSettings` 与 `AgentNodeSettings` 同构校验 `lighting: CanvasLightingSettings`、`sheet_mode`、`grid_rows: 1..3`；跨剧工作流与 v24 单书备份完整往返保留 |

### 3. 数据、权限与执行契约

- **严格布光 Schema（`canvas_schemas.py` / `canvas_lighting.py`）**：三灯位 `key` / `fill` / `rim` 各自校验 `enabled`、严格有限浮点数 `azimuth ∈ [-180, 180]`、`elevation ∈ [-30, 85]`（`Field(strict=True, allow_inf_nan=False)` 拒绝布尔与非有限数）、`intensity ∈ [0, 100]`、`kelvin ∈ [2700, 8000]`、`gel ∈ {none, warm_amber, cool_cyan, magenta_neon, emerald_tint, crimson_red}`、`softness ∈ {hard, medium, soft}`；全局字段含 `preset`（5 套电影预设：`rembrandt`/`butterfly`/`cyber_neon`/`golden_rim`/`low_key`）、`contrast_ratio`（`1:1`..`16:1`）、`ambient_level ∈ [0, 100]`、`lock_subject: bool`；至少开启一盏有效光源（`enabled=True and intensity>0`）。
- **双模式提示词与模型能力预检**：`build_lighting_prompt(lighting, relight=True)` 用于 Relight（锁定主体身份与构图，仅重构三灯位方向、色温、色纸与光比），`relight=False` 用于普通 `image` 节点生图时在 `canvas_run.assemble_inputs` 注入摄影布光指令；`validate_image_model_capability` 在需要参考图、重打光或设定表时前置核验所选图片模型是否支持 `edit`/`reference_images` 与 `aspect_ratio`/`size`，`mode="lighting"` 未显式传 `aspect_ratio` 时从源图真实像素推断最近比例（`infer_aspect_ratio_from_size`）以防拉伸。
- **原子受理与忙碌互斥（`canvas_handler.py` / `canvas.py`）**：`start_image_edit` 与 `start_character_sheet` 遵循无锁前置读 → `db.rollback()` 释放读事务 → 预算/模型能力预检 → `prepare_task_admission` → `create_task`；所有结构写入（`new_node` 派生新节点与 `reference` 边、`new_version` 更新节点 `settings`、递增 `canvas.revision`、创建 `pending` 结果）与来源校验（`_verify_edit_source_in_lock`）全部放在 `CanvasHandler.validate_and_claim` 同一写事务锁内，任一失败自动回滚零孤儿节点。`validate_retry` 通过内部参数 `_retry_target_node_id` 复用原派生节点且不递增 `revision`。`_active_node_task(..., include_edit_sources=True)` 覆盖编辑/设定表任务 `edit_spec.from_node_id` 与 `source_media_node_id`，运行中删除源节点、目标节点、画布或源历史结果一律 409。
- **角色造型默认图回退与无边框切图**：`ref_type="look"` 节点先读本造型选定图，无图则自动回退至同角色默认造型的选定图；普通 `image` 节点优先读显式 `source_result_id` → 本节点当前结果 → 上游有效图片参考。`turnaround_3view`（`3×1`，推荐 `16:9`）与 `expression_2x2`（`2×2`，推荐 `1:1`）在生成结果 `params` 中记录 `sheet_mode`、`grid_cols`、`grid_rows`、`panel_labels`；前端按 `current_result.params` 动态呈现「拆3图 / 拆4图」并传 `result_id`、`auto_trim_border=false`、`trim_margin_ratio=0.0`、`spawn_videos=false` 零串栏直切；任意子图单边 `< 256px` 返回 `warnings`。
- **双源过期追踪（`canvas_fingerprint.py`）**：普通生图纳入 `settings.lighting`；`source="edited"` 结果分别计算 `compute_edit_lighting_fingerprint` 与 `compute_character_sheet_fingerprint`，当 `source_media_object_id` 或节点已保存布光/设定表参数变化时自动标出 `is_stale=True`。
- **前端约束与主题规范**：极坐标舞台与色温/色纸色板全部托管于 `frontend/src/theme/palette.ts`（`ChartPalette.canvasLighting` 与 `kelvinToColor`），严禁组件或 CSS 硬编码颜色（`noHardcodedColors.test.ts` 守卫）；`model.ts`/`history.ts`/`layout.ts`/`controller.ts` 6 处边界统一经 `cloneNodeSettings`/`cloneCanvasOp` 深拷贝嵌套 `lighting` 对象；写接口返回后通过 `controller.reconcileServerCanvas` 三方合并并经 `useCanvasTasks.trackSubmittedTask` 立即追踪任务；打开布光或三视图弹窗时同时在 `CanvasPage` 全局 `keydown` 与 `CanvasGraph.shortcutsBlocked` 双层屏蔽快捷键。

### 4. 校验与错误矩阵

| 条件 | 行为 |
| --- | --- |
| 布尔角度、NaN/Inf、色温越界、全灯关闭、其他编辑模式夹带 `lighting` | 422 请求校验拒绝 |
| 非法宫格形状（如 `1×3`、`4×1`）或 `panel_labels` 长度不等于 `cols*rows` | 422 拒绝 |
| 所选图片模型不支持参考图编辑／当前目标画幅 | 400 可读能力错误，前端弹窗展示原因并提供一键修正比例 |
| 角色造型及默认造型均无可用参考图，或节点无源图／非 ready 状态 | 400 明确提示，不入队不扣费 |
| 预算不足、模型配置变更、并发抢占或受理失败 | 402/409 原子回滚，不产生孤儿节点、连线或 `revision` 递增 |
| 编辑／三视图运行期间删除来源节点、派生节点、画布或源历史结果 | 409 拒绝 |
| viewer 发起三视图／重打光／保存布光 | 403 拒绝 |
| 切图子格单边 `< 256px` | 200 完成切图并在 `warnings` 返回低分辨率提示 |

### 5. 正常、基本与异常示例

正常：拖入无图非默认角色造型节点，点击「三视图」自动回退默认造型图产出 `3×1` 设定表，完成后一键「拆3图」零串栏拆为正面/侧面/背面 3 个独立参考节点；在首帧图片节点拖拽左冷蓝轮廓光 + 右暖橙主光发起 Relight，保持源图比例并实时展示任务进度。基本：未出图的普通图片节点在布光弹窗点击「仅保存布光到节点」，随后常规生图自动注入布光提示词并可保存为个人工作流模板或内置「角色定妆与电影布光流」复用。异常：受理阶段触发并发冲突或预算失败时画布零残留节点；Relight 源图被替换后派生节点立即标记 `is_stale`。

### 6. 必需测试

后端 `test_drama_canvas_photo_studio.py` 覆盖布光/三视图 Schema 严格校验、5 套预设与提示词、模型能力矩阵、双源 `is_stale` 指纹、原子受理回滚/并发/忙碌保护/重试复用、`3×1` 零串栏无边框像素切图与低分辨率告警、角色默认造型回退、Relight 像素比例继承与 `camera_angle + lighting` 组合、真实 `OpenAICompatProvider`/`GeminiProvider` 适配器参数契约、工作流模板 + 智能体 `_op_apply_workflow` + v24 单书备份往返及 viewer 403；与全量 `drama_canvas_*` 套件联跑。前端 `lighting.test.ts` 与 `noHardcodedColors.test.ts` 覆盖极坐标换算、描述词、模型能力校验、深拷贝隔离、三方合并、结果驱动切图元信息与零硬编码色。

### 7. 错误写法与正确方式

错误：在 `create_task` 之前就提交派生新节点并递增 `revision`（失败后留孤儿节点）、用 `auto_trim_border=True` 切 `3×1` 角色三视图导致白底被裁穿串栏、把 `relight=True` 提示词混入普通文生图、用 `ShallowCopy` 复制 `node.settings` 导致撤销栈串改 `lighting`、或在组件中手写十六进制色温颜色。正确：在 `CanvasHandler.validate_and_claim` 锁内原子建节点与结果；设定表切图固定无边框直切；区分 `relight=True/False` 提示词；全链路深拷贝 `settings` 与 `reconcileServerCanvas` 三方合并；颜色全部经 `palette.ts` 读取。

## 场景：无限创作画布顶部四类模型动态切换

### 1. 范围与触发

数据库迁移 `0093` 新增 `drama_canvas_model_preferences` 表，按「画布 × 操作账号」持久化**文本（`text`）、图片（`image`）、视频（`video`）、音频 / 配音（`audio`）**四类模型偏好（不含短剧画布无调用场景的 `embedding`），与 `drama_canvases.revision` 解耦，单书备份保持 v24 并整表排除私人偏好（`MANIFEST.not_exported`）。

### 2. 接口与签名

| 操作 | 契约 |
| --- | --- |
| 读取本人画布模型 | `GET /api/v1/plugins/drama/canvases/{cid}/models`（`EditorUser`，`Cache-Control: private, no-store`）→ `{text, image, video, audio, instances}` |
| 更新本人画布模型 | `PATCH /api/v1/plugins/drama/canvases/{cid}/models`（`EditorUser` + `content.edit` 写锁 + `lock_config_owner`），支持按字段部分更新、`null` 清空与 `expected_instances` UUID 校验 |
| 数据库迁移与快照 | `0093_drama_canvas_model_preferences.py`（PK `(canvas_id, user_id)`，`canvas_id/user_id CASCADE`，4 列 `*_config_id -> ai_configs.id SET NULL`）；`sqlite_restore.py` 在 `revision >= 93` 校验表与 6 列完整性 |

### 3. 数据、权限与执行契约

- **优先级与不固化原则**：全链路严格遵循 `节点/弹窗单独指定` > `画布顶部模型` > `账号/作者默认模型`。节点未绑定 `settings.ai_config_id` 或在图像编辑/三视图弹窗显式传 `ai_config_id: null` 时，后端通过 `services/canvas_models.resolve_canvas_model_id` 解析当前账号有效画布偏好执行，且**不**把画布偏好写死进新建/源节点的 `settings.ai_config_id`，确保后续切换顶部模型继续动态生效。
- **三态解析与防误扣费**：`canvas_run.start_run` 区分 `"ai_config_id" in body.model_fields_set`（显式 `int` 用指定配置、显式 `null` 强制走默认避免多端未同步静默切模、省略时依次回退节点绑定与画布偏好）；`generate_grid_node` 省略 `ai_config_id` 时不写死宫格节点设置；`canvas_image_edit` / `canvas_character_sheet` 显式传 `null` 清除原节点绑定并回退画布图片偏好；所有任务入口统一核验 `expected_config_instance_key`，不匹配返回 409 `drama_model_changed`。
- **输入预览与擦除联动**：`canvas_run.preview_node_inputs` 在 `access.can_use_ai` 且未传 query 与节点绑定时回退画布偏好计算 `max_reference_images`（查看者不读偏好）；前端 `NodeDetails` 传入有效配置 ID 实时刷新预览，`CanvasVideoEraseModal` 外部 API 自动选模遵循 `节点绑定 > 画布视频模型(openai_compat) > 默认 > 首个`。
- **前端隔离与守卫**：仅 `canEdit && canUseAI` 渲染 `CanvasModelBar` 并请求 `/models`；经 `dramaActorRequest`/`dramaWrite` 附带身份头；`canvasModels.ts` 校验 `(id, model_type, instance_key)`，偏好未就绪、保存中或目录失配时阻断未独立绑定节点的任务发起并提示重读或清除，防止静默切换计费账号；样式仅使用主题 CSS 变量。

### 4. 校验与错误矩阵

| 条件 | 行为 |
| --- | --- |
| 选他人配置或不存在 ID / 错误 `model_type` / 布尔 ID 或非法 `expected_instances` UUID | 分别返回 404 / 400 / 422 |
| `expected_instances` 或 `expected_config_instance_key` 实例不匹配 | 409 `drama_model_changed` |
| 跨标签页 `X-Editor-Actor-Id` 不匹配 | `GET`/`PATCH` 均返回 409 |
| 查看者 `PATCH` / 陌生人读写 | 403 / 404 |
| 配置被改类或删除 | 读出自动投影 `null`，下次更新清理旧列，删配置外键 `SET NULL`，全空删除偏好行 |
| `0093` 降级存在非空偏好 / `0093` 快照缺表或少列 | 分别拒绝降级（`RuntimeError`）与拒绝恢复（`ValueError`） |

### 5. 正常、基本与异常示例

正常：创作者在画布顶栏把文本、图片、视频、音频分别切到备选配置，直接运行节点、展开宫格分镜、打开重打光/三视图弹窗或擦除视频均立即采用顶部所选模型，再次切回其他模型后新建和派生节点自动跟随。基本：某张图片节点在右侧详情单独指定模型 A，顶部切到模型 B 时该节点仍用 A，清空节点绑定后立即跟随 B。异常：原偏好模型被删除后复用数值 ID 时前端标记「配置待确认」并拦截提交，后端亦按 `instance_key` 409 拒绝，不误扣费。

### 6. 必需测试

- 后端：`test_drama_canvas_models.py` 覆盖四类偏好读写、同账号多设备并发局部更新、画布/协作者/查看者/陌生人隔离、400/404/409/422、改类与删除清理、单书备份排除、`0092 <-> 0093` 迁移/快照恢复/非空拒绝降级，以及 `inputs`/`run`/`generate-grid`/`edit-image`/`character-sheet` 全链路优先级与不固化验证；联跑 `test_drama_canvas_*`、`test_drama_episode_models.py` 与 `test_project_transfer.py`。
- 前端：`canvasModels.test.ts`、`CanvasModelBar.test.ts`、`lighting.test.ts`、`api.test.ts`、`noHardcodedColors.test.ts`，以及 `npm run lint && npm run build && npm test`。

### 7. 错误写法与正确方式

错误：把顶部画布图片模型直接写入 `grid_node` 或派生编辑节点的 `settings.ai_config_id`（导致后续再切换顶部模型失效）、或偏好加载/失配期间静默回退账号默认模型发往 AI。正确：仅在用户显式指定单节点模型时写入节点 `settings`，跟随画布模型时通过 `resolve_canvas_model_id` 动态解析并以 `expected_config_instance_key` 双端锁死实例；前端未就绪或失配时显式拦截提示。

## 场景：无限创作画布 AI 导演全链路闭环（时间线、成片导出与资产入库）

### 1. 范围与触发

将短剧画布项目智能体白名单工具由 7 个扩展至 10 个，打通「读画布 → 建图/改节点/套模板 → 拓扑运行 → 时间线编排 → FFmpeg 导出成片 → 资产批量入库」全链路闭环；零数据库表变更与零 Alembic 迁移（保持 schema `0093` 与单书备份 v24）。

### 2. 接口与签名

| 工具 / 模块 | 契约 |
| --- | --- |
| `drama_canvas_get`（`read`） | 新增 `view="summary"\|"nodes"\|"sources"\|"timeline"`、`page`（1–200）、`page_size`（1–50）；全部视图严格控制在 `<= 7200` 字符预算（低于 `runner.py` 8000 字截断线），补充 `duration_ms`、`script_shot_count`、`available_sources.shots` / `totals` 与 `timeline` 摘要；`note` 便签严格走字段白名单，绝不向模型暴露标题与正文 |
| `drama_canvas_set_timeline`（`small`） | 支持 `auto_collect_videos`/`auto_collect_audios`/`auto_collect_subtitles` 或显式三轨覆盖；与前端 `model.ts` 共享严格全序 `(rank, floor(y/80), x, y, id)`，支持 `transition_ms=0` 硬切 |
| `drama_canvas_export`（`task`） | 仅做本地 FFmpeg 渲染（非 AI，不消耗模型额度），受理走 `require_task_admission_open` 与 `CanvasExportHandler`；要求时间线先非空，建议先确认 `set_timeline` 再发起 `export`；执行返回 `{canvas_id, export_id, task_id, task, ...}` 并在提交后触发 `engine.notify_queue_changed()` |
| `drama_canvas_sync_assets`（`small`） | 批量将画布就绪图片/视频/拆镜结果同步回**同剧已有**的 `look`/`scene`/`prop`/`shot`/`episode_shots`（严禁自动创建目标）；默认图片 `select=True`、分镜视频 `select=False`、`episode_mode="append"`；单批最多 30 项 |
| 两阶段无锁媒体暂存 | `app/media/service.py` 新增 `copy_staged`（独立短事务预留 `pending` + 无锁传输）、`promote_staged`（业务锁内 CAS 原子推进 `ready`）、`discard_staged`（将残留 `pending` 置 `deleting` 交清理器回收） |
| 前端导出生命周期 | `exportController.ts`（`CanvasExportController`）托管于 `CanvasPage.tsx`，跨底部时间线折叠/重开保活，挂载自动从 `taskApi.list({project_id, kind: 'drama.canvas_export', active: true})` 恢复活跃任务，按 `canvas_id` + `export_id`/`task_id` 精确匹配成片（单次 800ms 重试，不回退旧历史），完成后展示顶栏状态、底部「成片就绪条」与一次性 `MediaVideo` 自动播放弹窗（附下载 MP4） |

### 3. 数据、并发与执行契约

- **全员强制确认与禁止撤销**：全部 10 个 `drama_canvas_*` 工具在 `drama` 插件停用时彻底隐藏，且即使会话开启 `auto_execute=True` 也一律走提案确认卡；`_undo_changes` / `undo_turn` 与前端 `snapshotAgentTurn`（复用 `canUndoChange`）双向一致排除 `drama_canvas_*`，混合轮次撤销只撤回核心小说变更并给出跳过说明。
- **两阶段无锁暂存与防过期**：`decide_change` 在进入业务根锁前调用 `prepare_sync_assets_media` 经 `media_service.copy_staged` 拷贝独立媒体副本（预览阶段零物理拷贝），仅通过 `change_key` 匹配的 `ToolCtx.prepared_media` 交由锁内 `_op_sync_assets` 调用 `promote_staged` 与纯 DB 挂载（`canvas_media.attach_promoted_*`）；`finally` 恒以 `drain(discard_staged)` 回收未晋升 `pending` 项而不影响已晋升 `ready` 行。`prepare_sync_assets_media` 每次 `copy_staged` 后须立即提取标量 `id`（防止后续 `copy_staged` 结束只读事务的 `rollback()` 触发 ORM 过期导致 `MissingGreenlet`）。
- **底层修复与防回归**：`canvas_export.py` 对 `transition_ms` / `trim_start_ms` / `offset_ms` / `fade_in_ms` / `fade_out_ms` 改为显式 `is not None`，修复 `transition_ms=0` 被改写为 `400`；`canvas_writeback.py` 的 `replace` 模式在删旧 `DramaShot` 前强制执行 `media_lifecycle.require_idle` 与 `media_lifecycle.discard_shots`；`agent.py` 工具模式全部避开 `references._MODELS` 保留键并校验 Gemini SDK JSON Schema 兼容。
- **提示词与前端交互边界**：`agent.system.system.j2` 写入四阶段导演流程与 `set_timeline` → `export` 两步顺序引导；`AgentConversationView.tsx` 的空状态与进行中「导演快捷指令」下拉均严格置于 `!historySealed && writable` 内；`CanvasPage.tsx` 批处理 `DRAMA_CANVAS_AGENT_EVENT`，以 `refreshFromServerAsync(): Promise<boolean>` 守卫失败不强弹时间线，收到 `sync_assets` 自动调用 `reloadSources()`。

### 4. 校验与错误矩阵

| 条件 | 行为 |
| --- | --- |
| 空时间线直接调用 `drama_canvas_export` 或时间线存在已删/未就绪视频 | 预览拒绝（提示先用 `drama_canvas_set_timeline` 编排），不创建导出记录 |
| 系统处于排空（`task_admission_closed`）或同画布已有活跃导出 | 分别返回 503 / 409，保持原提案仍为 `proposed` 以便恢复后重试 |
| `drama_canvas_sync_assets` 指向跨剧/不存在目标，或同批对同一集同时 `replace` 与向旧 `shot` 传视频 | 预览直接 404/400 拒绝，零物理媒体拷贝 |
| 同一资产累计新增超出 `max_images_per_asset` / `max_videos_per_shot` | 预览阶段按「已有 + 同批增量」409 拦截 |
| 整集 `replace` 时存在活跃 `drama.merge` 或视频生成任务 | `media_lifecycle.require_idle` 返回 409，旧分镜与媒体完好 |
| `copy_staged` 中途异常或 `coordinator.commit` 后回执丢失 | 前者立即将已暂存 `pending` 置 `deleting` 零孤儿；后者已晋升 `ready` 媒体不受 `discard_staged` 误删 |
| 协作者撤权后尝试确认画布提案，或尝试直接撤销 `drama_canvas_*` 变更 | 分别返回 404/409 与 400 拒绝 |

### 5. 正常、基本与异常示例

正常：用户在空画布点击「一句话四阶段导演模式」快捷指令，按提案依次确认建图、产图/视频、自动收集时间线（展开底部时间线面板）、发起 FFmpeg 导出（自动接管顶栏与底部导出进度，完成后自动弹出 `MediaVideo` 成片播放并支持下载 MP4）以及批量同步资产至剧内造型/场景/分镜。基本：大画布（30+ 节点）默认 `summary` 保持 `<= 7200` 字不丢失 `timeline`/`available_sources`，按需翻页读取 `view="nodes"`/`"sources"`/`"timeline"` 且全程隐藏便签隐私内容。异常：慢存储拷贝资产期间跨项目写作提交不被阻塞；导出中折叠再展开底部时间线面板不中断轮询且不会误弹旧导出成片。

### 6. 必需测试

- 后端：`test_drama_canvas_m6_agent.py`（10 工具启用/停用隐藏、跨项目拦截、Gemini SDK schema 兼容）、`test_drama_canvas_ai_director.py`（预算与脱敏、6 排列全序不变性、`transition_ms=0`、自动音轨与字幕、导出排空/冲突/缺文件/协作者与撤权、资产入库配额/`replace` 生命周期/两阶段故障注入/慢存储跨项目无阻塞、混合轮次撤销、四阶段 E2E）、`test_drama_canvas_ai_director_postgresql.py`（隔离 PostgreSQL savepoint/锁验证，配置 `AINOVEL_POSTGRES_TEST_URL` 时执行）、`test_plugin_docs_consistency.py`。
- 前端：`exportController.test.ts`（fake timers 轮询、折叠保活、失序响应防旧覆盖、精准导出匹配与 800ms 单次重试、批处理合批）、`model.test.ts`（6 排列全序一致）、`taskState.test.ts`、`agentUI.test.ts`（3 新工具标签、快捷指令、`canUndoChange` 与混合轮次快照）、`noHardcodedColors.test.ts` 及 `@xyflow/react` 懒加载 chunk 隔离校验。

### 7. 错误写法与正确方式

错误：在业务根锁内直接调用 `media_service.copy` 做大文件 IO（阻塞并发写操作）、在连续 `copy_staged` 之后再读取前一个返回 ORM 对象的 `.id`（被后续 `rollback()` 过期触发 `MissingGreenlet`）、用 `transition_ms or 400` 导致 `0ms` 硬切失效、在 `runner._process_calls` 调用 `get_tool_for_db`（插件工具查 `plugins` 开启 PostgreSQL `REPEATABLE READ` 快照）后未调用 `finish_read()` 就 `yield _stage` 导致 `_lock_execution` 报 40001 并发冲突、或把导出轮询状态放在可折叠的 `CanvasTimelineDock` 内导致折叠即丢失完成通知。正确：锁外 `copy_staged` 立即提取标量 ID → 锁内 `promote_staged` + 纯 DB 挂载 + `finally: drain(discard_staged)`；时长参数一律使用 `is not None`；`get_tool_for_db` 后立即 `await finish_read()` 结束只读快照；`CanvasBuildGraphArgs` 批内连线在纯输入校验层提前给出明确角色提示；将 `CanvasExportController` 提升至 `CanvasPage` 统一管理生命周期，并在智能体同步后的 `fitView({ silent: true })` 静默免提交 `set_viewport` 防无谓推进 `revision`。

## 场景：轻量 WebGL 3D 导演台节点（`stage3d`）

### 1. 范围与触发

数据库迁移 `0094`（`0094_drama_canvas_stage3d.py`）扩展 `drama_canvas_nodes.type` CHECK 约束新增 `'stage3d'`、扩展 `drama_canvas_results.source` CHECK 约束新增 `'rendered'`，并在 SQLite `batch_alter_table(..., table_kwargs={"sqlite_autoincrement": True})` 重建期间经 `_sqlite_fk_guard` 保留外键与 `AUTOINCREMENT` 高水位；存在 `stage3d` 节点或 `rendered` 结果时拒绝降级回 `0093`。单书备份升级至 v25（`APP_SCHEMA = "0094"`），旧版 `< 25` 夹带 `stage3d` 或 `rendered` 在导入预览阶段拒绝；`sqlite_restore.py` 对 `revision >= 94` 执行去注释精确命名 CHECK 约束解析与 `AUTOINCREMENT` 双向校验。

### 2. 接口与签名

| 操作 | 契约 |
| --- | --- |
| 剧内角色源 | `GET /series/{sid}/canvas-sources` 扩展返回 `characters: [{id, name, default_look_id, media_object_id}]` 供 3D 人偶绑定同剧角色 |
| 离屏渲染上传 | `POST /canvases/{cid}/nodes/{nid}/stage3d-render`（`multipart/form-data`：`file` PNG ≤10MB + `meta` JSON ≤32KB）→ `201 CanvasStage3DRenderOut {canvas, node, result}` |
| `meta` 契约 | `{camera_id, channel:"clay"\|"depth", output_mode:"current_node"\|"new_node", rendered_scene_fingerprint, expected_revision?, spatial_summary, time_ms?, frame_label?, target_x?, target_y?, target_node_id?}` |
| 动画视频合成 | `POST /canvases/{cid}/nodes/{nid}/stage3d-render-video`（`manifest.py` 前置限额 `50MiB + MULTIPART_OVERHEAD`；`file` 为大端 20B 头 `S3DF` 帧包，逐帧 Pillow 尺寸/完整解码/格式一致/零多余字节校验 + `meta` 含 `fps:15\|24`、`duration_ms:500..10000`、`rendered_animation_fingerprint`、`client_request_id?`）→ `201 CanvasStage3DRenderOut`（派生 `video` 节点，`source="rendered"`） |
| 视频能力探测 | `GET /canvases/{cid}/stage3d/video-capabilities` → `CanvasStage3DVideoCapabilitiesOut`（返回画布当前视频模型的 `supports_first_frame`/`supports_last_frame`/`allowed_durations`/`aspect_ratios`，供前端能力感知自动建链） |
| 结构更新 | `POST /canvases/{cid}/ops`：`stage3d` 节点的 `settings.stage3d` 严格经 `canvas_stage3d.Stage3DSettings` 校验（最多 12 人偶 / 48 道具 / 12 机位，18 自由度关节含 3-DOF 肩关节，可选 `animation` 轨道含 0.5–10s 时长、15/24fps、每轨 ≤32 关键帧、5 种缓动；静态场景导出省略 `animation` 键保持 v25 零版本漂移）；同剧 `character_id` 校验，禁止跨剧绑定 |
| 空间提示词预览 | `GET /canvases/{cid}/nodes/{nid}/inputs` 返回 `spatial_prompts: string[]` 并将生效空间构图词（含 `frame_label` / `time_ms` 时刻标注）并入最终 `prompt` 与 `input_fingerprint` |

### 3. 数据、并发与执行契约

- **DAG 与运行守卫（含写锁防 TOCTOU）**：`output_kind("stage3d") == "image"`，禁止任何边连入 `stage3d`，禁止 `stage3d` 连入 `text`/`script`/`audio`。`stage3d` 节点与由其派生的 `image` 快照 / `video` 预演动画节点（`current_result.source == "rendered"`）作为固定 3D 构图/预演参考，显式 `/run` 及任务受理写锁内（`canvas_handler.py` 共享校验）均返回 400 拦截，整组/批量/过期重跑与智能体 `drama_canvas_run_nodes` 自动跳过；派生 `video(source="rendered")` 可直接加入多轨时间线与成片导出；`duplicate_node` 复制时剥离来源指纹并将 `source` 转为 `"uploaded"` 脱离 3D 过期追踪。
- **三阶段无锁上传与动画合成（`save_stage3d_render` / `save_stage3d_video_render`）**：Stage A 只读预检、FFmpeg 可用性检查与 `client_request_id` 幂等查重后释放事务 → Stage B 锁外流式读取 `S3DF`（50MiB 硬限）、逐帧解码验证、带客户端断连 250ms watcher 可取消的 `ffmpeg.encode_image_sequence_to_mp4` + `probe_duration` + `extract_poster`，分别调用 `store_staged` 写入视频与海报（`video_rows + poster_rows` 共 3 行）→ Stage C 写锁内重验权限、插件启用态、节点类型、权威机位、动画指纹与修订号，按 `expected_rows=video_rows + poster_rows` 原子 `promote_staged` 并落盘派生 `video` 节点；`finally` 恒以 `discard_staged` 回收未晋升暂存。
- **跨语言数值与三级指纹（`canvas_stage3d_anim.py` ↔ `stage3d/animation.ts`）**：统一使用纯整数帧数 `expected_frame_count`、半上舍入采样时间戳、正模最短角弧 `lerp_angle_deg`、边界安全机位投影 `safe_project_camera_position` 与无 epsilon 偏移的 IEEE 半偶数毫单位量化；提供静态机位指纹、单时刻帧指纹（`compute_stage3d_frame_fingerprint`）与整段动画指纹（`compute_stage3d_animation_fingerprint`），机位 A 改动与某时刻关键帧改动分别精确独立驱动对应派生图片/视频 `is_stale`。
- **空间提示词注入优先级**：派生 `image.settings.inject_spatial_prompt`（显式 bool） > 源 `stage3d.settings.stage3d.inject_spatial_prompt` > 渲染 `params` 快照 > 默认 `True`；服务端仅根据可信 `camera_name`/`focal_mm`/`aspect_ratio`、`frame_label`/`time_ms` 与结构化 `spatial_summary` 拼装受控构图词，不信任客户端任意自由长文本。
- **自然语言自定义搭景、编舞编译器与单书备份**：`AgentPageContext.drama_stage3d_node_id` 经同作品校验后向智能体注入带 0-based 索引的 3D 舞台与动画摘要；新增白名单小工具 `drama_canvas_design_stage3d`（仍严格走提案确认卡，preview 返回 `stage3d_draft` 供前端只读预览），支持 `mode="replace"`（定制人数/站位/朝向/同剧 `drama_character_id`/道具清单/机位景别）与 `mode="patch"`（显式索引增删改并保留未删对象 ID 与动画轨道），配合结构化 `choreography`（10 套武打动作片段 + 6 套运镜曲线）确定性展开为 ≤32 帧/轨关键帧时间轴，全工具经 `_gemini_schema` / Gemini SDK 验收；单书备份保持 v25（`APP_SCHEMA = "0094"`）无损往返 `animation` 轨道与 `character_id` 单次映射。
- **前端懒加载、60fps 播放与悬浮 AI 搭景面板**：`three`、`CanvasStage3DModal`、`Stage3DTimeline` 与 `Stage3DAgentDock` 严禁进入 `index-*.js` 与 `CanvasPage-*.js` 静态传递闭包；视口结构重建（`sceneStructureKey`）与 RAF 60fps 播放（`applyStage3DEvaluatedPose` 零几何体分配）解耦，播放态自动解绑 `TransformControls`；Depth 动画导出先全帧预扫全局 `[uNear, uFar]` 再渲染；`Stage3DAgentDock` 复用 `useAgentConversation` 协议与紧凑 `AIConfigSelect` 模型选择器，落实 `draft`/`savedBaseline`/`previewDraft` 三态隔离、`draftEpoch` 守卫、一次性版本绑定 6 重门禁自动确认、「场景已应用 / 轮次已结束」两阶段输入锁及可验证单步撤回；全部颜色托管于 `palette.ts`（`canvasStage3d` + `minimap.nodes.stage3d`），零硬编码色值。

### 4. 必需测试

- 后端：`test_drama_canvas_stage3d.py`（迁移 `0093 <-> 0094`、`sqlite_restore`、两阶段渲染、空间词、备份 v25）与 `test_drama_canvas_stage3d_animation.py`（跨语言黄金向量与边界数学、`S3DF` 逐帧安全防线与 `manifest` 50MiB 限额、真实 FFmpeg MP4 合成 + 3 行原子晋升 + `client_request_id` 幂等 + 失败零残留 + 时间线兼容 + 禁跑 + 复制脱离 + 时刻/机位独立过期、视频能力探测、`PageContext.drama_stage3d_node_id`、`drama_canvas_design_stage3d` `replace`/`patch`/编舞、`stage3d_fight_anim_shot` 与动画 v25 备份往返）；联跑 `test_drama_canvas_m6_agent.py`（11 工具 Gemini SDK 验收）、`test_drama_canvas_ai_director.py` 与 `test_drama_canvas_transfer.py`。
- 前端：`stage3d/stage3d.test.ts`（8 套静态动作、10 套动画片段、6 套运镜、Python 三级黄金指纹锁死、`S3DF` 打包、能力感知自动建链、`Stage3DAgentDock` 6 重门禁/两阶段锁/单步撤回状态机、动态目录全文件零硬编码色扫描）、`model.test.ts`、`exportController.test.ts`、`agent.test.ts`、`noHardcodedColors.test.ts`，以及构建产物 `dist/assets/` 有向静态传递依赖审计验证 `index-*.js` 与 `CanvasPage-*.js` 零泄漏。

## 场景：画布视频后配音对口型（`drama.canvas_lip_sync`）

### 1. 范围与触发

数据库迁移 `0095`（`0095_ai_config_lip_sync.py`）将 `lip_sync` 加入 `ai_configs.model_type`（含 4 组对口型服务商 `kling`/`sync`/`openai_compat`/`self_hosted_lipsync`）、`ai_usage_calls.model_type`、`ai_usage_prices.model_type`、`ai_external_jobs.kind`、`drama_canvas_model_preferences.lip_sync_config_id`（第 5 模型槽位）及全部相关 CHECK/外键约束；降级回 `0094` 前对 10 张关联表执行非空/残留拦截防有损回滚，`sqlite_restore.py` 对 `revision >= 95` 校验 0095 约束集。单书备份升级至 v26（`APP_SCHEMA = "0095"`），`_migrate_v25_to_v26` 拒绝 `< 26` 旧版备份夹带 `video_mode`/`lip_sync` 设置或普通 `video -> video`（`ref_type is None`）连线。

### 2. 接口与签名

| 操作 | 契约 |
| --- | --- |
| 对口型能力探测 | `GET /canvases/{cid}/lip-sync/capabilities?ai_config_id=<id?>` → `CanvasVideoLipSyncCapabilitiesOut`（返回可用状态、是否支持 `face_box`/`time_range`/`sync_mode`、支持的对齐策略、是否需要公网媒体地址、最大秒数与字节限额） |
| 发起对口型任务 | `POST /canvases/{cid}/nodes/{nid}/lip-sync`（body: `CanvasVideoLipSyncIn {audio_node_id?, face_box?, start_ms?, end_ms?, sync_mode?, output_mode: "new_version"\|"new_node", ai_config_id?, expected_config_instance_key?}`）→ `202 CanvasVideoLipSyncOut {canvas, node, task}` |
| 画布模型偏好 | `GET/PUT /canvases/{cid}/model-preferences` 扩展第 5 槽位 `lip_sync_config_id`（严禁将非 `lip_sync` 配置写入该槽位，且对口型任务严禁读取 `node.settings.ai_config_id`） |
| 上游输入预览 | `GET /canvases/{cid}/nodes/{nid}/inputs` 扩展返回 `video_nodes: CanvasUpstreamVideoItem[]` |
| 后台任务处理器 | `CanvasLipSyncHandler`（`kinds = ("drama.canvas_lip_sync",)`、`resume_after_interrupt = True`、`abort_status_aware = True`、`retryable = False`；`build_job` + `run` + `on_abort`） |

### 3. 数据、并发与执行契约

- **复用 `video` 节点与双模式 DAG**：不新增 `DramaCanvasNode.type`。支持两种模式：① 原地模式（在已有 `video` 节点上选定/连入 `audio` 节点，受理写锁内原子建环检并创建/更新真实 `audio -> video (role="audio")` 边，生成 `source="edited"` 新版本并保留原无声视频随时回退）；② 下游 DAG 模式（允许普通 `video -> video (role="default")`，单目标至多 1 条普通源视频边与 1 条 `audio` 边；`settings.video_mode = "lip_sync"`，纯参数 `settings.lip_sync = {face_box?, start_ms?, end_ms?, sync_mode?}` 严禁存节点 UUID）。
- **防反复重编码劣化**：原地对口型在 `result.params.source_video_result_id` 冻结原始无声视频结果 ID，二次改词重跑恒以原视频为源；若该原始结果已被删除则 fail-closed 返回 `409 (code="lip_sync_source_missing")`（前端弹窗引导另选源或派生新节点）。
- **指纹、过期与回切语义（`canvas_fingerprint.py`）**：`video_mode == "lip_sync"` 或 `current_result.params.fingerprint_kind == "lip_sync"` 时按对口型专属指纹计算（纳入源视频结果摘要、上游 `audio` 结果摘要及 `lip_sync` 参数）；上游改词重配音或调整 `face_box`/`start_ms`/`end_ms`/`sync_mode` 自动置 `is_stale = True`；原地模式下从对口型版本手动回切至原无声版本后按普通视频指纹评估，不误标 `is_stale`。
- **时间线去重与防误跑**：`video_mode == "lip_sync"` 节点调用普通 `/run` 明确 400 拒绝，整组/批量/过期重跑与智能体通过统一分发走对口型链路；自动收集时间线（`canvas_timeline.py` / `model.ts` `collectReadyVideoClips`）在下游普通 `video` 节点已就绪时自动排除被消费的上游无声源视频，仅纳入终端视频。
- **并发、占用与取消**：受理时锁定目标/源视频/源音频节点与关联 `DramaShotVideo`（活跃期禁止删除相关分镜/集/视频/画布结果，返回 409）；`task.input` 写入 `external_job_ids: [job_id]` 且处理器声明 `abort_status_aware = True`，取消运行中任务时 `on_abort` 透传 `terminal_status` 触发 `external_jobs.cancel_jobs()` 调用供应商 `cancel()`；`drama.canvas_lip_sync` 不可直接 `/tasks/{id}/retry`（409 拒绝），重跑统一走节点入口并重新预检预算与权限。
- **前端约束**：`CanvasVideoLipSyncModal`（及样式）条件懒加载为独立 chunk（不污染 `index-*.js` / `CanvasPage-*.js`），全链路零硬编码色值（仅 CSS 变量与 AntD token）；弹窗打开时在 `CanvasPage` `onKeyDown` 与 `<CanvasGraph shortcutsBlocked>` 双层拦截快捷键。

### 4. 校验与错误矩阵

| 条件 | 行为 |
| --- | --- |
| 向对口型接口或画布 `lip_sync` 槽位传入非 `lip_sync` 配置 | 400 拒绝，严禁静默回退默认或复用普通视频模型 |
| 供应商不支持 `face_box` / 时间区间 / 所选 `sync_mode` | 适配器 `validate()` 与前端弹窗均显式拒绝，禁止静默丢弃用户参数 |
| 云端 `kling`/`sync` 缺 `PUBLIC_BASE_URL`（本地磁盘）或创建时 `api_key` 为空 | 明确报错 400 拒绝；`self_hosted_lipsync`/`openai_compat` 允许空 Key 且支持 `clear_api_key=True` |
| 原地模式冻结源视频结果已删除 | fail-closed 返回 `409` 且 `code="lip_sync_source_missing"` |
| 单目标连入第 2 条普通源视频边或第 2 条 `audio` 边，或形成环路 | 前后端统一拒绝（`connectionCases.json` 共享用例锁死） |
| 活跃对口型任务期间删除目标/源节点结果、关联 `DramaShotVideo`/`DramaShot`/`DramaEpisode` 或尝试 `/retry` | 409 拒绝 |

### 5. 正常、基本与异常示例

正常：将已生成的角色正面特写视频与新配音的中文台词音频节点连入对口型弹窗（或通过下游 `video -> video` 节点），框选人脸并提交异步任务，生成 `source="edited"` 新版本，原无声视频保留在历史中可随时回切；修改台词重配音后下游自动标 `is_stale` 并一键重跑。基本：自托管 MuseTalk/LatentSync 服务无需 `PUBLIC_BASE_URL`，通过受控 `.tmp/lip_sync_staging` 暂存目录流式 multipart 上传，任务结束及 `media_cleanup.sweep` 定时清理残留目录。异常：运行中点击取消触发 `on_abort` 通知远端取消；协作者启用 `allow_owner_ai` 时费用准确计入作者账号与作品预算并按秒结算。

### 6. 必需测试

- 后端：`test_lip_sync_adapters_contract.py`（4 适配器载荷/状态映射/能力硬拒/取消/直传流式契约）、`test_drama_canvas_lip_sync.py`（迁移 `0094 <-> 0095`、`sqlite_restore`、10 表有损降级拦截、AIConfig 空 Key 与按秒计价、原地与下游 DAG 端到端、冻结源防劣化与 `409 lip_sync_source_missing`、修改台词过期重跑与回切不误报、终端视频时间线去重、单书 v26 往返与 v25 拦截、`on_abort` 取消、409 禁重试、忙碌期分镜/视频删除拦截、协作者 `allow_owner_ai` 计费、Gemini schema 兼容与 `media_cleanup.sweep` 孤儿暂存回收）、`test_drama_registration.py`、`test_drama_canvas_models.py`、`test_drama_canvas_ops.py`、`test_drama_canvas_transfer.py`。
- 前端：`lipSync.test.ts`（`video -> video` 连线与角色、`allowedTypesForPort`、`cloneLipSyncSettings`、工作流导出、`resolveLipSyncModelConfig` 隔离、`collectReadyVideoClips` 终端去重、`taskState` 三节点占用）、`model.test.ts`、`layout.test.ts`、`canvasModels.test.ts`、`CanvasModelBar.test.ts`、`UsageLedgerViews.test.ts`、`aiConfigs.test.ts`、`kb.test.ts`、`noHardcodedColors.test.ts`。

### 7. 错误写法与正确方式

错误：对口型任务回退读取 `node.settings.ai_config_id`（误把普通视频生成模型发给对口型）；处理器漏写 `abort_status_aware = True` 导致 `on_abort` 取消时收不到 `terminal_status` 跳过远端取消；`_migrate_v25_to_v26` 校验 `video -> video` 未排除 `ref_type == "shot"` 误杀旧版分镜引用边；`media/cleanup.py` 读取不存在的 `MediaStorageLocation.config` 导致 `sweep()` 抛 `AttributeError`。正确：对口型模型独立走 `lip_sync` 类型与 `lip_sync_config_id` 槽位；显式声明 `abort_status_aware = True` 并在 `task.input` 登记 `external_job_ids`；仅将 `ref_type is None` 的 `video -> video` 归为 v26 新边；本地暂存根目录统一取 `db.info.get("media_settings").media_dir`。

## 场景：画布三模式音频（TTS / BGM / SFX）与音频模型细分槽位

### 1. 范围与触发

数据库迁移 `0096`（`0096_audio_music_sfx_pricing.py`）在 `drama_canvas_model_preferences` 新增可选 `audio_bgm_config_id` / `audio_sfx_config_id` 两列（外键 `ai_configs.id ON DELETE SET NULL` + 索引），同时落地音频三单位计价与用量列（见 [ai-usage.md](./ai-usage.md)）。复复用既有 `audio` 画布节点，不新增 `DramaCanvasNode.type` 与 `AIConfig.model_type`；降级回 `0095` 前对 8 张关联表（`ai_configs`、`ai_model_prices`、`ai_usage_calls`、`drama_canvas_model_preferences`、`drama_canvas_nodes`、`drama_canvas_results`、`drama_canvas_workflows`、`tasks`）执行有损守卫并清理 JSON 中的 `null` 音频键。单书备份升级至 v27（`APP_SCHEMA = "0096"`）。

### 2. 接口与签名

| 操作 | 契约 |
| --- | --- |
| 节点音频参数 | `CanvasNodeSettings` 新增 `audio_mode: "tts"\|"bgm"\|"sfx"`、`instrumental: bool`、`style_tags: list[str]`（≤10 项）、`prompt_influence: float`（0–1）、`loop: bool`，并放宽 `audio` 节点的 `duration_seconds`（严格有限数值，拒绝 `bool`/字符串/NaN/Inf：`bgm` 3–300s、`sfx` 0.5–30s、`tts` 禁止；`video` 仍为严格整数且受分镜时长上下限约束） |
| 画布模型偏好 | `GET/PATCH /canvases/{cid}/models` 新增可选 `audio_bgm` / `audio_sfx` 槽位（仅接受 `model_type="audio"` 配置，`expected_instances` 同享防 ID 复用守卫）；前端顶栏维持 5 主槽位，在「音频 / 配音」旁通过 Popover 展开「配乐/音效」细分配置 |
| 节点路由优先级 | `node.settings.ai_config_id` > 模式子槽位（`audio_bgm` / `audio_sfx`） > 画布主 `audio` 槽位 > 账号/作者默认 `audio` 配置；子槽位配置失配时前端 fail-closed 拦截，不静默回退主槽位 |
| 智能体工具 | `AgentNodeSettings` 同步扩展 5 个音频字段并通过 Gemini SDK JSON Schema 校验 |

### 3. 数据、语义隔离与并发契约

- **严格按模式隔离与时长域解耦**：`validate_node_settings("audio", ...)` 互斥校验三模式参数（切换模式时前端通过 `buildAudioModeSwitchSettings` 清理不兼容字段、仅保留 `ai_config_id`）；服务层 `validate_duration_settings(node_type, settings, ...)` 按节点类型隔离校验，`duplicate_node` / 工作流模板 / 智能体不再把短剧分镜时长上限误套在 BGM/SFX 节点上。
- **结果模式冻结（权威来源）**：生成（`canvas_handler.py`）与本地上传（`canvas_media.py`）均在 `DramaCanvasResult.params["audio_mode"]` 冻结产出时的模式（SFX 同时冻结 `params["audio_options"]["loop"]`）；切换节点 `audio_mode` 或参数自动触发 `is_stale=True`，但在重新生成前，已产出结果的下游语义（一键加入时间线、自动收集音轨、字幕提取、对口型校验）一律以当前选定结果的冻结模式为准。
- **下游语义隔离**：字幕提取（前后端 `extractUpstreamDialogueForClip`）自动跳过冻结模式为 `bgm` 或 `sfx` 的音频节点，防止配乐提示词误入字幕；对口型接口（`canvas_lip_sync_handler.py` 与 `CanvasVideoLipSyncModal.tsx`）仅允许冻结模式为 `tts` 的音频节点，选中 `bgm`/`sfx` 返回 `400` 且 `code="lip_sync_audio_mode_invalid"`。
- **一键加入时间线与 409 并发保护**：音频节点与右侧详情提供「加入时间线」入口，按冻结模式填充默认音轨参数（`bgm`: `volume=0.35`, `fade_in_ms=500`, `fade_out_ms=800`, `loop=true`；`sfx`: `volume=1`, `loop` 取冻结值；`tts`: `voiceover`, `volume=1`），同节点同类型去重高亮并严格守卫 50 条音轨上限；`model.ts` `replayOpsOnServer` 对 `set_timeline` 执行基线比对——服务端未变直接重放，服务端已被修改时仅对「纯音频轨追加（目标节点仍存在且合并后 ≤50 条）」安全自动合并，其余时间线并发改动明确报冲突，严禁静默覆盖他人编辑。

### 4. 必需测试

- 后端：`test_audio_providers_contract.py`、`test_ai_usage_audio_pricing.py`、`test_drama_canvas_audio_music_sfx.py`（严格模式校验、Gemini schema、三模式生成与 `audio_bgm`/`audio_sfx` 路由回退、冻结模式与 `is_stale`、字幕/对口型隔离、自动时间线、单书 v27 往返与 v26 夹带拒绝、迁移 `0095 <-> 0096` 8 表降级守卫与 `sqlite_restore` 双向校验）。
- 前端：`AIConfigPage.test.ts`、`UsageLedgerViews.test.ts`、`canvasModels.test.ts`、`CanvasModelBar.test.ts`、`subtitles.test.ts`、`model.test.ts`（含冻结入轨、深拷贝 `style_tags`、工作流导出与 409 `set_timeline` 并发矩阵）与 `noHardcodedColors.test.ts`。

## 场景：图像工坊专有抠图、AI 超分、蒙版羽化与分屏对比（`0097`）

### 1. 范围与触发

迁移 `0097` 在 `drama_canvas_model_preferences` 新增 `image_remove_bg_config_id`、`image_upscale_config_id`（`ai_configs.id ON DELETE SET NULL` + 单列索引），`CanvasImageEditRequest` 新增单次请求参数 `engine`、`scale`、`fidelity`、`feather_px`。任务 KIND 仍为 `drama.canvas`，节点类型仍为 `image`，结果仍为 `source="edited"`；输出方式、忙碌与引用保护、节点 settings 白名单不变，单书备份保持 v27（见[项目备份](./project-transfer.md#场景0097-只升-app_schema单书备份保持-v27)）。模型类型、适配器与通用协议见[媒体模型契约](./ai-media-models.md#场景图像后处理模型model_typeimage_tool专有抠图--ai-超分)，按次计价见[AI 用量](./ai-usage.md#场景图像后处理按次计价迁移-0097)。修改精修引擎分叉、超分倍率与保真度、羽化合成、抠图 / 超分子槽位、工坊等待与对比交互时检查本节。

### 2. 接口与签名

| 操作 | 契约 |
| --- | --- |
| 精修请求 | `POST /canvases/{cid}/nodes/{nid}/edit-image` 新增 `engine: "model"\|"tool" = "model"`、`scale: 2\|4 = 2`、`fidelity: float \| null = null`（0–1，`strict`、拒绝 NaN/Inf 与布尔）、`feather_px: int = 0`（0–64，`strict`）；响应仍为 202 `CanvasImageEditOut` |
| 画布模型偏好 | `GET/PATCH /canvases/{cid}/models` 新增 `image_remove_bg`、`image_upscale`，只接受 `model_type="image_tool"` 配置；`instances` / `expected_instances` 实例键守卫照旧。`CanvasModelKind` 增加两项，但前端不把 `image_tool` 放入 `CANVAS_MODEL_TYPES` 主列表 |
| 模型解析 | `canvas_models.resolve_canvas_model_id(db, canvas_id, actor_id, model_type, *, audio_mode=None, edit_mode=None)`；`model_type="image_tool"` 时按 `IMAGE_TOOL_SLOTS = {"remove_bg": "image_remove_bg", "upscale": "image_upscale"}` 只读对应子槽位，`SLOT_MODEL_TYPE` 两项映射到 `image_tool` |
| 精修服务（`services/canvas_image_edit.py`） | `TOOL_ENGINE_MODES = {"upscale", "remove_bg"}`；`edit_engine(edit_spec)`、`upscale_options(edit_spec) -> (scale, fidelity)`、`feather_radius(edit_spec)`、`source_size(edit_spec, *, required)`、`tool_plan(provider, model, edit_spec) -> ImageToolPlan`、`edit_result_params(edit_spec, plan)`、`postprocess_upscale(source, ai, scale=2) -> (bytes, mime)`（替代 `postprocess_upscale_2x`）、`verify_tool_output(image, mode, target_size) -> (bytes, mime, extra)`、`composite_feathered_inpaint(source, mask, output, feather_px) -> (bytes, mime, radius) \| None` |
| 任务处理器（`canvas_handler.py`） | `_expected_model_type(node_type, edit_spec)` 供 `admission_model_type_for`、`validate_and_claim`、`build_job` 共用；`_edit_job_options`、`_finish_image`；`CanvasJob` 新增 `engine`、`upscale_scale`、`upscale_fidelity`、`tool_prompt`、`tool_target_size`、`feather_px`、`result_params` |
| 前端 | `imageStudio.ts`（能力矩阵、请求字段、`studioReducer`、对比几何、`historyEditInfo`）、`ImageCompareSlider.tsx`、`CanvasImageCompareModal.tsx`；`useCanvasTasks.trackSubmittedTask(task, nodeId, aliases?) -> Promise<CanvasTaskOutcome>`；`CanvasPage.handleSubmitImageEdit -> {out, completion}` |

### 3. 数据、权限与执行契约

- **请求校验（`check_mode_options`，422）**：`engine="tool"` 只允许 `upscale` / `remove_bg`；专有抠图带非空 `prompt` 拒收「专有抠图不使用描述词，请清空后再提交」；非 `upscale` 携带 `scale != 2` 或非空 `fidelity` 拒收；非 `inpaint` 携带 `feather_px != 0` 拒收。各字段默认值对所有模式合法，旧客户端无需改动。
- **受理冻结（`start_image_edit`）**：`edit_spec` 只写适用键——`inpaint` 且 `feather_px > 0` 写 `feather_px`；`upscale` / `remove_bg` 写 `engine`；`upscale` 或专有引擎时从源图文件头读取并写 `source_width`、`source_height`；`upscale` 写 `scale` 与非空 `fidelity`；专有引擎且描述非空时写 `tool_prompt`（只发送用户补充描述，不发送重绘提示词）。锁内另写 `target_node_id` 与 `tool_target_size=[w, h]`。`build_edit_prompt` 仍产出非空描述（`validate_and_claim` 要求），生成模型引擎的超分措辞随 `scale` 与 `fidelity` 变化（≥0.7 或空为严格忠实，0.3–0.7 适度补充，<0.3 允许大胆重绘）。
- **4096 上限**：两种引擎的超分在受理时都计算 `upscale_target_size(src_w, src_h, scale)`；目标长边不大于源长边（源图长边已达 4096）时 400「源图长边已达 4096 像素上限，无法继续放大」。
- **专有引擎模型解析**：显式整数 `ai_config_id` → 画布对应子槽位（显式 `null` 与省略都走子槽位）→ `preflight_project_model(..., "image_tool")` 的账号默认或作者授权回退。全无时 400「尚未配置图像后处理模型，请先在「模型配置」中添加并设为默认」；指向非 `image_tool` 配置时 400「所选配置不是图像后处理模型」；`expected_config_instance_key` 不符时 409 `drama_model_changed`。不读取节点 `settings.ai_config_id`，不回退图片主槽位，也不写回 `apply_node_settings.ai_config_id`（只有 `engine="model"` 且显式选模时才写回）。
- **前端作者授权回退**：`canvasModels.resolveImageToolModel(..., ownerFallback)` 的顺序为显式 → 子槽位 → 本人默认 → 作者授权；仅当本人没有任何 `image_tool` 配置且 `useAIModelSource('image_tool') === 'owner'` 时返回 `aiConfigId: null`，由服务端解析作者授权模型并按作者计费。工坊此时提供「专有后处理模型（作者授权）」引擎，但默认仍为 `engine="model"`（作者可能未配置 image_tool，且费用归作者，需主动切换）；前端不知作者模型型号，能力按 `AUTHOR_DEFAULT_TOOL_CAPABILITY` 放开，不支持的组合由服务端以 `image_tool_capability` 拒收。
- **能力与描述词**：专有引擎在受理前与 `validate_and_claim` 锁内各调用一次 `tool_plan`，不满足即 400 `code="image_tool_capability"`；生成模型引擎仍用 `canvas_run.validate_image_model_capability`。描述词不能静默丢弃：专有抠图非空即拒收；超分只有通用协议（`openai_compat` / `self_hosted_image`，作为可选 `prompt` 发送）和 Stability `conservative` / `creative` 接收，其余模型（如 Stability `fast`）400「所选超分模型不支持补充描述」。前端 `imageStudio.ts` 的能力矩阵以 `supportsPrompt` 与服务端 `_tool_accepts_prompt` 对齐，`toolPromptAllowed` 为假时（专有抠图恒为假）禁用描述输入并提交空串（`studioRequestPrompt`），对不支持保真度的模型禁用保真度开关。
- **执行分叉**：
  1. `admission_model_type_for`：`edit_spec.engine == "tool"` 返回 `image_tool`，否则按节点类型；重试受理据此一致，否则会 409 `task_admission_changed`。
  2. `validate_and_claim`：类型等式、能力复核、`UsageCallIdentity(model_type="image_tool")` + `check_image_budget(count=1)`，并把 `edit_result_params` 写入结果 params。
  3. `build_job`：`_edit_job_options` 解析冻结参数，结构异常 409「图像精修参数已变化，请重新发起」；专有引擎缺 `tool_target_size` 同样 409。
  4. `run._gen_one`：专有引擎调用 `provider.remove_background(source, model, options=RemoveBgOptions())` 或 `provider.upscale_image(source, model, options=UpscaleOptions(scale, fidelity, prompt=tool_prompt))`，单次受 `AI_REQUEST_TIMEOUT` 约束，适配器已脱敏的错误文案直接作为结果失败原因；生成模型引擎调用 `generate_image` 后经 `_finish_image` 后处理。
  5. 存储、终态载荷与失败收尾复用原链路，运行期 `job.result_params[rid]` 在终态事务并入结果行 params。
  `character_sheet`、`camera_angle`、`lighting`、`inpaint`、`outpaint` 恒走生成模型引擎。
- **结果处理（`_finish_image`）**：专有引擎 → `verify_tool_output` 只复核不再规整（≤10MB、按文件头确定 MIME、抠图须有 Alpha、尺寸须等于 `tool_target_size`）；生成模型 + 超分 → `postprocess_upscale`（Lanczos 补足或收敛到目标；带 Alpha 存 PNG，否则 PNG 超 10MB 改 WebP，仍超限失败「超分结果超过 10MB，请改用 2x」）；生成模型 + 抠图 → 原泛洪抠图；`inpaint` 且 `feather_px > 0` → 羽化合成；其余原样。
- **结果 params 键**：受理快照原有 `edit_mode`、`from_object_id`、`from_result_id` 之外，`upscale` / `remove_bg` 写 `engine`；`upscale` 写 `scale`、非空 `fidelity`、`effective_scale`（专有引擎取规划，生成模型按源图尺寸计算）；羽化写 `feather_px`。运行期追加：专有引擎 `native_size: [w, h]`、`input_downscaled: bool`；羽化 `feather_applied: bool`，半径被收窄时 `feather_effective_px`。缺这些键的历史结果按 `engine="model"`、`scale=2` 理解。
- **羽化合成**：发给模型的仍是硬边蒙版（涂抹区 alpha=0）。服务端反相取涂抹强度并最近邻缩放到源图尺寸，权重 = `clip(2·(GaussianBlur(painted, r/2) − 127))` 再乘硬涂抹区：区外恒为 0，边界约为 0，向内约 `feather_px` 处达到 255；`Image.composite(output, source, weight)`。保留的重绘权重低于涂抹面积 25% 时（细笔触遇大半径）逐级减半半径。模型输出与源图宽高比偏差超过 4% 时返回 `None`，保留模型输出并记 `feather_applied=false`；`feather_px=0` 不合成，输出与旧版逐字节一致。
- **前端等待与对比**：工坊状态机 `editing → running → compare | failed`（`studioReducer`），迟到或过期轮次的完成事件忽略，卸载后不更新状态；运行中关闭即「后台运行并关闭」，只断开弹窗不取消任务。`trackSubmittedTask` 返回 `Promise<CanvasTaskOutcome{status, result, detail}>`：同一任务已被 `syncActiveTasks` 接续时复用其登记的 `outcome`，不能返回 `detached`；响应时已终态则 `result=null`，调用方按 `findTaskImageResult(results, task.id)` 从节点历史找回结果图。导演机位台与重打光调用方忽略 `handleSubmitImageEdit` 的返回值。
- **对比组件**：`ImageCompareSlider` 两层同框、顶层按 `splitClipPath` 裁切；分割线 `role="slider"`，←/→ 每步 2%（Shift 10%）、PageUp/PageDown 10%、Home/End 到两端；适应 / 100% / 200% 以结果图像素为基准并同步平移两层；透明结果棋盘格、分割线、手柄与标签颜色只取 `palette.canvasCompare`。历史入口 `CanvasImageCompareModal` 放在 `capabilities.canEdit` 之外，查看者可用；显示条件为 `historyEditInfo(item).canCompare`（`kind="image"`、`ready`、有 `media_object_id` 与字符串 `params.from_object_id`），标签显示模式、倍率、「专有引擎」与「未羽化」；源图媒体 404 显示「源图已删除，无法对比」。
- **顶栏子槽位**：`CanvasModelBar` 在图片槽位旁渲染 `ImageToolSubTrigger`（`data-subslot-trigger="image_tool"`），复用 `SubSlotSelector`，`configs` 只取本人 `model_type === 'image_tool'` 配置；失配态沿用「待确认 / 重读 / 清除」。工坊只有在本人有 `image_tool` 配置时显示「处理引擎」切换并默认专有引擎，否则只提供生成模型重绘。

### 4. 校验与错误矩阵

| 条件 | 行为 |
| --- | --- |
| 非抠图 / 超分使用 `engine="tool"`、专有抠图带描述、非超分带倍率或保真度、非局部重绘带羽化、倍率不是 2/4、保真度或羽化越界 | 422，受理前拒绝 |
| 源图长边已达 4096 | 400，两种引擎都拒收 |
| 没有图像后处理配置、所选配置不是 `image_tool` | 400，不回退图片主槽位或节点图片模型 |
| 配置被删除或替换（实例键不符） | 409 `drama_model_changed` |
| 不支持的倍率 / 保真度 / 描述、原生输出不足或过大、宽高比或输入超限 | 400 `code="image_tool_capability"`，受理与锁内复核一致 |
| 预算不足 / 查看者发起 / 运行中删除源节点或源历史结果 | 400 且零出站 / 403 / 409，与画布精修原规则一致 |
| 冻结参数结构异常或缺 `tool_target_size` | 409，提示重新发起 |
| 专有结果缺 Alpha、尺寸与目标不符、超过 10MB | 结果 failed 并保存安全原因，不回退泛洪抠图或插值 |
| 羽化时模型输出宽高比偏差超过 4% | 成功，保留模型输出，`feather_applied=false` |
| 重试专有引擎任务 | 按 `image_tool` 受理，沿用原模型绑定 |

### 5. 正常、基本与异常示例

- 正常：画布顶栏为「抠图」「超分」分别指定配置后，对 720p 首帧图发起专有 2x 超分，结果 2560×1440；4x 得到长边 4096 并记录 `effective_scale≈3.2`。弹窗完成后自动进入分屏，切到 100% 拖动分割线对比。
- 基本：账号没有图像后处理配置时，工坊只显示生成模型重绘，`engine` 默认 `model`，请求与结果和升级前一致；羽化 0 的局部重绘逐字节一致。
- 异常：Stability `fast` 带非默认保真度或补充描述在受理时拒收；专有抠图服务返回不透明 PNG 时任务失败并提示透明通道缺失；专有引擎执行后图片节点 `settings.ai_config_id` 保持原值。

### 6. 必需测试

- 后端 `test_drama_canvas_image_tool.py`：请求字段矩阵与默认值、专有抠图端到端且不写节点 settings、超分 `effective_scale` 与描述词规则、子槽位解析 / 缺配置 / 错类型 / 实例键 409 / 删除配置后不回退主槽位、重试按 `image_tool` 受理、预算拒绝、查看者 403、忙碌保护、协作者使用作者授权模型时作者付费、生成模型引擎超分提示词与 WebP 降级、4x `effective_scale`、羽化区外逐像素不变与边界平滑、羽化 0 一致、宽高比偏差跳过、三视图等模式恒走生成模型。回归 `test_drama_canvas_m3.py`（`postprocess_upscale` 新签名、默认行为不变）、`test_drama_canvas_photo_studio.py`、`test_drama_canvas_models.py`、`test_drama_canvas_transfer.py`。
- 前端 `imageStudio.test.ts`（目标尺寸与 4096、能力矩阵、请求字段、终态结果读取、状态机与迟到事件、对比缩放 / 平移 / 分割线 / 棋盘格、羽化预览、历史对比入口）、`canvasModels.test.ts`、`CanvasModelBar.test.ts`、`UsageLedgerViews.test.ts`、`noHardcodedColors.test.ts` 零豁免；构建后确认工坊与对比弹窗仍在画布懒加载分包内。真实浏览器手工走查与真实服务视觉效果须另行验收。

### 7. 错误写法与正确方式

```python
# 错误：对称高斯模糊整张蒙版再合成。涂抹区外的权重也会大于 0，区外像素被模型输出污染（违反「区外逐像素不变」）。
weight = painted.filter(ImageFilter.GaussianBlur(feather_px))

# 正确：只在涂抹区内侧过渡，再乘硬涂抹区，保证区外权重恒为 0。
blurred = painted.filter(ImageFilter.GaussianBlur(radius / 2))
weight = ImageChops.multiply(ImageChops.subtract(blurred, Image.new("L", painted.size, 127), scale=0.5), painted)
```

另一类错误：专有引擎读取或写回图片节点 `settings.ai_config_id`，或子槽位为空时回退图片主槽位，会把后续普通生图请求发给抠图服务或把图片配置发给后处理协议；重试时 `admission_model_type_for` 按节点类型返回 `image`，会被中央受理判为 409。正确做法是专有引擎只读子槽位与 `image_tool` 默认配置，并让受理、重试、锁内复核共用 `_expected_model_type`。

## 场景：V2V 动作迁移、运镜笔刷与视频画质增强（`0098`–`0099`）

### 1. 范围与触发

- **迁移 `0098`（`0098_drama_canvas_v2v_roles.py`）**：扩展 `drama_canvas_edges.role` CHECK 约束，新增 `motion_ref`（动作迁移参考视频）与 `style_ref`（视频重绘源视频），单书备份升级至 v28（详见 [project-transfer.md](./project-transfer.md#场景v280098与-0099-只升-app_schema)）。
- **迁移 `0099`（`0099_ai_config_video_tool.py`）**：在 `drama_canvas_model_preferences` 新增 `video_upscale_config_id` 与 `video_interpolate_config_id` 两列（`ON DELETE SET NULL` + 单列索引），同时扩展 `video_tool` 计费与外部任务台账约束（单书备份保持 v28，`APP_SCHEMA = "0099"`）。

### 2. 接口与签名

| 操作 | 契约 |
| --- | --- |
| V2V 连线角色 | `drama_canvas_edges.role` 支持 `default\|first_frame\|last_frame\|reference\|audio\|motion_ref\|style_ref`；前后端共享 `connectionCases.json` 校验同一目标视频节点至多 1 条 `motion_ref` 与 1 条 `style_ref`，且与 `lip_sync` 模式互斥 |
| 视频能力探测 | `GET /canvases/{cid}/nodes/{nid}/video-capabilities?ai_config_id=...` → 动态返回当前视频模型支持的 V2V、运镜预设、运动强度、主体绑定与运动笔刷能力（查看者或未选模型时返回安全默认值） |
| 节点原生视频参数 | `CanvasNodeSettings` / `AgentNodeSettings` 新增 `camera_control`（预设 + 6 轴分量）、`motion_strength`、`subject_refs`、`motion_brush`（`static_masks` + 至多 6 条 `dynamic_masks` 贝塞尔轨迹） |
| 画布视频工具子槽位 | `GET/PATCH /canvases/{cid}/models` 新增 `video_upscale`、`video_interpolate`（仅接受 `model_type="video_tool"`，`expected_instances` 守卫照旧）；前端顶栏保持 5 主槽位，在「视频模型」旁通过 Popover 展开「超分/插帧」配置 |
| 画质增强能力探测 | `GET /canvases/{cid}/video-enhance/capabilities` → `{local_ffmpeg_available, local_ffmpeg_max_duration_seconds, max_source_video_mb, has_public_media_url, upscale_tool, interpolate_tool}`，需 `content.read` |
| 发起画质增强 | `POST /canvases/{cid}/nodes/{nid}/enhance-video` → 202 `CanvasVideoEnhanceOut`（`{canvas, task, node, result}`），`kind="drama.canvas_video_enhance"`；请求 `{operation: "upscale"\|"interpolate", engine: "video_tool"\|"local_ffmpeg", target_resolution?: "1080p"\|"4k", target_fps?: 60, fidelity?, result_id?, output_mode?, ai_config_id?, expected_config_instance_key?}` |

### 3. 数据、权限与执行契约

- **运镜笔刷双端零漂移**：`CanvasMotionBrushModal` 独立按需懒加载（`CanvasMotionBrushModal-*.js`，不进主包与画布静态依赖），支持自由多边形主体涂抹与三阶贝塞尔运动路径编辑及静态锁定区域；双端共用弧长重采样算法并由黄金向量单测锁死逐像素一致；打开弹窗时在 `CanvasPage` 全局 `keydown` 与 `CanvasGraph.shortcutsBlocked` 双层屏蔽画布快捷键。
- **反伪 AI 缩放红线**：`operation="upscale"` 时禁止 `engine="local_ffmpeg"`（前后端均硬拒绝，后端 422），绝不用 FFmpeg resize 冒充 AI 视频超分。
- **双引擎与权限隔离（`CanvasVideoEnhanceHandler`）**：
  - `engine="local_ffmpeg"`（仅 60fps 插帧）：只需 `content.edit`，零 AI 权限与零模型配置即可使用；使用 FFmpeg `minterpolate=fps=60:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`，强制源时长 ≤60 秒、源帧率 <58fps（已接近 60fps 明确拒绝避免白跑），无音轨自动 `-an`、有音轨原样复制。
  - `engine="video_tool"`（1080p/4K 超分或云端 60fps 插帧）：需 `content.edit` + `ai.use`；模型按「显式选择 > 对应子槽位（`video_upscale`/`video_interpolate`） > 账号/作者默认 `video_tool`」独立解析，绝不回退 `video` 主槽位；受理前释放只读事务再做预算/能力/DNS 预检，锁内绑定 `ai_external_jobs(kind="video_tool")`；处理器设置 `non_ai_admission=True`、`abort_status_aware=True`，`should_resume_after_interrupt` 仅在存在 `external_job_id` 时返回 `True`；运行中取消通过 `on_abort` 通知远端 `DELETE` 取消。
- **FFprobe 真实产出验收与历史保留**：两种引擎生成结果在发布前均经 `verify_enhanced_video_metrics` 核验真实分辨率与帧率，不合格即失败不污染历史；合格后将 `output_resolution` 与 `output_fps` 写入 `DramaCanvasResult.params`，普通节点默认生成 `source="edited"` 新版本并保留原历史随时可回切，分镜引用节点强制派生新节点；运行期间同时锁定源与派生目标节点及源历史结果（删除返回 409）。
- **前端懒加载与体验**：`CanvasVideoEnhanceModal` 独立按需懒加载（`CanvasVideoEnhanceModal-*.js`），无硬编码颜色，双层屏蔽画布快捷键；节点卡片、右键菜单与右侧详情均提供「画质增强」入口，历史版本以金色标签展示 `1080p 超分` / `4K 超分` / `60fps 本地插帧` / `60fps 云端插帧` 及真实规格 Tooltip。

### 4. 必需测试

- 后端：`test_kling_video_adapter_contract.py`、`test_drama_canvas_v2v_kling.py`、`test_video_motion_brush.py`、`test_video_tool_providers.py`、`test_video_tool_migration.py`、`test_drama_canvas_video_enhance.py`（覆盖真实 FFmpeg `minterpolate` 24→60fps、422 硬拒 `upscale+local_ffmpeg`、`video_tool` 超分计费与预算、FFprobe 拒收假 720p 超分、409 忙碌保护、`on_abort` 远端取消、孤儿暂存回收与协作者 `allow_owner_ai` 回退脱敏）。
- 前端：`videoCapabilities.test.ts`、`motionBrush.test.ts`、`videoEnhance.test.ts`、`canvasModels.test.ts`、`CanvasModelBar.test.ts`、`UsageLedgerViews.test.ts`、`taskState.test.ts`、`model.test.ts`、`aiConfigs.test.ts`、`kb.test.ts`、`noHardcodedColors.test.ts`，以及构建产物双弹窗独立懒加载分包审计。

## 场景：画布多人实时协同编辑（WebSocket 增量同步、在线光标与提示性软锁）

### 1. 范围与触发

修改画布 WebSocket 房间接口（`app/plugins/drama/api/canvas_ws.py`）、房间管理器与提交后发件箱（`app/plugins/drama/services/canvas_collab.py`）、单机/Redis 总线（`app/plugins/drama/services/canvas_collab_bus.py`）、插件 WebSocket 路由挂载（`app/plugins/registry.py`、`app/main.py`）、`CanvasOpsRequest.client_id`、各画布写接口发件箱埋点或前端协同客户端（`collab.ts`、`useCanvasCollab.ts`、`controller.ts::applyRemoteOps`、`CanvasCollabBar.tsx`、`CanvasCollabCursors.tsx`）时，须遵守本契约。零数据库结构变更（保持 Alembic `0099` 与单书备份 `v28`）。

### 2. 接口与签名

| 模块 / 入口 | 契约 |
| --- | --- |
| WebSocket 房间端点 | `WS /api/v1/plugins/drama/canvases/{cid}/ws?client_id=<opt>`；经 `manifest.py` 纳入 `drama` 路由，由 `main.py` 区分纯 HTTP / 纯 WS 路由器挂载，不改 `PluginManifest` 字段 |
| `CanvasOpsRequest.client_id` | 可选字符串（1–64 字符），随 `POST /canvases/{cid}/ops` 透传至 `ops_committed.client_id` 供发起端去重自回声 |
| `CanvasCollabManager` | 挂载于 `app.state.canvas_collab` 及 `sessionmaker.info["canvas_collab"]`；管理 8 席位色槽分配、按 `user_id` 聚合在线成员与软锁、`watch_member` 成员变更唤醒及 `publish_committed_events` |
| `CanvasRoomBus` | `InMemoryCanvasRoomBus`（`REDIS_URL=""` 默认零外部依赖）与 `RedisCanvasRoomBus`（`REDIS_URL` 非空时启用：动态 `ainovel:drama:canvas:{cid}` 与 `ainovel:drama:collab_control` Pub/Sub + `ainovel:drama:canvas:{cid}:presence` Hash，60s TTL 与 30s 僵尸过滤惰性 `HDEL`） |
| 事务提交后发件箱 | `install_session_outbox_hooks()` 幂等监听 SQLAlchemy `Session` `after_commit` / `after_rollback` / `after_soft_rollback`；通过 `queue_ops_committed`、`queue_canvas_changed`、`queue_canvas_task_event` 仅在真实提交后发布广播，回滚/409/422 零广播 |
| 前端引擎与控制器 | `CanvasCollabClient`（纯 TS、经 `buildUrl` 构造 WS URL、50ms leading+trailing 节流、15s 心跳、指数退避重连、终态码停连）+ `CanvasSyncController.applyRemoteOps`（忽略自回声/旧版本/远端 `set_viewport`、在途 `inFlightOps` 缓冲、连续增量前推 + `replayOpsOnServer` 无感自动重放、版本缺口触发 `onRevisionGap`） |

### 3. 数据、权限与并发契约

- **双层同步与零迁移**：瞬态层（`cursor`、`drag_preview`、`node_focus` 提示性软锁）不落库、不递增 `DramaCanvas.revision`；持久层继续以服务端权威 `DramaCanvas.revision` + `POST /ops` 为唯一事实来源，`apply_ops` 按 `exclude_unset=True` 仅广播真实改动字段与 `stale_map`，外带变更（重命名、删除、批注、上传、任务入队与终态、分镜/宫格）通过 `canvas_changed` 通知同房间刷新。
- **成员准入与只读查看者策略**：握手仅放行作品 `owner` 与已接受邀请的协作者（`editor` / `viewer`）；**非成员系统管理员返回 `4404` 不进入房间亦不展示在线头像**。`viewer` 在在线列表中展示并带「只读」角标，正常接收下行实时更新，但服务端严格拒绝除 `ping` 外的一切上行帧（返回 `error(code="project_readonly")` 且零广播），前端客户端侧亦静默拦截上行状态帧。
- **防 CSWSH 与短生命周期会话**：Cookie 鉴权且携带 `Origin` 时在 `websocket.accept()` 前校验 `Origin`（同源 Host、`PUBLIC_BASE_URL` 或 `CORS_ORIGINS`），不匹配直接以 `1008` 拒绝且不接触数据库。握手与定期/唤醒复验均使用独立短生命周期 `async with sessionmaker() as db:`，绝不在长连接期间持有 DB 连接。
- **毫秒级降级/撤权与零泄露**：同时订阅 `task_engine.peer_wakes.watch_member`、`canvas_collab.watch_member`（跨实例经 `ainovel:drama:collab_control` 唤醒）与 2.0s 兜底复验；每次向协作者下发权威内容帧（`ops_committed` / `canvas_changed`）前强制复验权限。`editor -> viewer` 降级先清空软锁并下发 `permission_changed(reason="role_downgraded")` + `4403`；撤权/停用/递增 `token_version`/停用插件立即以 `4404`/`4401`/`4403` 断开且绝不泄露后续帧；合法协作者在画布被删时先核验项目成员身份有效后再投递 `canvas_changed(reason="deleted")` 并以 `4404 canvas_deleted` 关闭。
- **提示性软锁与多人视口解耦**：节点软锁仅叠加主题席位色边框（`palette.canvasCollab.seats[0..7]`）与「某某正在编辑」胶囊及详情页信息提示，绝不硬禁用控件；同节点同字段并发冲突无缝降级至三方合并面板。协作者会话或多人在线时 `onMoveEnd` 不入队 `set_viewport`（避免平移缩放递增全局 `revision`）；多人在线时拖拽/缩放/连线以 `{ immediate: true }` 即时冲刷，连续打字维持 450ms 防抖。

### 4. 校验与错误矩阵

| 条件 | 结果 |
| --- | --- |
| Cookie 鉴权跨站非法 `Origin` | `accept()` 前直接 `1008 origin_not_allowed` |
| 未登录 / 无效 JWT / 账号停用 / `token_version` 变更 | `4401 unauthorized` |
| `drama` 插件停用 | `4403 plugin_disabled` |
| 画布不存在 / 非成员 / 非成员管理员 / 权限被撤销 | `4404 not_found` / `access_revoked` |
| `editor` 运行中被降级为 `viewer` | 清除软锁，发送 `permission_changed(role="viewer", can_edit=false)` 并关闭 `4403 role_downgraded` |
| `viewer` 发送 `cursor` / `drag_preview` / `node_focus` | 返回 `{"type": "error", "code": "project_readonly"}`，零广播 |
| 单帧超过 256 KiB / 非法 JSON / 非有限或越界坐标 / `drag_preview` 超 200 项 | 返回对应 `error` 帧并丢弃，不踢断合法连接 |

### 5. 正常、基本与异常示例

- 正常：作者与编辑者同开画布，拖动节点时对方实时收到 50ms 预览与落库 `ops_committed`，在各自节点输入互不弹 409 冲突条；只读查看者在顶栏带「只读」标识实时观看同步画面。
- 基本：未配置 `REDIS_URL` 的单进程部署自动使用 `InMemoryCanvasRoomBus`，反向代理未开 WebSocket 时顶栏柔和显示离线状态，既有 HTTP 乐观锁与三方冲突合并完整可用。
- 异常：作者在另一窗口将编辑者降级为查看者或撤权后，编辑者毫秒级收到通知并断开，软锁立即消失，撤权后提交的敏感文案零泄露。

### 6. 必需测试

- 后端：`test_drama_canvas_realtime_collab.py`（双编辑者在线/光标/拖拽/软锁/断连清理、`ops_committed` 局部补丁与 409 回滚静默、改名/批注/上传/任务/删除外带广播、只读查看者展示与上行拒收、安全矩阵含非成员管理员 `4404` / CSWSH `1008` / 插件停用 `4403`、毫秒级降级/撤权/token 递增零泄露、重连修订号追赶、双实例 `RedisCanvasRoomBus` Presence Hash + 30s 僵尸清理 + 跨实例控制唤醒）、`test_config_security.py`（`REDIS_URL` 校验与密码脱敏）、`test_feature_plugins_registry.py`、`test_plugin_docs_consistency.py`、`test_open_api.py`。
- 前端：`collab.test.ts`（握手、50ms 节流、查看者拦截、TTL 清理、退避重连与终态码停连）、`controller.test.ts`（`applyRemoteOps` 自回声/过期/无感重放/同节点冲突/在途缓冲/版本缺口）、`noHardcodedColors.test.ts` 及 `@xyflow/react` 懒加载分包隔离审计。

### 7. 错误写法与正确方式

- 错误：在路由/服务中尚未 `db.commit()` 就直接 `await bus.publish_room(...)`（事务回滚会向他人推送幽灵变更）；或在 WebSocket 路由函数里注入 `DbDep`（长连接占死连接池）；或在 `CanvasCollabCursors` 中订阅完整 `useViewport()`（每次平移触发全量重渲染）。
- 正确：全部持久化变更统一经 `queue_ops_committed` / `queue_canvas_changed` 写入 SQLAlchemy `after_commit` 发件箱；WebSocket 仅在握手与复验时开启短生命周期 `sessionmaker()`；`<ViewportPortal>` 光标与软锁层只订阅 `useStore((s) => s.transform[2])`（zoom）。

## 场景：画布图像工坊 SAM 智能选区（点击 / 框选，零迁移）

### 1. 范围与触发

修改画布智能选区能力探测与同步分割接口（`app/plugins/drama/api/canvas.py`、`app/plugins/drama/canvas_schemas.py`、`app/plugins/drama/services/canvas_image_segment.py`）、共享源图加载（`canvas_image_edit.load_canvas_image_source`）或前端图像工坊蒙版动作栈与智能选区交互（`CanvasImageStudioModal.tsx`、`imageSegment.ts`、`palette.ts::canvasSegment`）时遵守本契约。零数据库结构变更（保持 Alembic `0099` 与单书备份 `v28`，不给 `drama_canvas_model_preferences` 加列）。

### 2. 接口与签名

| 模块 / 接口 | 契约 |
| --- | --- |
| 零成本能力探测 | `GET /api/v1/plugins/drama/canvases/{cid}/image-segment/capabilities` → `CanvasImageSegmentCapabilitiesOut {available, default_config_id, using_owner_default, prompts, models}`，`Cache-Control: private, no-store` |
| 受控同步分割 | `POST /api/v1/plugins/drama/canvases/{cid}/nodes/{nid}/segment-image`；请求 `CanvasImageSegmentRequest {prompts: [point|box] (1..32), result_id?, ai_config_id?, expected_config_instance_key?}` → `CanvasImageSegmentOut {mask_data_url, width, height, input_downscaled, model_source}` |
| 公共源图读取 | `canvas_image_edit.load_canvas_image_source(db, series, src, result_id)`：普通图片节点、指定历史 `result_id` 与引用图片节点共用一套源图读取与体积守卫 |
| 前端纯函数与配色 | `frontend/src/plugins/drama/canvas/imageSegment.ts`（归一化坐标、框选防微抖、提示队列、能力门控、二值掩码提取）+ `palette.canvasSegment`（明暗双主题零硬编码色值） |

### 3. 数据、权限与执行契约

- **零迁移自动匹配优先级**：不新增偏好列。打开工坊且存在通用协议 `image_tool` 配置（`self_hosted_image` / `openai_compat`，自动跳过 `stability`）或满足作者回退条件时才探测 `GET /v1/images/capabilities`（4s 短超时、至多 8 个候选并发、外呼前显式 `db.rollback()`）。排序优先级为「画布 `image_remove_bg` 子槽位（若声明 `segment`）> 本人默认 `image_tool`（若声明 `segment`）> 其余支持配置」；未显式声明 `segment`（含 404/405/501、超时、畸形声明、仅 Stability 或查看者）一律返回 `available=False` 并隐藏前端入口。
- **协作者作者回退脱敏**：本人无 `image_tool` 配置且作品 `allow_owner_ai=True` 时，探测作者默认 `image_tool` 配置并仅返回 `{available: true, default_config_id: null, using_owner_default: true, prompts: [...], models: []}`，绝不泄露作者配置 ID、名称、模型名、地址或实例键。
- **受控同步分割与中途撤权拦截**：校验 `EditorUser`、画布写权限、`ai.use`、仅图片节点、`resolve_project_model("image_tool", for_update=True)`、`expected_config_instance_key` 防复用 409（`drama_model_changed`）与静态能力校验；外呼前 `db.rollback()` 释放事务锁；通过 `collaboration_ai_guard.for_http` + `prepare_provider(..., usage_kind="drama.canvas_segment")` 完成三层包装、预算预检与按次计量；外呼结束后二次核验蒙版（`verify_segment_mask_output` 保证与源图精确同尺寸、单通道 `L` 硬边非空 PNG），并在返回前复验 `require_project` / `revalidate_project_model` / `require_visibility_stamp` 防止中途撤权后泄露蒙版。不修改节点 `settings`、不新增 `DramaCanvasResult`、不递增画布 `revision`。
- **前端批量标记与离屏硬边二值合成**：局部重绘页采用「先组合标正/负点击点（支持右键 / Alt+左键快捷排除点）与框选矩形，点击『识别选区』或按回车发 1 次请求计 1 次费」模式。蒙版历史统一为有序 `MaskAction[]`（`stroke` / `segment_mask`），先在离屏覆盖画布按二值覆盖（`alpha ∈ {0, 255}`）重放全部画笔、橡皮、智能选区与反选，再统一着色为半透明红色预览，消除叠加深浅块；`exportMaskDataUrl()` 始终导出 100% 硬边（选中 `alpha=0`、保留 `alpha=255`）PNG，兼容纯智能选区（无手绘笔触）、画笔/橡皮混编修补、单步撤销/反选/清空与既有 0–64px 向内羽化合成；分割失败保留既有手工蒙版与待发送提示，不静默降级。

### 4. 校验与错误矩阵

| 条件 | 结果 |
| --- | --- |
| 非图片节点 / `prompts` 为空或 >32 / 坐标越界或布尔值 | `400` / `422`，零出站 |
| 选中 Stability 配置发起分割 | `400` `code="image_tool_capability"`，零出站 |
| `expected_config_instance_key` 与绑定实例不符 | `409` `code="drama_model_changed"` |
| 账号或作品预算不足 | `400` 提示预算不足，零出站 |
| 查看者发起探测 / 分割 | 探测 `200 {available: false}`（零探测），分割 `403` |
| 非成员发起探测 / 分割 | `404` |
| 外呼中途协作者被移除或撤权 | 返回前复验拦截 `403`/`404`，不返回 `mask_data_url` |
| 上游返回 404/422、彩色非灰度图、尺寸不符或全黑空选区 | `400` 脱敏提示；前端完整保留原手工蒙版与标记点 |

### 5. 正常、基本与异常示例

- 正常：在人物立于树林的图上点 2 个正向点 + 1 个背景负向点，点击「识别选区」以 1 次 `drama.canvas_segment` 计量获得贴合人物轮廓的单通道蒙版并叠加至蒙版栈，再用画笔补涂遗漏的佩剑并设 8px 羽化提交局部重绘，涂抹区外像素与原图逐像素一致。
- 基本：未配置或后端未声明 `segment` 时，局部重绘页与之前一致，只展示画笔与橡皮，不发出多余分割请求。
- 异常：多个通用后处理服务中某一个 404/超时，探测接口优雅忽略并保留可用服务；全部不可用时安全隐藏入口。

### 6. 必需测试

- 后端：`test_drama_canvas_image_segment.py`（Schema 边界、能力探测优先级/跳过 Stability/超时降级/零用量/查看者与陌生人/协作者作者回退零泄露、普通/指定历史/引用节点同步分割、账本 `drama.canvas_segment` 与 `drama.canvas` 区分及 `image_tool_count` 汇总、权限/409/预算/作者代付/中途撤权拦截、`SAM + 画笔 + 8px 羽化 Inpaint` 外区逐像素一致端到端闭环）、`test_image_tool_providers.py`、`test_image_tool_config_and_pricing.py`。
- 前端：`imageSegment.test.ts`、`usagePresentation.test.ts`、`noHardcodedColors.test.ts`（零豁免），构建校验主包不静态引入画布或工坊。真实自托管 SAM 服务轮廓贴合度与真实浏览器手工走查须另行验收。

### 7. 错误写法与正确方式

- 错误：把 SAM 蒙版直接半透明绘制在显示画布上再导出给 Inpaint，或在 `useEffect` 内同步调用 `setState(null)` 触发级联渲染，或将 `remove_bg`/`upscale` 的 `AiUsageCall.kind` 一起改成新值破坏既有断言。
- 正确：双画布管线先在离屏覆盖画布做严格的 `0/255` 二值合成再统一着半透明红显示，导出严格硬边蒙版；用带 `canvasId` 的派生状态替代 `useEffect` 同步重置；保持 `remove_bg`/`upscale` 为 `drama.canvas`，仅同步智能选区使用 `drama.canvas_segment`。
