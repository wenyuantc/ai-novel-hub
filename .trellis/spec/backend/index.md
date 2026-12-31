# 后端开发规范

> 本项目后端开发的最佳实践。

---

## 概述

后端：FastAPI + 异步 SQLAlchemy 2 + Alembic + PostgreSQL（asyncpg），使用 `uv` 管理，
使用 pytest 测试（通过 aiosqlite 使用 SQLite）。源码位于 `backend/`；设计意图见
`.trellis/tasks/10-22-ai-novel-platform/design.md`。这些文件记录代码实际遵循的约定，
并附有摘自真实文件的代码片段。

默认 SQLite 全量门禁：`cd backend && uv run ruff check . && uv run pytest -n 4 --dist loadfile --durations=20`。
开发迭代先运行受影响模块，最终执行一次完整门禁；配置 PostgreSQL 测试连接串时改用 `pytest -n 0`，详见质量规范。

---

## 规范索引

| 规范 | 说明 | 状态 |
|-------|-------------|--------|
| [图片参考图与视频生成](./ai-media-models.md) | 生图画幅、视频厂商、后台任务续等与按秒计费；对口型与音频模型；图像后处理（`image_tool` 专有抠图 / AI 超分 / SAM 智能选区 `segment`、三层包装、通用协议 v1、Stability 映射与下载安全） | 已填写 |
| [媒体文件存储](./media-storage.md) | 图片、视频与有声书音频存储、鉴权、分段读取、配额、清理、FFmpeg 视频/纯音频 MP3/M4B `[CHAPTER]` 书签与播放器 | 已填写 |
| [短剧剧本与分镜](./drama.md) | 章节快照、素材图片、参考图、分镜视频版本、成片、任务与备份；无限画布（含图像工坊专有引擎与 SAM 智能选区、V2V 与视频画质增强、WebSocket 多人实时协同增量同步 / 在线光标 / 提示性软锁 / 单机与 Redis 房间总线） | 已填写 |
| [功能插件](./feature-plugins.md) | 内置清单、声明式设置（`0091`）、社区迁移（`0092`）与 GitHub 安装、签名 Bundle、Host 读写／AI／KV、审计及活样本门禁 | 已填写 |
| [目录结构](./directory-structure.md) | `app/` 分层（api/v1 → services → models、ai/providers、ai/prompts）；路由绝不直接接触 ORM | 已填写 |
| [数据库规范](./database-guidelines.md) | 异步 engine/session、Alembic `0001`、外键 CASCADE 与 `outline_id` SET NULL、user_id 归属校验 → 404、长度限制、字数统计 | 已填写 |
| [部署启动与在线迁移](./deployment-migrations.md) | 迁移互斥与事务、worker 参数、SQLite 配对、多实例内部通道、可选 `REDIS_URL` 画布协同总线和验证边界 | 已填写 |
| [错误处理](./error-handling.md) | `AppError` 层级、`{"detail": ...}` 响应包、安全的 422/500 处理器、SSE 流式契约场景 | 已填写 |
| [质量规范](./quality-guidelines.md) | ruff + pytest、功能增改删必须同步根目录 README、测试隔离、PG 隔离测试库环境变量与守卫、迁移冻结结构契约、FakeLLM/fake_dns、禁止模式、SSRF 防护与认证/密钥场景 | 已填写 |
| [结构化设定](./story-entities.md) | 关系 `apply_change` 契约、组织循环检测、卡片 v7 导入导出、设定类 AI 任务、章节选角与上下文裁剪顺序 | 已填写 |
| [设定随剧情演变](./setting-progressions.md) | 基础值与章初/章末事件、七类主体、旧资料校准、写作上下文、事务与前端契约 | 已填写 |
| [自定义设定字段](./setting-fields.md) | 四类字段、空槽首写、共享目录CAS、稳定选项／引用、按章投影、v4备份／卡片及effects v3 | 已填写 |
| [整理标签与自动分类](./setting-categories.md) | 0036稳定身份、严格标签、ANY／ALL、一致快照批量按章查询、独立草稿／对照、v5备份／卡片与effects v4 | 已填写 |
| [设定 AI 可见性](./setting-ai-visibility.md) | 0037 条目／字段规则、匹配和单向一跳、按章投影、真实出站门禁、旧会话、v6 格式 | 已填写 |
| [系列作品与共享设定](./series-settings.md) | 0038 系列边界、显式采用、逐书投影、引用预检、发送锁序、单书快照及兼容 | 已填写 |
| [规划矩阵与支线](./planning.md) | 稳定规划单元、全类型关联、项目CAS、快照/撤销、明确交汇、AI锁定上下文与前端冲突契约 | 已填写 |
| [独立场景闭环](./scenes.md) | 单一正文权威、按项继承、场景时点、无损拆并、结构历史、跨章移动与 AI 建议 | 已填写 |
| [富文档、作者区块与正文标记](./rich-documents.md) | 0040 文档与码点、身份和 CAS、AI 出站确认、待核对提案、阅读导出、v8 备份 | 已填写 |
| [一致性检查、问题清单与修改影响追踪](./consistency-check.md) | `consistency.check` 多步任务、事实台账契约、出站边界、问题合并与派生字段、截断告警、证据锚点、备份 v12；`consistency.impact` 两级判定（派生内容过期、评估影响）、确认合并语义、轻量轮询接口、备份 v13 | 已填写 |
| [全书节奏看板](./pacing-dashboard.md) | `GET /projects/{pid}/analysis/trends` 只读批量聚合（零迁移/零模型调用）、全书分卷与范围筛选、空章指标优先置空与本地 `live` 兜底、多租户 404 与私有任务快照复验、双主题 `pacingBoard` 色板及补跑串行防竞态 | 已填写 |
| [全文提及与作品笔记](./mention-tracking.md) | 四来源字面索引、歧义/Unicode/原文指纹、双向导航与章节热力图、笔记CAS、世界观别名及备份兼容 | 已填写 |
| [全书搜索与批量修订](./book-search.md) | 字面搜索、阅读定位、逐项预览、整批撤销与版本冲突 | 已填写 |
| [AI 批量关系生成](./relationship-generation.md) | 所选 ID 范围、只读草稿与勾选保存、关系/类型并发冲突、事务所有权、任务重开及刷新 | 已填写 |
| [大纲进阶](./outline.md) | 章节号平移登记表（新增章节号字段必须登记）、细纲与建章、大纲快照与恢复、`ainovel.outline` 导入导出、续写 / 展开任务、向导大纲模式与进度 | 已填写 |
| [提示词模板与写作风格](./prompts-styles.md) | 沙箱 Jinja2 模板（36 个 key、锁定变量、校验规则）、parity 对照测试、用户覆盖 / 指纹 / 历史版本、提示词组件（`{{> 标识 }}` 先展开再校验、引用完整性、修订号 CAS、`0042`）、写作风格库与解析优先级、风格段注入 | 已填写 |
| [实例内创作工坊](./workshop.md) | 6 类资产（风格 / 模板 / Skill / 组件 / 脱敏小说模板与设定卡 / 画布工作流）共享、迁移 `0102` 与 `sqlite_restore` 双向校验、`POST /workshop/prepare` 本人资产展开脱敏、内置防照搬、列表 `summary`、审核与匿名署名、原子计数及 `409 workshop_import_conflict` 另存导入 | 已填写 |
| [灵感模式](./inspiration.md) | 立项结构化字段与【作品信息】、灵感会话 `state` 结构、步骤与 stale 规则、生成选项同步 SSE、跨进程占用与状态修订、转为项目与应用到已有项目 | 已填写 |
| [检索基建](./retrieval.md) | 统一检索单元 `retrieval_chunks`、BM25 + 向量混合打分（有界、阈值、旧向量不用）、向量模型（embedding）、知识库解析 / 分块 / `kb.index` 任务、剧情记忆抽取 / 召回、注入点接入方法 | 已填写 |
| [项目备份与 EPUB](./project-transfer.md) | `ainovel.project` v30 格式（`APP_SCHEMA` 为 `0102`，兼容 v1–v29；含阅读器云端音色/章节分角及 `0101` 有损降级/快照校验、`0102` 账号级工坊扩容不升版本，章节作话见 `serialization.md`，短剧画布见 `drama.md`）、表规则注册表、引用重映射、受限暂存导出、预览令牌与单事务导入、EPUB 3 + NCX | 已填写 |
| [作者私人笔名与作品署名](./pen-names.md) | 私库／单作品关联、协作者只读、User屏障、书架筛选、备份及双EPUB署名 | 已填写 |
| [设定缩略图](./setting-thumbnails.md) | 四类主体、系列共享、权限和版本、标准图、备份／卡片／撤销 | 已填写 |
| [个人小说模板](./novel-templates.md) | 私人快照、显式依赖、空正文建书、幂等收据与事务锁序 | 已填写 |
| [连载与存稿工作台](./serialization.md) | 共用排期、稿件确认、独立前置/后置作者的话（`0100` CAS 隔离）、四字段敏感词实时预检、6 预设多平台无损排版一键复制、首次发布统计、历史稿导出与单书恢复 | 已填写 |
| [站内通知](./notifications.md) | 四类事件、未读与偏好、撤权和目标定位 | 已填写 |
| [个人写作统计与码字目标](./writing-stats.md) | 按人和作品计字、AI 实际落稿、目标修订号与趋势区间 | 已填写 |
| [可阅读文档组合导出](./document-export.md) | DOCX／Markdown／TXT 章景与摘要选择、设定／聊天／笔记、授权快照与下载竞态 | 已填写 |
| [项目封面](./project-cover.md) | 人工与协作 AI 权限、本人模型优先及作者授权、受控发送和预览、魔数校验、微秒版本 URL、备份与 EPUB | 已填写 |
| [阅读器](./reader.md) | `projects.reading_progress`、`PUT /reading-progress`、`ProjectOut.last_edited_chapter_id` / `reading`、`/reader/toc`、本机语音与 AI 分角；迁移 `0101` 云端多角色神经 TTS（所有者 `audio_config_id` 隔离、句段增量缓存、`viewer` 只读零扣费共听、双 `<audio>` 跟读、三底色令牌）与 MP3/M4B + SRT/LRC 有声书导出 | 已填写 |
| [批量生成](./batch-generate.md) | `chapter.batch` 单任务逐章生成 + 任务内分析、断点（`step_cursor` / `checkpoint`）、待审核（`paused`）继续 / 结束、范围锁、失败重试与续跑 | 已填写 |
| [AI 用量与费用](./ai-usage.md) | 真实调用、定价快照、双预算、授权模型投影、批量预估及全站读取；音频三单位（含 `reader.cloud_tts` 批量去重预检）与图像/视频后处理计价（`0096`、`0097`、`0099`） | 已填写 |
| [拆书导入](./book-import.md) | `book_imports` 解析记录（切章强规则、序章 / 目录区 / 兜底、docx / epub、子进程正则）、7 种校正与提示、修订号 409 `code = stale_revision`、单事务开始导入、`book.import` 断点 / 暂停 / 跳过 / 只写空字段 | 已填写 |
| [项目智能体](./agent.md) | Provider 工具调用协议（`chat_tools_stream`、`TOOLS_UNSUPPORTED`、三家差异、`provider_metadata` 重放）、工具层与新增工具检查清单（kind 分级、`validate_references`、`id_model`）、提案 / 自动执行（首批 ≤3 项）/ 确认时预览比较 409、效果快照与撤销（`EFFECT_TABLES`、冲突检测、外键顺序）、`agent.turn` 断点续跑、安全规则；`external` kind、动态 MCP 工具、Skill 读工具与强制启用 | 已填写 |
| [Skill 与 MCP 插件](./skills-mcp.md) | Skill 两级归属（不可见 404 / 可见不可写 403）、复制与上限、SKILL.md / zip 格式与安全限制、触发词前缀匹配、生成任务 Skill 快照与 `validate_retry`、正文组件引用（保存严格 / 运行时宽松展开）；MCP 适配层（SDK 1.30、逐请求 SSRF、`max_redirects=0`、超时、脱敏、`to_text`）、请求头加密与整体替换、`mcpServers` 导入、本轮映射表（命名 / 64 字 / 30 项 / checkpoint）、`external` 提案、中断回收 `recover_external`、`MCP_ENABLED` | 已填写 |
| [管理员与会话](./auth-admin.md) | 管理员初始化、用户列表/详情、最近成功登录与三组资源计数、账号防护/会话版本、共享操作异步边界、全局Skill权限与MCP开关 | 已填写 |
| [角色、授权与用户配额](./rbac-quotas.md) | 四内置/自定义多角色、44动作、唯一超管事实、管理目标保护、共同写屏障、两项额度/四创建入口/真实任务占用及前端撤权 | 已填写 |
| [管理员系统设置](./system-settings.md) | 七项白名单、持久覆盖、原子审计发布、后台排空、MCP 调用边界及公开配置同步 | 已填写 |
| [管理员首页与全站统计](./admin-dashboard.md) | 含回收站的总量、北京时间日快照、独立任务累计、UUID执行身份、24h异常、历史缺口及刷新 | 已填写 |
| [管理员全站任务监控](./admin-task-monitoring.md) | 现存安全元数据、单SQL筛选计数、本轮时间、持久取消受理/审计、资源屏障与轮次CAS、5秒刷新 | 已填写 |
| [管理员操作审计](./admin-audit.md) | 真实 actor、同事务摘要与失败、版本关联、组合查询、日期预览/nonce/高水位清理与不可清理留痕 | 已填写 |
| [协作审计查询](./collaboration-audit-query.md) | 作品/系列作者只读查询、越权排除与防枚举双层脱敏、管理员 `audit.read` 全站视图、清理隔离及 SQLite 整秒边界 | 已填写 |
| [管理员作品管理](./admin-projects.md) | `/admin/projects` 查询与聚合、人工内容管理员例外、严格 owner helper、归属投影、私有资源/模型副作用/阅读进度边界 | 已填写 |
| [作品回收站](./recycle-bin.md) | 30天软删除、管理员恢复/彻删、任务执行链排空、父行事务屏障、到期清理、RESTRICT删号与系统审计 | 已填写 |
| [平台 API Key 与开放读取](./open-api.md) | 可再次查看 / 复制的密钥、小说授权、独立 X-API-Key、数据库原子分钟额度、20 个只读接口、专属 OpenAPI / Swagger UI、前端显隐与复制 | 已填写 |
| [管理员整库备份](./admin-backups.md) | PG/SQLite整库、37项目录升级、可选GPG、本地/S3独立保留、SMTP、短事务/未知结果、原生下载及恢复 | 已填写 |
| [日志规范](./logging-guidelines.md) | 标准库 `logging`、在错误被屏蔽处使用 `logger.exception`、绝不记录密钥 | 已填写 |

