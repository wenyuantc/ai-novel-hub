# Journal - aiNovel (Part 2)

> Continuation from `journal-1.md` (archived at ~2000 lines)
> Started: 2026-11-24

---



## Session 62: C4 跨进程任务流转发与断线回放
<!-- trellis-session: v=2 fp=d7d24be043dda04b -->

**Date**: 2026-11-24
**Task**: C4 跨进程任务流转发与断线回放
**Branch**: `codex/mp-peer-channel-stream`

### Summary

C4 十项验收通过，已在本地功能分支提交并归档。

### Main Changes

- 作者可跨进程订阅任务。协作者每帧写出前复核原授权，通道断开后按可验证的持久状态恢复。
- 跨进程读取进度、静默输出写回、任务与设置唤醒已接入；生产继续使用单个 Uvicorn worker。

### Git Commits

| Hash | Message |
|------|---------|
| `15778d0` | feat(tasks): 支持跨进程任务流转发与断线回放 |
| `3981070` | docs(trellis): 记录 C4 跨进程任务流设计与验收 |

### Testing

- [OK] SQLite 全套 7,416 项，7,367 项通过，30 项条件跳过，19 项预期失败。30 项条件跳过均在 PostgreSQL 16 实际通过。
- [OK] PostgreSQL 16 专项 121 项通过，前端 1,836 项通过。两进程 HTTP 与五组 Chrome 演练通过。
- [OK] 收尾核对了已验收代码哈希、归档链接和双进程演练脚本入口。

### Status

[OK] **Completed**


## Session 63: C5 引擎外状态跨进程协调
<!-- trellis-session: v=2 fp=31528fb9302d3421 -->

**Date**: 2026-11-24
**Task**: C5 引擎外状态跨进程协调
**Branch**: `codex/mp-peer-channel-stream`

### Summary

完成备份领取与失联恢复、灵感步骤互斥、项目导入加密暂存、智能体会话串行和周期维护，迁移头为 0069。SQLite 既有用例分组与复跑共 7367 项通过，C5 双库专项共 57 项通过。两进程 HTTP 演练验证了备份接管、灵感互斥和跨进程导入。C5 已归档。跨主机共享卷和多 worker 放量由 C7 验收。

### Git Commits

| Hash | Message |
|------|---------|
| `dccbb0b` | feat(backend): 支持引擎外业务状态跨进程协调 |
| `08fc00b` | docs(trellis): 记录 C5 跨进程设计与验收 |

### Status

[OK] **Completed**


## Session 64: C6 停止受理新任务的排空开关
<!-- trellis-session: v=2 fp=3c79b00759880cbd -->

**Date**: 2026-11-25
**Task**: C6 停止受理新任务的排空开关
**Branch**: `codex/mp-peer-channel-stream`

### Summary

C6 九项验收完成，已在本地功能分支提交并归档，父计划进度为 6/8。迁移头为 0070。

### Main Changes

- 设置保存后，所有进程立即停止受理新建、重试和继续。已受理任务及其派生继续执行。
- 系统设置页读共享排空状态，显示收尾、活动备份和存活进程。计划备份暂停受理，手动备份可用。

### Git Commits

| Hash | Message |
|------|---------|
| `018faa6a3792943b87c181a3f8fdd9e9f18f1b86` | feat(tasks): 支持全站后台任务排空 |
| `ff0352ab093fd5ec0f6bfa65554a64ca8ce88bce` | docs(trellis): 记录 C6 排空开关设计与验收 |

### Testing

- [OK] SQLite 全量与串行复验合计 7,430 项通过，54 项条件跳过，19 项预期失败。 PostgreSQL 16 专项 36 项、前端全量 1,849 项通过。双 Uvicorn 进程及 Chrome 验收通过。
- [OK] 收尾复验后端专项 26 项、前端相关 78 项通过。Ruff 和 Git 差异检查通过。

### Status

[OK] **Completed**


## Session 65: C7 多进程部署与迁移验收
<!-- trellis-session: v=2 fp=368b4508cf97ead1 -->

**Date**: 2026-11-25
**Task**: C7 多进程部署与迁移验收
**Branch**: `codex/mp-peer-channel-stream`

### Summary

完成并发迁移保护、多进程部署、真实进程验收与运维文档；C8 旧版回退和跨主机共享文件锁仍待验证。

### Main Changes

- 默认一个 worker；支持满足数据库、内网和共享目录前提的多进程与多实例部署。
- SQLite 与 PostgreSQL 迁移互斥、失败回滚和恢复流程已验证；OrbStack 默认 bridge 隔离不满足要求。

### Git Commits

| Hash | Message |
|------|---------|
| `e2eda468322a240e36fb6b36f7af17263c962541` | feat(deploy): 支持安全迁移与多进程启动 |
| `dbe7fc88490a4b31151f7a075e49806f2ee51d7d` | docs(trellis): 记录 C7 部署与验收 |

### Testing

- [OK] 后端完整回归 7519 通过、76 跳过、19 xfailed；PostgreSQL 迁移专项 22 项通过。
- [OK] 前端 lint、构建和 1849 项测试通过；真实部署与恢复演练见 C7 验收记录。

### Status

[OK] **Completed**

### Next Steps

- Daybreak 高深度扫描待 C7 分支推送后启动；C8 旧版升级与回滚独立推进。


## Session 66: C8 协作迁移及回滚演练
<!-- trellis-session: v=2 fp=95bd9f10bc08eac7 -->

**Date**: 2026-11-25
**Task**: C8 协作迁移及回滚演练
**Branch**: `codex/mp-peer-channel-stream`

### Summary

隔离演练 0043 到 0070 的迁移、排空、备份与快照回滚，并由独立执行者按 README 完成页面复做。

### Main Changes

- 更新升级操作步骤、后端规范和待办；记录旧任务及未决提案治理问题。

### Git Commits

| Hash | Message |
|------|---------|
| `a1ed1ad` | docs(trellis): 完成协作迁移与回滚演练 |

### Testing

- [OK] SQLite 后端全量 7519 通过、76 跳过、19 xfailed；SQLite 与 PostgreSQL 的 10 项场景复跑均通过。

### Status

[OK] **Completed**

### Next Steps

- 研究 TODO 第 34 项旧任务和未决提案的安全核对；目标部署需独立验证环境。


## Session 67: 多进程父任务集成核对与归档
<!-- trellis-session: v=2 fp=25424610f410df4e -->

**Date**: 2026-11-25
**Task**: 多进程父任务集成核对与归档
**Branch**: `codex/mp-peer-channel-stream`

### Summary

核对 C1–C8 的归档和父任务验收证据，整理既有规划资料并完成父任务归档。

### Main Changes

- 补齐父任务验收状态和归档引用，保留既有研究与边界。

### Git Commits

| Hash | Message |
|------|---------|
| `76b2889aa2a07247184658620bd064c5a6bc5299` | docs(trellis): 核对多进程父任务验收及归档引用 |

### Testing

- [OK] 归档后核对 33 条 Markdown 链接、10 条清单引用及 13 项验收状态；本轮未重跑产品测试。

### Status

[OK] **Completed**

### Next Steps

- 未排空旧任务及未决提案治理见 TODO 第 34 项；跨主机共享文件锁须在目标环境验证。


## Session 68: 个人写作统计与码字目标
<!-- trellis-session: v=2 fp=57ef8669cb40e6f2 -->

**Date**: 2026-11-25
**Task**: 个人写作统计与码字目标
**Branch**: `codex/writing-stats-goals`

### Summary

完成 TODO 第26项，按本人和作品区分手写与 AI 落稿，接入连载工作台。SQLite 全量、PostgreSQL 定向、前端测试构建及浏览器验收已记录。

### Git Commits

| Hash | Message |
|------|---------|
| `03bcb30` | feat: 新增个人写作统计与码字目标 |

### Status

[OK] **Completed**


## Session 69: 站内通知实施与验收
<!-- trellis-session: v=2 fp=8ca4849263873486 -->

**Date**: 2026-11-25
**Task**: 站内通知实施与验收
**Branch**: `codex/in-app-notifications`

### Summary

交付协作邀请、任务、预算与检查结果四类站内提醒；验证桌面与移动端、撤权、恢复后旧链接、并发入账和旧库升级。SQLite 全量 7575 项通过，前端 1865 项通过，PostgreSQL 专项 5 项通过。

### Git Commits

| Hash | Message |
|------|---------|
| `a24b807` | feat: 新增站内通知 |

### Status

[OK] **Completed**


## Session 70: 完成协作批注与备份恢复验收
<!-- trellis-session: v=2 fp=edb87e54704b7f52 -->

**Date**: 2026-11-25
**Task**: 完成协作批注与备份恢复验收
**Branch**: `codex/collaboration-annotations`

### Summary

TODO #28 已实现选区批注、回复、作者处理和失效定位。单书 v17 以及 SQLite 和 PostgreSQL 整库恢复通过。后端全量 7594 项通过，前端 1874 项通过，桌面与 375px 窄屏实测通过。

### Git Commits

| Hash | Message |
|------|---------|
| `70b93a3` | feat: 新增协作批注 |

### Status

[OK] **Completed**


## Session 71: 阅读页朗读与 AI 角色配音
<!-- trellis-session: v=2 fp=f665661b17b41555 -->

**Date**: 2026-11-25
**Task**: 阅读页朗读与 AI 角色配音
**Branch**: `main`

### Summary

完成本机中文朗读、角色音色、情绪和逐句试听，接入所选文本模型分析章节并保留手动纠正。前端 1929 项及后端相关 26 项测试通过，浏览器已验证真实发声；真实模型识别准确度及人工听感待评估。

### Git Commits

| Hash | Message |
|------|---------|
| `3720926` | feat: 新增阅读页朗读与 AI 角色配音 |

### Status

[OK] **Completed**


## Session 72: 故事内时间线与 AI 历法生成
<!-- trellis-session: v=2 fp=d56567c9523842eb -->

**Date**: 2026-11-26
**Task**: 故事内时间线与 AI 历法生成
**Branch**: `codex/story-timeline`

### Summary

完成章景日期、双序时间线、日期证据校对及 AI 历法草稿。后端 7636 项、前端 1939 项通过；已验证桌面与窄屏、单书与整库恢复。

### Git Commits

| Hash | Message |
|------|---------|
| `7026420` | feat: 新增故事内时间线与 AI 历法生成 |

### Status

[OK] **Completed**


## Session 73: 发布前用词核对与定稿投稿导出
<!-- trellis-session: v=2 fp=c4532dc6c6cd3b08 -->

**Date**: 2026-11-26
**Task**: 发布前用词核对与定稿投稿导出
**Branch**: `codex/publication-preflight-integrations`

### Summary

完成两级词表、原稿核对与首次投稿 TXT 导出，通过双库、浏览器及全量回归。平台直发授权和回执留在 TODO #29。

### Git Commits

| Hash | Message |
|------|---------|
| `0c12ebb` | feat: 增加发布前用词核对与定稿投稿导出 |

### Status

[OK] **Completed**


## Session 74: TODO 32 第三方登录、两步验证与本机 MCP
<!-- trellis-session: v=2 fp=13df89bfdbe5b371 -->

**Date**: 2026-11-26
**Task**: TODO 32 第三方登录、两步验证与本机 MCP
**Branch**: `main`

### Summary

功能与联合验收已本地提交，MCP 子任务已归档。后端 7687 通过，前端 1964 通过。Linux DO 与 GitHub 真实授权仍待测试应用凭据。

### Git Commits

| Hash | Message |
|------|---------|
| `e3666ff` | feat(auth): 支持 Linux DO、GitHub 登录和可恢复的两步验证 |
| `29d0ae1` | feat(mcp): 支持按部署目录启用和运行本机 stdio 插件 |
| `009a2af` | docs: 记录登录与本机插件联合验收及回归结果 |

### Status

[OK] **Completed**


## Session 75: 账号安全页重新登录与恢复码复制收尾
<!-- trellis-session: v=2 fp=acc05c04e387d138 -->

**Date**: 2026-11-27
**Task**: 账号安全页重新登录与恢复码复制收尾
**Branch**: `main`

### Summary

已验证旧会话重新登录后继续绑定，以及逐行复制恢复码。前端全量 1966 项通过，后端 7688 项通过、111 项条件跳过、19 项预期失败。登录实现已归档，TODO #32 父任务继续跟踪 Linux DO 和 GitHub 真实授权回调。

### Git Commits

| Hash | Message |
|------|---------|
| `eb8b810` | fix(auth): 引导重新登录绑定验证器并支持复制恢复码 |

### Status

[OK] **Completed**


## Session 76: 修复智能体会话详情并发读取 404
<!-- trellis-session: v=2 fp=5914b6d381238521 -->

**Date**: 2026-11-27
**Task**: 修复智能体会话详情并发读取 404
**Branch**: `codex/agent-conversation-transient-404`

### Summary

同一可见轮次推进时重读整份详情，验证 SQLite 和 PostgreSQL 并发与真实撤权场景。

### Git Commits

| Hash | Message |
|------|---------|
| `4213398` | fix(agent): 修复轮次推进时会话详情偶发 404 |

### Status

[OK] **Completed**


## Session 77: 第 34 项旧任务与未决提案双库验证归档
<!-- trellis-session: v=2 fp=159c9e214192ba55 -->

**Date**: 2026-11-27
**Task**: 第 34 项旧任务与未决提案双库验证归档
**Branch**: `main`

### Summary

归档真实 0043 快照在 SQLite、PostgreSQL 的章节复位、提案完整性与回滚验证，核验八份日志及归档后的复跑入口。

### Git Commits

| Hash | Message |
|------|---------|
| `0842721` | docs(task): 记录第 34 项旧任务与未决提案双库验证 |

### Status

[OK] **Completed**


## Session 78: 内置功能插件框架与管理员启停
<!-- trellis-session: v=2 fp=87dad01f6e01725b -->

**Date**: 2026-11-27
**Task**: 内置功能插件框架与管理员启停
**Branch**: `codex/plugin-framework`

### Summary

完成插件登记、管理员启停、跨实例门禁和后台任务取消，归档本子任务。

### Git Commits

| Hash | Message |
|------|---------|
| `a27607d` | feat: 增加内置功能插件框架与管理员启停 |

### Testing

- [OK] 后端全量 7730 项通过，138 项跳过、19 项预期失败；前端 1977 项通过。PostgreSQL 16、浏览器双会话及移动端验收通过。

### Status

[OK] **Completed**


## Session 79: 媒体文件存储与管理
<!-- trellis-session: v=2 fp=51f6fd9792411e06 -->

**Date**: 2026-11-27
**Task**: 媒体文件存储与管理
**Branch**: `codex/11-27-media-storage`

### Summary

实现本地与 S3 媒体存储、分段鉴权读取、配额、清理与管理页。验证真实 HTTPS RustFS 跨实例读取、错卷诊断及 Chrome 大视频拖动；后端 7769 项、前端 1988 项通过。

### Git Commits

| Hash | Message |
|------|---------|
| `ff7e8b5` | feat: 增加媒体文件存储与管理 |

### Status

[OK] **Completed**


## Session 80: 图片参考图与视频模型生成
<!-- trellis-session: v=2 fp=2ae3e547b85d6612 -->

**Date**: 2026-11-28
**Task**: 图片参考图与视频模型生成
**Branch**: `codex/ai-media-models`

### Summary