### Code-spec 场景（7 段式契约）

| 契约 | 位置 |
|----------|----------|
| 部署启动、数据库迁移与多进程连接契约 | [部署启动与在线迁移](./deployment-migrations.md) |
| SSE 流式（帧、事件、状态生命周期、回滚） | [error-handling.md](./error-handling.md#场景sse-流式契约-generate--polish--wizard) |
| 跨进程订阅、逐帧授权和故障回放 | [task-stream-peers.md](./task-stream-peers.md) |
| SSRF 端点防护（`ALLOW_PRIVATE_AI_ENDPOINTS`、`build_provider`） | [quality-guidelines.md](./quality-guidelines.md#场景用户提供的-ai-base-url-的-ssrf-防护) |
| 认证与密钥环境（cookie、JWT、Fernet、密钥掩码） | [quality-guidelines.md](./quality-guidelines.md#场景认证与密钥环境契约) |
| 设定时间线（章初/章末、旧资料、五类主体、写作上下文与前端） | [setting-progressions.md](./setting-progressions.md) |
| 人物关系写入（`apply_change`、视角称呼、历史） | [story-entities.md](./story-entities.md#场景人物关系写入relationship_serviceapply_change) |
| 章节上下文组装（选角 D4、裁剪顺序） | [story-entities.md](./story-entities.md#场景章节上下文组装选角与裁剪d4) |
| 章节号平移（`CHAPTER_NO_REFS`）、细纲建章、快照恢复 | [outline.md](./outline.md) |
| 批量顺序生成（断点、待审核、范围锁、任务内分析） | [batch-generate.md](./batch-generate.md) |
| 全书节奏看板（`/analysis/trends` 批量聚合、空章置空、权限与私有任务复验、补跑串行刷新） | [pacing-dashboard.md](./pacing-dashboard.md) |
| 拆书导入（切章与校正、修订号乐观并发、开始导入事务、反推断点 / 暂停 / 跳过、只写空字段） | [book-import.md](./book-import.md) |
| 项目智能体（工具调用协议、提案确认、效果快照与撤销、续跑） | [agent.md](./agent.md) |
| Skill 权限与导入格式、生成任务快照、正文组件引用、MCP 适配与安全、动态工具映射、external 提案与中断回收 | [skills-mcp.md](./skills-mcp.md) |
| 检索打分与缓存、知识库建索引、剧情记忆同步与召回 | [retrieval.md](./retrieval.md) |
| 项目备份注册表 / 导入映射、EPUB 结构 | [project-transfer.md](./project-transfer.md) |
| Word 与正文／摘要／资料组合导出、最终授权快照 | [document-export.md](./document-export.md) |
| 场景正文、局部码点、结构历史、继承与整章AI原子保存 | [scenes.md](./scenes.md) |
| 场景富格式、作者区块、标记时间线与 AI 核对 | [rich-documents.md](./rich-documents.md) |
| 封面上传与生成预览、版本 URL、图片备份与 EPUB | [project-cover.md](./project-cover.md) |
| 四类设定缩略图、系列共享、图片权限和独立快照 | [setting-thumbnails.md](./setting-thumbnails.md) |
| 小说模板快照、依赖预览、原子建书及重放 | [novel-templates.md](./novel-templates.md) |
| 提示词模板（校验 / 渲染 / 覆盖）与写作风格解析 | [prompts-styles.md](./prompts-styles.md) |
| 提示词组件（`{{> 标识 }}` 展开、行号映射、`component_in_use` / `component_breaks_usages` / `stale_revision`、导入导出、`0042`） | [prompts-styles.md](./prompts-styles.md)（「提示词组件」场景） |
| 实例内共享（审核状态、署名、点赞 / 下载计数、模板导入恢复） | [workshop.md](./workshop.md) |
| 管理员角色、用户管理、token 版本控制（`ver`、防护规则） | [auth-admin.md](./auth-admin.md#场景管理员角色用户管理与-token-版本控制) |

---

## 如何维护这些规范

1. 记录项目的**实际约定**（而非理想状态）；编辑前先对照代码核实。
2. 包含从代码库复制的**代码示例**，并注明文件路径。
3. 列出**禁止模式**及其原因。
4. 补充团队曾犯过的**常见错误**（例如返回 500 并回显密码的 422 处理器）。

---

**语言**：所有文档均使用**简体中文**编写；代码、标识符、路径与命令保持原样。