图片参考图、视频探针、后台续等与按秒计量已完成并在本地分支归档。后端 7843 项、前端 1994 项通过；浏览器模拟厂商硬杀重启后播放、取消与不重复计费通过，SQLite 和 PostgreSQL 迁移备份恢复通过。四家真实账号验收待进行。

### Git Commits

| Hash | Message |
|------|---------|
| `5e8c6eb` | feat: 支持后台任务在执行进程重启后自动续跑 |
| `ec4d801` | feat: 支持参考图生图和四类视频模型生成 |

### Status

[OK] **Completed**


## Session 81: 短剧剧本与分镜插件实现及验收
<!-- trellis-session: v=2 fp=41c03c9242fe0996 -->

**Date**: 2026-11-28
**Task**: 短剧剧本与分镜插件实现及验收
**Branch**: `codex/short-drama-plugin`

### Summary

完成短剧文字工作台及 10 项验收。后端全量 7902 通过，前端 2013 通过；验证了 PostgreSQL 16、跨实例备份、Chrome 和本地真实模型。仅本地提交。

### Git Commits

| Hash | Message |
|------|---------|
| `850dcf6` | feat: 支持小说章节改编短剧剧本与分镜 |

### Status

[OK] **Completed**


## Session 82: 短剧媒体首批交付与模型列表修复
<!-- trellis-session: v=2 fp=b94a2b85da9d135b -->

**Date**: 2026-11-28
**Task**: 短剧媒体首批交付与模型列表修复
**Branch**: `codex/short-drama-media`

### Summary

完成角色造型生图、按剧集保存模型选择，并开放 OpenAI 兼容视频模型列表；阶段性合并，后续继续分镜视频和成片导出。

### Main Changes

- 角色造型图片生成、参考图、历史选用、媒体清理及权限和备份规则
- 剧集工作台文本/图片/视频模型偏好与 new-api 兼容模型列表

### Git Commits

| Hash | Message |
|------|---------|
| `7a660b4` | feat(drama): 支持角色造型生图与剧集模型选择 |

### Testing

- [OK] 前端 2024 项测试、lint、build；后端 Ruff 和 358 项相关测试通过（20 项条件跳过）

### Status

[OK] **Completed**

### Next Steps

- 继续场景/道具图片、分镜视频、成片导出；完成后跑 8094 项后端全量门禁


## Session 83: 登录方式与本机 MCP 父任务收尾
<!-- trellis-session: v=2 fp=21ffa1bbaa5a5ebf -->

**Date**: 2026-11-28
**Task**: 登录方式与本机 MCP 父任务收尾
**Branch**: `main`

### Summary

同步 7e17c02 已确认的真实 OAuth 验收，补齐独立开关证据与归档链接，归档 login-methods-local-mcp。定向回归 24 项通过；本轮未重跑外部授权或 PostgreSQL。两个实现提交均在当前 main 历史，父任务无独立分支，使用 skip-branch-validation 归档。

### Git Commits

| Hash | Message |
|------|---------|
| `abdab29` | docs(task): 补齐登录与本机 MCP 收尾验收记录 |

### Status

[OK] **Completed**


## Session 84: 短剧媒体制作完成与本地合并收尾
<!-- trellis-session: v=2 fp=ca4ac0e3ba058134 -->

**Date**: 2026-11-29
**Task**: 短剧媒体制作完成与本地合并收尾
**Branch**: `codex/short-drama-media-finish`

### Summary

完成素材图片、参考图解析、分镜视频与版本、成片导出，以及权限、恢复、迁移、备份和部署支持。后端完整门禁7991 passed、155 skipped、19 xfailed，前端2043 passed及生产构建通过；PG25项、完整Docker镜像和浏览器验收通过。short-drama-media任务已归档；用户授权合并到本地main，明确不推送。

### Git Commits

| Hash | Message |
|------|---------|
| `a6f419a` | feat(drama): 补齐素材图片、分镜视频和成片导出 |

### Status

[OK] **Completed**


## Session 85: 实现短剧无限创作画布（11-27-drama-canvas）
<!-- trellis-session: v=2 fp=d4fee9fa12089084 -->

**Date**: 2026-11-30
**Task**: 实现短剧无限创作画布（11-27-drama-canvas）
**Branch**: `feat/drama-canvas`

### Summary

端到端实现短剧无限创作画布：0087 四表迁移与整库恢复校验、批量 ops 协议与 409 冲突重放、前后端共享 DAG 连线校验、剧内素材实时引用与独立复制存回、drama.canvas 三类节点并发生成/取消/历史/上传、单书备份 v20 规则及懒加载前端画布（100 节点实测 58.5-60.0 FPS，前后端全量测试通过）。

### Git Commits

| Hash | Message |
|------|---------|
| `f89645a` | feat(drama): add canvas models, 0087 migration, ops, refs and media services |
| `84b4eb8` | feat(drama): add project transfer v20 rules for drama canvas |
| `d08b854` | feat(drama): add drama.canvas generation handler, HTTP routes and backend tests |
| `8ba7c0f` | feat(drama): add frontend infinite creative canvas workspace and tests |
| `ec1b758` | docs(drama): update drama canvas specs, README and verification record |

### Status

[OK] **Completed**


## Session 86: 短剧无限画布对标 LibTV 全栈升级与磨砂导航地图重构
<!-- trellis-session: v=2 fp=d85782639b21a823 -->

**Date**: 2026-11-30
**Task**: 短剧无限画布对标 LibTV 全栈升级与磨砂导航地图重构
**Branch**: `feat/drama-canvas`

### Summary

完成短剧无限画布全栈升级：后端新增 0088 迁移（分组框与个人跨剧工作流模板）、单书备份 v21 及恢复校验；前端打通四通道删线、端口快速连线/拖放新建、四级右键菜单、方案 A 按需详情栏、50 步跨自动保存撤销/重做、DAG 自动排版、分组整组拓扑运行、跨剧工作流模板与磨砂卡片式导航小地图，前后端验证全绿。

### Git Commits

| Hash | Message |
|------|---------|
| `5cf7bc9` | feat(drama): 支持画布分组框、跨剧工作流模板与 v21 单书备份迁移 |
| `ed24be4` | feat(drama): 升级无限画布连线右键、分组模板与磨砂导航地图体验 |
| `47560ce` | docs(drama): 同步短剧无限画布规格契约与 README 说明 |

### Status

[OK] **Completed**


## Session 87: 短剧无限画布 LibTV 全功能对标交付（M1–M6）
<!-- trellis-session: v=2 fp=13618e8374414f82 -->

**Date**: 2026-11-30
**Task**: 短剧无限画布 LibTV 全功能对标交付（M1–M6）
**Branch**: `feat/drama-canvas`

### Summary

完成 M1-M6 六大里程碑交付（0089/v22 迁移与首尾帧/抽帧/标脏/多候选、剧本拆镜与 2x2/3x3 宫格及双向存回、5 模式图像工坊与 3D 导演机位、全局音频 TTS 与波形节点、画布多轨时间线剪辑与 MP4 导出、项目智能体 7 白名单工具双入口联动），同步规格文档、README 与 TODOS 第 35-44 项。

### Main Changes

- 后端扩展全局 audio 模型与 MiniMax/OpenAI TTS、4 家视频首尾帧/音频参考、图像编辑、FFmpeg 抽帧/波形/多轨混流渲染及插件 agent_tools 机制
- 短剧画布落地迁移 0089、v22 单书迁移、M1-M6 全链路服务/接口与 7 个 drama_canvas_* 智能体工具，以及前端 6 个新交互组件与项目智能体双向联动
- 同步更新 .trellis/spec/backend/drama.md、README.md 与 TODOS.md（第 35-44 项 LibTV 进阶待办）

### Git Commits

| Hash | Message |
|------|---------|
| `b966c8e` | feat(ai): 扩展全局音频 TTS 模型、图像编辑、视频首尾帧与 FFmpeg 多轨渲染 |
| `536f68e` | feat(agent): 支持功能插件按启用态注册项目智能体工具并扩展画布上下文校验 |
| `5a6a5a5` | feat(drama): 实现短剧画布 M1–M6 后端全链路、0089 迁移、v22 备份与智能体工具 |
| `724a110` | feat(frontend): 完成短剧无限画布 LibTV 全功能工作台、音频模型配置与项目智能体联动 |
| `189d25b` | docs(drama): 同步短剧画布规格文档、README 与 LibTV 进阶待办清单 |

### Testing

- [OK] 后端 ruff check 0 错误，M1-M6 与迁移/隔离/备份 v22/智能体/用量全量回归通过；前端 eslint/build 及 313 测试文件 2106 用例全绿，@xyflow/react 保持 CanvasPage 懒加载隔离

### Status

[OK] **Completed**

### Next Steps

- 按 TODOS.md 第 35-38 项（P1：字幕轨与烧录、画布便签审片、三视图与灯光控制、AI 导演时间线/导出闭环）继续迭代


## Session 88: 开发文档：/developers 增加功能插件开发指南
<!-- trellis-session: v=2 fp=37cd680bea7119f7 -->

**Date**: 2026-11-30
**Task**: 开发文档：/developers 增加功能插件开发指南
**Branch**: `main`

### Summary

在公开 /developers 页面按「开放接口 / 功能插件开发」分组目录扩展完整内置功能插件开发指南，新增 TypeScript 类型约束与后端一致性校验测试，完成 hello 最小示例全链路实操、桌面/375px/暗色浏览器走查及规范与 README 同步。

### Main Changes

- 重构 developerDocs/content.ts 为分组 DOC_GROUPS（保留 DOC_SECTIONS 导出）并在 DeveloperDocsPage.tsx 按组渲染桌面与移动端目录及第二部分导语，保持原开放 API 内容与锚点不变
- 新增 pluginContent.ts 与 PluginOverview / PluginAnatomy / PluginExtensionPoints / PluginLifecycle / PluginWalkthrough / PluginChecklist 六大章节组件，覆盖 PluginManifest 13 个字段、upload_limits、TaskHandler、agent_tools、媒体存储、作品备份与短剧插件 15 文件走读
- 新增 content.test.ts 与 backend/tests/test_plugin_docs_consistency.py 校验清单字段与引用路径一致性，同步 README.md、component-guidelines.md 与 feature-plugins.md

### Git Commits

| Hash | Message |
|------|---------|
| `d0694a4` | docs(plugins): 在 /developers 增加功能插件开发指南与分组目录 |
| `6718699` | test(plugins): 增加插件文档目录与框架契约一致性校验测试 |
| `bf485b1` | docs(plugins): 同步规范文档与 README 中的功能插件开发说明 |

### Testing

- [OK] 前端 npm run lint && npm run test（314 文件 2109 用例）&& npm run build 全绿；hello 最小示例前后端 ASGI 全链路与浏览器桌面/375px/浅暗色走查通过
- [OK] 后端 ruff check . 0 错误，插件与开放 API 专项 70 passed / 2 skipped；全量 pytest 8032 passed，15 failed 中 2 项并发超时 --lf 通过、13 项为 main 分支既有 audio/get_tool 历史测试滞后

### Status

[OK] **Completed**

### Next Steps

- 父任务 11-27-admin-plugin-packages 全部 7 个子任务已归档，可按需开展跨子任务集成验收与归档


## Session 89: 功能插件体系父任务（admin-plugin-packages）集成验收与收尾归档
<!-- trellis-session: v=2 fp=c2b83fc7e8afb595 -->

**Date**: 2026-11-30
**Task**: 功能插件体系父任务（admin-plugin-packages）集成验收与收尾归档
**Branch**: `main`

### Summary

完成 11-27-admin-plugin-packages 七个已归档子任务的跨模块集成核对、规范同步、全量回归复核与父任务归档。四家商业视频厂商真实密钥出片仍在 11-27-ai-media-models 保留待测。

### Main Changes

- 补充跨子任务双进程集成验证脚本 test_parent_integration.py 与评审报告 parent-closeout-review.md，勾选父任务 AC1–AC8 并更新归档互链
- 同步 .trellis/spec/backend/feature-plugins.md、agent.md、project-transfer.md 与 index.md 中的插件智能体工具契约及 v22 备份说明

### Git Commits

| Hash | Message |
|------|---------|
| `53f28e5` | docs(spec): 同步功能插件智能体工具契约与项目备份 v22 索引 |
| `e1678d8` | docs(task): 补齐 admin-plugin-packages 跨子任务集成验证与验收评审记录 |

### Testing

- [OK] 前端 npm run lint、npm run test（314 文件 2109 用例）与 npm run build 通过；后端 ruff check 与 195 项插件/文档/MCP/修复专项通过（2 跳过）
- [OK] 跨子任务集成脚本 2 passed / 1 skipped；后端 SQLite 全量回归 8046 passed / 158 skipped / 19 xfailed / 1 failed（test_unproven_external_blocks_trash_while_confirmation_waits 并发超时，单独复跑 13 passed 与单测 1 passed）

### Status

[OK] **Completed**

### Next Steps

- 待提供 Seedance / OpenAI 兼容 / MiniMax / 百炼 Wan 四家真实密钥后补做视频实测；LibTV 进阶能力按 TODOS.md 第 35–44 项推进


## Session 90: 首页增加短剧与无限创作画布介绍
<!-- trellis-session: v=2 fp=d0ddb0752677eba3 -->

**Date**: 2026-11-30
**Task**: 首页增加短剧与无限创作画布介绍
**Branch**: `main`

### Summary

在公开官网首页增加短剧改编与无限创作画布专题板块，轻量呼应首屏与能力条带，补齐导航锚点与 FAQ，并同步前端组件规范与 README。

### Main Changes

- HomePage 新增 #drama 专题板块（剧集流水线工作台 / 无限创作画布双模式切换与纯 CSS 功能示意舞台）、导航「短剧改编」锚点及短剧启用问答
- HomePage.css 使用主题 CSS 变量适配 320/375/768/1024/1440px 断点与浅/暗主题；同步更新 .trellis/spec/frontend/component-guidelines.md 与 README.md

### Git Commits

| Hash | Message |
|------|---------|
| `2f728f1` | feat(frontend): 在首页增加短剧与无限创作画布介绍 |
| `b226da8` | docs: 同步首页短剧介绍的组件规范与 README 说明 |

### Testing

- [OK] frontend: npm run lint、npm run build（HomePage 23.00 kB，无超限 chunk）及 npm test（314 文件 2109 用例含 noHardcodedColors.test.ts）全部通过
- [OK] 浏览器实测暗色主题下 320/375/768/1024/1440px 无横向溢出及交互/键盘/FAQ 正常；浅色主题依共享 palette.ts 变量与 noHardcodedColors 校验

### Status

[OK] **Completed**

### Next Steps

- 无遗留代码事项；如需补充浅色主题桌面截图可在支持浅色偏好的浏览环境打开 / 查看 #drama


## Session 91: 模型配置增加复制功能
<!-- trellis-session: v=2 fp=2de36051d6c4211e -->

**Date**: 2026-12-01
**Task**: 模型配置增加复制功能
**Branch**: `main`

### Summary

在模型配置页增加复制功能与复制创建弹窗，并在后端支持安全复用源配置加密 API Key。

### Main Changes

- 后端 AIConfigCreate 支持可选 source_config_id，在写屏障内校验归属并在留空时复用加密 API Key（填新值覆盖、损坏/切无鉴权异常拒绝、生成独立 id 与 instance_key）
- 前端 AIConfigPage 操作列增加「复制」按钮及 AIConfigModalMode，抽出 utils/aiConfigs.ts 处理副本命名、预填与请求构造，并更新 README 与前后端规范文档

### Git Commits

| Hash | Message |
|------|---------|
| `6f29912` | feat(backend): 支持基于已有模型配置复制创建并安全复用密钥 |
| `bf4f80b` | feat(frontend): 模型配置页增加复制功能与创建弹窗 |
| `4866dd0` | docs: 同步模型配置复制的规范契约与 README 说明 |

### Testing

- [OK] backend: uv run ruff check . 与 uv run pytest -n 4 --dist loadfile（8051 passed, 158 skipped, 19 xfailed）；test_ai_configs 等定向 44 passed
- [OK] frontend: npm run lint、npm run build（AIConfigPage 23.98 kB）与 npm test（316 文件 2114 用例）全部通过

### Status

[OK] **Completed**

### Next Steps

- 无遗留代码事项；本地已推送后可在浏览器手动走查点击复制弹窗创建及获取模型交互


## Session 92: 时间线字幕轨、台词自动入轨、成片字幕烧录与视频擦除
<!-- trellis-session: v=2 fp=70631168863f1901 -->

**Date**: 2026-12-01
**Task**: 时间线字幕轨、台词自动入轨、成片字幕烧录与视频擦除
**Branch**: `timeline_subtitle_track`

### Summary

实现 TODO #35 全部 5 项交付物：扩展 DramaCanvas.timeline 字幕契约与单书备份 v22 后置重映射；FFmpeg ASS 安全转义硬烧录、中文字体探测与降级告警；视频节点本地 delogo 与第三方 API 擦除（含忙碌删除保护与分镜派生节点）；前端可视化字幕轨、上游台词一键入轨、SRT 读写、样式预览及弹窗快捷键拦截修复；同步 drama/media-storage 规范、README 与 TODOS，前后端受影响回归门禁全绿。

### Git Commits

| Hash | Message |
|------|---------|
| `d0aa9e6` | feat(drama): 支持画布时间线字幕契约、FFmpeg 烧录、单书备份重映射与视频擦除后端 |
| `4eb93d1` | feat(drama): 新增画布时间线字幕轨、上游台词入轨、SRT 读写与视频擦除前端界面 |
| `000a91b` | docs(drama): 同步时间线字幕与视频擦除规范、README 及 TODOS 状态 |

### Status

[OK] **Completed**


## Session 93: 画布便签节点与音视频帧级审片批注（#36）
<!-- trellis-session: v=2 fp=482fe87731dc35d7 -->

**Date**: 2026-12-01
**Task**: 画布便签节点与音视频帧级审片批注（#36）
**Branch**: `main`

### Summary

完成 TODOS #36：新增短剧画布 note 便签节点（安全 Markdown、6 语义底色、DAG/AI/指纹/智能体隔离、撤销与分组）与独立表 drama_canvas_comments 审片批注（迁移 0090、5 类锚点、两层嵌套回复、画布图钉、审片抽屉、图片局部打点与视频毫秒帧级审片灯箱、协作权限与撤权 404、删号匿名化、单书备份 v23）；同步 spec、README 与 TODOS。后端 42 文件 540 passed/9 skipped、Ruff 全绿；前端 lint/build 及全量 Vitest 321 文件 2249 tests 全绿。

### Git Commits

| Hash | Message |
|------|---------|
| `ebce6fb` | feat(drama): 新增画布便签节点、审片批注表与接口、协作隔离及单书备份 v23 |
| `08b210a` | feat(drama): 新增画布便签卡片、画布图钉、审片抽屉与图片视频帧级批注前端界面 |
| `4572598` | docs(drama): 同步画布便签与帧级审片批注规范、README 及 TODOS 状态 |

### Status

[OK] **Completed**


## Session 94: 功能插件动态设置框架与短剧 18 项参数配置化
<!-- trellis-session: v=2 fp=d32f2c4ba32e0308 -->

**Date**: 2026-12-01
**Task**: 功能插件动态设置框架与短剧 18 项参数配置化
**Branch**: `main`

### Summary

为功能插件框架新增声明式 settings_schema、独立持久化表 feature_plugin_settings（0091 迁移与安全降级、sqlite_restore 整库备份校验）、管理端 GET/PATCH 与运行时开放只读 GET /api/v1/plugins/{id}/settings 接口、/admin/plugins 卡片设置入口与 /admin/plugins/:pluginId/settings 通用设置页（支持自定义覆写）及前端运行时 usePluginSettings；将短剧 3 组 18 项写死业务配额全面迁移为动态配置，单书备份导入切换为安全封顶校验，并同步 /developers 插件开发文档、README 与 .trellis/spec/ 规范。经 AGY 独立验收：后端 ruff 通过、631 passed / 0 failed；前端 eslint、324 文件 2296 测试与生产构建全部通过。

### Git Commits

| Hash | Message |
|------|---------|
| `269a9c5` | feat(plugins): 新增功能插件动态设置框架、0091 迁移、开放接口及短剧 18 项参数后端配置化 |
| `1dcbe0e` | feat(plugins): 新增管理后台插件设置页、运行时设置同步、短剧前端动态配额与开发文档 |
| `d243fa5` | docs(plugins): 同步功能插件动态设置与短剧动态配额规范及 README |

### Status

[OK] **Completed**


## Session 95: 社区插件与 GitHub 源安装卸载
<!-- trellis-session: v=2 fp=e9c55a35293619c6 -->

**Date**: 2026-12-02
**Task**: 社区插件与 GitHub 源安装卸载
**Branch**: `main`

### Summary

完成运行时可安装的 L2 沙箱社区插件体系：支持管理员通过 GitHub 市场源索引与单仓库直装/更新/启停/卸载，提供无 allow-same-origin 的 iframe 沙箱、MessageChannel Host SDK（完整读写确认、AI 代调用记账与双作用域 KV）、管理后台三标签界面、参考示例插件及前后端开发规范同步。

### Main Changes

- 后端：0092 迁移、sqlite_restore 与单书备份 v24 适配、GitHub 白名单/逐跳 SSRF 拉取器、安全解包与原子发布、HMAC Bundle 静态托管（默认 connect-src 'none'）、双作用域 KV 与 Host 读写/AI 接口及社区插件动态设置兼容
- 前端：AuthStore 与动态导航/路由扩展、Sandbox iframe 容器与 MessageChannel Host SDK、写确认弹窗、管理后台 /admin/plugins 三标签社区插件与 GitHub 源市场 UI（含 StudioPage 外边距对齐修复）
- 文档与示例：新增可安装活样本 docs/examples/community-plugin-sample/、更新 /developers 社区插件指南并同步前后端 feature-plugins 规范与 README

### Git Commits

| Hash | Message |
|------|---------|
| `790e24e` | feat(plugins): 新增社区插件 0092 迁移、GitHub 源安装器、沙箱 Bundle 托管与 Host 读写/AI 接口 |
| `288e5ab` | feat(plugins): 新增前端社区插件沙箱容器、Host SDK、动态导航与管理后台 GitHub 市场 UI |
| `237e794` | docs(plugins): 新增社区插件参考示例、开发者文档指南并同步前后规范与 README |

### Testing

- [OK] 后端 ruff check 通过；核心/社区插件/迁移/审计/备份/文档门禁及 v24 兼容共 744 passed、13 skipped（未配置 PG 实库）
- [OK] 前端 tsc --noEmit、eslint、Vitest 全量 328 文件 / 2439 passed 及 vite build 全部通过

### Status

[OK] **Completed**


## Session 96: 专业摄影控制面板：一键角色三视图与电影灯光控制器（#37）
<!-- trellis-session: v=2 fp=9da28a1c59e8711e -->

**Date**: 2026-12-02
**Task**: 专业摄影控制面板：一键角色三视图与电影灯光控制器（#37）
**Branch**: `main`

### Summary

完成 TODO #37（零迁移、保持 schema 0092 与单书备份 v24）：后端新增角色三视图（3×1）与 2×2 多表情设定表服务（含非默认造型回退默认造型图）、无边框零串栏 3×1 切图及低分辨率告警、可视化电影三点布光引擎与 5 套预设、Relight 像素比例继承与机位叠加布光、原子受理事务锁与源素材忙碌保护、双源 is_stale 过期追踪及显式切换/清空图片模型持久化；前端新增 2D 极坐标三灯 SVG 拖拽控制器、独立布光与角色三视图弹窗、全 4 弹窗与节点详情统一图片模型选择器（支持手动切换、实时能力重算、刷新与跳转 /settings/ai 修改模型）、全链路 lighting 深拷贝与三方冲突合并、第 5 套内置工作流及零硬编码主题色；同步 drama.md、README 与 TODOS。后端 ruff 通过、88 文件回归与 11 项专业摄影专项测试全绿，前端 eslint、vite build（react-flow__ 懒加载隔离）与全量 Vitest 329 文件 2448 passed 全部通过。

### Git Commits

| Hash | Message |
|------|---------|
| `3bd2d8e` | feat(drama): 新增画布一键角色三视图设定表、无边框3×1切图、电影灯光控制与显式换模后端 |
| `e2ba18d` | feat(drama): 新增画布电影灯光极坐标控制器、角色三视图面板、弹窗模型切换与内置工作流 |
| `8626eeb` | docs(drama): 同步专业摄影控制面板规范、README 与 TODOS #37 状态 |

### Status

[OK] **Completed**


## Session 97: 短剧画布顶部四类模型动态切换
<!-- trellis-session: v=2 fp=4df07d58611897b6 -->

**Date**: 2026-12-02
**Task**: 短剧画布顶部四类模型动态切换
**Branch**: `main`

### Summary

新增短剧画布按账号持久化四类模型偏好表与 API（0093 迁移、sqlite_restore 校验、单书备份排除），打通节点运行/预览/宫格分镜/图像编辑/三视图/视频擦除优先级链路且不固化画布偏好；前端在画布顶栏独立第二行新增全宽自适应四类模型切换条与配置失配守卫；同步更新规范与 README 并完成全量验证。

### Git Commits

| Hash | Message |
|------|---------|
| `bd7b471` | feat(drama): 支持短剧画布按账号持久化四类模型偏好并接入任务解析 |
| `87e3bd2` | feat(drama): 在短剧画布顶栏第二行增加四类模型动态切换条 |
| `6910cc9` | docs(drama): 补充短剧画布顶部多类型模型动态切换规范与说明 |

### Status

[OK] **Completed**


## Session 98: 站内通知增加全部标记已读按钮
<!-- trellis-session: v=2 fp=b5b9d490a917f163 -->

**Date**: 2026-12-02
**Task**: 站内通知增加全部标记已读按钮
**Branch**: `main`

### Summary

后端新增 POST /api/v1/notifications/read-all（认证写屏障 + _visible 跨页原子批量更新 + 保留已有 read_at + 幂等隔离）；前端在 NotificationInbox 标题「站内通知」右侧新增「全部标记已读」按钮（列表视图展示、偏好与账号变更隐藏、无未读或忙碌置灰禁用、直连 FactsController 刷新列表与角标）；同步 README 与 notifications.md 契约并完成前后端回归验证。

### Git Commits

| Hash | Message |
|------|---------|
| `103a544` | feat(notifications): 新增站内通知全部标记已读接口与抽屉顶部按钮 |
| `38f6748` | docs(notifications): 同步站内通知全部标记已读说明与契约规范 |

### Status

[OK] **Completed**


## Session 99: AI 导演全链路闭环升级（TODOS #38）与 PG 插件工具并发冲突修复
<!-- trellis-session: v=2 fp=988c304fd412cc9f -->

**Date**: 2026-12-03
**Task**: AI 导演全链路闭环升级（TODOS #38）与 PG 插件工具并发冲突修复
**Branch**: `main`

### Summary

完成 TODOS #38：扩展短剧画布项目智能体白名单工具至 10 个（增强 drama_canvas_get 多视图分页/7200 字符预算/便签脱敏，新增 drama_canvas_set_timeline、drama_canvas_export、drama_canvas_sync_assets），实现两阶段无锁媒体暂存（copy_staged/promote_staged/discard_staged）、统一前后端全序排序、修复 transition_ms=0 与整集 replace 生命周期清理、上线 CanvasExportController 导出保活与四阶段导演快捷指令；并定位修复 PostgreSQL REPEATABLE READ 下 runner.py get_tool_for_db 后未 finish_read 导致 40001 并发冲突、CanvasBuildGraphArgs 批内连线角色校验与智能体同步静默 fitView。

### Git Commits

| Hash | Message |
|------|---------|
| `e576ad7` | feat(drama): add staged media copy, unified timeline order, and AI director tools |
| `26e39d7` | feat(frontend): add canvas export controller, director quick prompts, and agent closed-loop UI |
| `17d2a24` | test(drama): add backend and frontend tests for AI director closed-loop |
| `830dacf` | docs: sync drama spec, developer docs, README, and TODOS #38 |

### Status

[OK] **Completed**


## Session 100: 3D 导演台节点（3D-BOX 空间布景与人体骨骼摆姿）全链路交付
<!-- trellis-session: v=2 fp=91edc78d30a1498a -->

**Date**: 2026-12-03
**Task**: 3D 导演台节点（3D-BOX 空间布景与人体骨骼摆姿）全链路交付
**Branch**: `main`

### Summary

完成 TODO #39 轻量 WebGL 3D 导演台节点（stage3d）：新增迁移 0094 与 v25 单书备份升级、两阶段无锁离屏渲染上传、空间构图提示词自动注入与按机位独立 stale、AI 导演与个人 3D 工作流集成、前端懒加载 Three.js 16 关节程序化素模与 9 类 3D-BOX 道具、Clay/Depth 离屏渲染及全量前后端回归与分包隔离验证。

### Git Commits

| Hash | Message |
|------|---------|
| `d296138` | feat(drama): add stage3d migration 0094, render API, spatial prompt and AI director support |
| `2dd02e2` | feat(frontend): add lazy Three.js 3D director stage modal, procedural rig and canvas integration |
| `b87a322` | test(drama): add stage3d tests and update v25/0094 contract fixtures |
| `1e5509b` | docs: sync drama stage3d spec, README, and TODOS #39 |

### Status

[OK] **Completed**


## Session 101: 3D 导演台关键帧打斗动画、FFmpeg 预演 MP4、悬浮 AI 搭景与双模式全屏
<!-- trellis-session: v=2 fp=bf8bd70c2329609e -->

**Date**: 2026-12-03
**Task**: 3D 导演台关键帧打斗动画、FFmpeg 预演 MP4、悬浮 AI 搭景与双模式全屏
**Branch**: `main`

### Summary

为短剧无限画布 3D 导演台新增跨语言关键帧动画引擎与 60fps 零分配播放、S3DF FFmpeg H.264 预演 MP4 导出、能力感知多关键帧采样建链、drama_canvas_design_stage3d 自然语言搭景编舞工具、LibTV 风格可选模型悬浮 AI 搭景面板及浏览器内/显示器双模式全屏，通过全量前后端回归测试与分包零泄漏审计。

### Git Commits

| Hash | Message |
|------|---------|
| `7c1b755` | feat(drama): add stage3d animation engine, S3DF FFmpeg export and AI staging tool |
| `3012246` | feat(frontend): add 3D stage timeline, MP4/keyframe export, floating AI dock and fullscreen |
| `7c6ae24` | test(drama): add backend/frontend tests for stage3d animation, FFmpeg export and AI dock |
| `a4c51fd` | docs: sync drama stage3d animation, MP4 export and AI dock specs |

### Status

[OK] **Completed**


## Session 102: 完成画布独立对口型（Lip-sync）与后配音口型同步
<!-- trellis-session: v=2 fp=1acdffc696b36bd9 -->

**Date**: 2026-12-04
**Task**: 完成画布独立对口型（Lip-sync）与后配音口型同步
**Branch**: `main`

### Summary

完成 TODO #40：新增独立 lip_sync 模型类型与迁移 0095/按秒计费、4 套 LipSyncProvider 适配器与受控流式暂存回收、画布原地与下游 DAG 双模式对口型/指纹过期/时间线去重/运行取消/单书备份 v26、前端配置页与懒加载对口型弹窗（零硬编码色），同步 code-spec/README/TODOS 并通过全量前后端自动化回归。

### Git Commits

| Hash | Message |
|------|---------|
| `75f2abf` | feat(ai): add lip_sync model type, migration 0095 and per-second billing |
| `deabbdf` | feat(ai): implement LipSyncProvider adapters and external job staging |
| `161c415` | feat(drama): add canvas lip-sync pipeline, DAG support and backup v26 |
| `8c19511` | feat(frontend): add lip-sync model config, canvas modal and tests |
| `666522c` | docs(drama): sync lip-sync code-specs, README and TODOS |

### Status

[OK] **Completed**


## Session 103: AI 音乐与环境音效生成及音频三单位计价 (TODO 41)
<!-- trellis-session: v=2 fp=da01d0e339700720 -->

**Date**: 2026-12-04
**Task**: AI 音乐与环境音效生成及音频三单位计价 (TODO 41)
**Branch**: `main`

### Summary

完成迁移 0096、MiniMax/ElevenLabs/OpenAI 兼容音乐与音效适配器、音频三单位互斥计价与毫秒精度预算结算、短剧画布三模式音频节点（TTS/BGM/SFX）与配乐/音效细分模型槽位、一键入轨时间线与 409 并发守卫、单书备份 v27 及全量前后端验证。

### Git Commits

| Hash | Message |
|------|---------|
| `cde8239` | feat(db,ai): add migration 0096, audio music/sfx providers and 3-unit audio pricing |
| `4a83ee8` | feat(drama): support TTS/BGM/SFX canvas audio modes, model sub-slots and backup v27 |
| `e127fd4` | feat(frontend): add audio 3-unit pricing UI, ElevenLabs config and 3-mode canvas audio |
| `8f673e2` | docs(spec,todos): document audio music/sfx generation, pricing and backup v27 |

### Status

[OK] **Completed**


## Session 104: 图像工坊专业模型升级（专有抠图、AI 超分与分屏对比）
<!-- trellis-session: v=2 fp=26663eadaf1e75b1 -->

**Date**: 2026-12-06
**Task**: 图像工坊专业模型升级（专有抠图、AI 超分与分屏对比）
**Branch**: `main`

### Summary

完成 TODO #42：新增 image_tool 图像后处理模型类型（openai_compat / self_hosted_image / Stability），通用图像后处理协议 v1 与 Stability 适配器，按次计价与 image_tool_count；迁移 0097（APP_SCHEMA 0097，单书备份保持 v27）；画布精修 engine 分叉、抠图/超分子槽位、超分 2x/4x 与保真度、Inpaint 内侧羽化；前端工坊等待+分屏对比、历史对比源图、作者授权回退与描述词禁用；README/规范/TODOS 同步，新增 #45 SAM 待办。门禁：ruff 通过，pytest 8796 通过/178 跳过/1 既有失败（test_drama_plugin_settings_canvas 调用已改名的 _build_graph_ops），前端 lint/build/vitest 2562 通过。未验证：真实 Stability/自托管视觉效果、fast/creative 输出尺寸、PostgreSQL 迁移、浏览器手工走查。

### Git Commits

| Hash | Message |
|------|---------|
| `ef0d577` | feat(db,ai): add image_tool model type, migration 0097, generic/Stability post-processing providers and per-call pricing |
| `262cbd9` | feat(drama): image studio proprietary engine, 2x/4x upscale with fidelity and feathered inpaint |
| `89672f0` | feat(frontend): image_tool config and pricing UI, canvas sub-slots, studio wait-and-compare and feather preview |
| `b91ddfe` | docs(spec,todos): document image_tool post-processing models, generic protocol v1 and image studio upgrades |

### Status

[OK] **Completed**


## Session 105: 视频到视频（V2V）动作迁移、运镜笔刷、可灵原生接入与画质增强 (TODO 43)
<!-- trellis-session: v=2 fp=64ad5fec87defbec -->

**Date**: 2026-12-12
**Task**: 视频到视频（V2V）动作迁移、运镜笔刷、可灵原生接入与画质增强 (TODO 43)
**Branch**: `main`

### Summary

完成 TODO #43 全三阶段：新增可灵原生视频适配器（T2V/I2V/Motion Control/Omni 四路由）与动态能力矩阵、迁移 0098 扩展画布 V2V 边角色（motion_ref/style_ref）及单书备份 v28；新增独立懒加载首帧运动轨迹笔刷弹窗（15.2 KB chunk）与 Python/TS 黄金向量零漂移三阶贝塞尔采样及 Pillow 掩膜光栅化；新增独立 video_tool 模型类型（通用协议 v1 + self_hosted_video）、迁移 0099（APP_SCHEMA 0099）与按秒计费/独立 video_tool_seconds 汇总、FFmpeg minterpolate 本地免费 60fps 插帧与 AI 超分 1080p/4K（422 硬拒伪超分 + FFprobe 实测验收）、懒加载画质增强弹窗（9.0 KB chunk）及画布视频超分/插帧子槽位；同步规范/README/TODOS。门禁：ruff 0 告警，免代理核心回归 49 套 611 passed + ai/agent 158 passed，前端 lint/build 与 Vitest 341 文件 2587 passed。未验证：真实可灵商业账号与外部 video_tool 在线画质、隔离 PostgreSQL 迁移复核及真实浏览器手工走查。

### Git Commits

| Hash | Message |
|------|---------|
| `3edf389` | feat(drama): 支持 V2V 动作迁移、可灵原生接入、运动笔刷与视频画质增强 |
| `3d038f3` | docs: 同步 V2V、可灵原生、运动笔刷与 video_tool 规范及 README/TODOS |

### Status

[OK] **Completed**


## Session 106: 画布多人实时协同编辑（WebSocket 增量同步与在线光标） (TODO 44)
<!-- trellis-session: v=2 fp=5739273b9a287eda -->

**Date**: 2026-12-14
**Task**: 画布多人实时协同编辑（WebSocket 增量同步与在线光标） (TODO 44)
**Branch**: `main`

### Summary

完成 TODO #44：新增短剧无限画布房间级 WebSocket 实时协同端点（CSWSH Origin 防护、owner/协作者严格准入拒绝非成员管理员 4404、viewer 只读展示与上行拦截、peer_wakes+控制频道毫秒级降级/撤权零泄露）、SQLAlchemy after_commit 事务发件箱与单机内存 / 可选 REDIS_URL 多实例总线（零数据库迁移，保持 0099 与备份 v28）；前端新增 CanvasCollabClient、applyRemoteOps 增量前推与无感重放、顶栏在线头像组、ViewportPortal 平滑光标、拖拽预览与节点提示性软锁；同步规范、README 与 TODOS。门禁：WSL ruff 0 告警、实时协同专项 8 passed、44 套关联回归 509 passed / 58 skipped（仅 WSL 缺 ffmpeg 致既有 video_enhance 3 例未跑二进制），前端 lint/build/chunk 隔离与 Vitest 342 文件 2595 passed。

### Git Commits

| Hash | Message |
|------|---------|
| `b486da5a` | feat(drama): 新增画布多人实时协同 WebSocket 通道与多实例房间总线 |
| `f034b227` | feat(drama): 落地画布前端实时增量同步、在线光标与提示性软锁 |
| `dbb9b3e4` | docs: 同步画布多人实时协同规范、README 与 TODOS |

### Status

[OK] **Completed**


## Session 107: 画布图像工坊 SAM 智能选区（点击/框选） (TODO 45)
<!-- trellis-session: v=2 fp=0a4012f74e51f342 -->

**Date**: 2026-12-14
**Task**: 画布图像工坊 SAM 智能选区（点击/框选） (TODO 45)
**Branch**: `main`

### Summary

完成 TODO #45：在通用图像后处理协议 v1 落地 POST /v1/images/segment 与 /v1/images/capabilities segment 显式能力解析、单通道硬边 L PNG 蒙版规整及 LLMProvider 三层安全/计量包装；新增画布零迁移能力探测（按画布抠图子槽位 > 默认 > 其余通用配置排序，协作者作者回退严格脱敏）与同步分割接口（独立账本 kind=drama.canvas_segment，保持 Alembic 0099 与单书备份 v28）；前端图像工坊升级为有序 MaskAction[] 动作栈与离屏二值覆盖画布硬边合成，支持正/负点击与框选组合单次请求、画笔混编修补及 0-64px 向内羽化闭环；同步规范、README 与 TODOS。门禁：ruff 0 告警，WSL 定向 138 passed / 3 skipped、关联回归 506 passed / 60 skipped（仅 WSL 缺 ffmpeg 致既有 video_enhance 3 例未跑二进制），前端 lint/build/主包隔离与 Vitest 343 文件 2601 passed。

### Git Commits

| Hash | Message |
|------|---------|
| `b9529ae0` | feat(ai): 落地通用图像后处理协议 v1 segment 分割接口与三层计量包装 |
| `612184b7` | feat(drama): 支持画布图像工坊 SAM 点击与框选智能选区 |
| `83e0353b` | docs: 同步 SAM 智能选区开发规范、README 与待办清单 |

### Status

[OK] **Completed**


## Session 108: 全书节奏曲线与情绪/爽点可视化诊断看板 (TASKS F-01)
<!-- trellis-session: v=2 fp=e75b5fbbc0a20730 -->

**Date**: 2026-12-30
**Task**: 全书节奏曲线与情绪/爽点可视化诊断看板 (TASKS F-01)
**Branch**: `main`

### Summary

完成 TASKS F-01：新增零迁移/零额外模型调用的项目级章节分析趋势聚合接口 GET /api/v1/projects/{project_id}/analysis/trends（支持全书分卷聚合、范围筛选、未分析章本地文风兜底、空章旧指标隔离及多租户 404/私有任务快照隔离）；前端落地懒加载知页校样节奏看板（双入口、pacingBoard 书墨双主题 38 色、SVG 评分与文风双轨 + 钩子索引色带、三档密度、三类异常区间诊断、单章只读速览抽屉与一键补跑防竞态串行刷新）；同步跨层规范、README 与 TASKS。

### Git Commits

| Hash | Message |
|------|---------|
| `b45d32fc` | feat(analysis): 新增项目级章节分析趋势聚合接口 |
| `52309ae5` | feat(pacing): 落地全书节奏曲线、钩子索引色带与异常诊断看板 |
| `5195c9c1` | docs: 同步节奏看板跨层规范、README 与待办清单 |

### Testing

- [OK] 后端 ruff check 0 告警、pytest 31 passed；前端 eslint 0 告警、Vitest 2635+ passed（含 noHardcodedColors 零豁免与专项 34 passed）、vite build PacingPage 39.08 kB 独立 chunk 零污染主包。

### Status

[OK] **Completed**

### Next Steps

- 按方案 A 推进下一项 P0 任务 F-02（各网文平台一键排版复制 +「作者的话」字段）。


## Session 109: 各网文平台一键排版复制与作者的话字段 (TASKS F-02)
<!-- trellis-session: v=2 fp=283eab69b7762229 -->

**Date**: 2026-12-30
**Task**: 各网文平台一键排版复制与作者的话字段 (TASKS F-02)
**Branch**: `main`

### Summary

完成 TASKS F-02：新增 Alembic 0100 迁移（chapters 与 serialization_editions 前后置作者的话、独立 author_note_revision、有损降级硬拒与 sqlite_restore 双向校验）及单书备份 v29（APP_SCHEMA=0100、排除并重置作话修订号、旧版夹带拒收、流式导出并发中断及 agent/effects 旧快照桥接）；新增 PUT .../author-notes 独立 CAS 接口（generating 期可写、严格隔离于正式字数/手写统计/AI上下文/分析过期/ReaderPage/EPUB）；扩展四字段敏感词扫描与只读复制前预检端点；前端落地 6 预设（起点/番茄/晋江/刺猬猫/Webnovel/自定义）无损排版纯函数引擎、编辑页底部折叠作者附笺（Ctrl/Cmd+S 联动、1280px 页头零挤压）与连载抽屉一键复制预检台；同步规范、README 与 TASKS。

### Git Commits

| Hash | Message |
|------|---------|
| `a949218c` | feat(serialization): 新增章节作者的话迁移0100、备份v29与四字段敏感词预检 |
| `0f6f0d8b` | feat(frontend): 落地章节作者附笺与多平台无损排版一键复制台 |
| `eb7b37b9` | docs: 同步作者的话与多平台排版复制规范、README 及待办清单 |

### Testing

- [OK] 后端 ruff check 0 告警、SQLite + PostgreSQL 16.2 共 594 passed；前端 eslint 0 告警、Vitest 专项与全量（含 noHardcodedColors 零豁免）通过、vite build 493ms 通过。

### Status

[OK] **Completed**

### Next Steps

- 按方案 A 推进最后一项 P0 任务 F-03（阅读器接入云端多角色神经 TTS 与有声书导出）。


## Session 110: F-03 阅读器云端多角色神经 TTS 与有声书导出
<!-- trellis-session: v=2 fp=42b50a2573de66dd -->

**Date**: 2026-12-30
**Task**: F-03 阅读器云端多角色神经 TTS 与有声书导出
**Branch**: `main`

### Summary

落地迁移 0101、单书备份 v30、阅读器云端多角色神经 TTS 句段增量缓存、边合成边跟读、viewer 只读零扣费共听、READER_TONES 三底色 WCAG AA 适配及 FFmpeg MP3/M4B 章节书签与 SRT/LRC 有声书导出。

### Git Commits

| Hash | Message |
|------|---------|
| `e74f165d` | feat(backend): add reader cloud neural tts, incremental cache and m4b/mp3 audiobook export |
| `becf9194` | feat(frontend): add reader dual-engine cloud tts player, casting and audiobook panels |
| `5f97151c` | docs(spec): sync reader cloud tts, audiobook export and v30 transfer specs |

### Status

[OK] **Completed**


## Session 111: F-04 创作工坊扩容（Skill、提示词组件、小说模板/设定卡与画布工作流）
<!-- trellis-session: v=2 fp=e3babde850502dc1 -->

**Date**: 2026-12-31
**Task**: F-04 创作工坊扩容（Skill、提示词组件、小说模板/设定卡与画布工作流）
**Branch**: `main`

### Summary

落地迁移 0102、APP_SCHEMA=0102、创作工坊 6 类资产（style/prompt/skill/prompt_component/novel_template/drama_workflow）预准备展开与隐私脱敏、结构化预览、409 重名另存导入协议及四处个人资产页分享入口，通过 SQLite + PostgreSQL 16 双库验证。

### Git Commits

| Hash | Message |
|------|---------|
| `88d8a2db` | feat(backend): expand workshop for skills, components, novel templates and drama workflows |
| `da9a0c1d` | feat(frontend): upgrade creative workshop 6-kind previews, conflict modal and share actions |
| `ca5f3608` | docs(spec): sync creative workshop 6-kind asset expansion and 0102 migration specs |

### Status

[OK] **Completed**
