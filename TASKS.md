# aiNovel 待建功能点清单（TASKS）

本文档基于现有代码架构与创作闭环边界梳理，将待补齐的高价值能力拆解为可直接排期落地的工程功能点。

> **全局工程约束（所有新增功能须共同遵守）**
> - **数据库迁移**：新增表/字段须提供 Alembic 迁移，并在存在新业务数据时拒绝有损 `downgrade`。
> - **AI 安全与计费门禁**：所有新增模型调用须接入 `ai_dispatch` 受控发送门禁、遵守 `setting_ai_visibility`（设定与作者区块 AI 可见性）并纳入 `ai_usage_recording` 用量与预算核算。
> - **协作与权限隔离**：严格区分作品 `owner` / `editor` / `viewer` 角色边界、协作者模型授权回退及私人记录隔离。
> - **数据迁移兼容**：属于单书创作资产的新增结构，须同步升级 `project_transfer`（作品 JSON 备份导入/导出）版本与 ID 重映射规则。

---

## 优先级总览

| 编号 | 功能名称 | 所属方向 | 建议优先级 | 预期价值 |
| --- | --- | --- | --- | --- |
| F-01 | 全书节奏曲线与情绪/爽点可视化看板（已完成） | 长篇创作与 AI 质量 | **P0** | 复用已有章节分析数据，低成本补齐追读率与节奏诊断 |
| F-02 | 各网文平台一键排版复制 +「作者的话」字段（已完成） | 连载发布与反馈 | **P0** | 打通连载工作台发书“最后一公里”，高频刚需 |
| F-03 | 阅读器接入云端多角色神经 TTS 与有声书导出（已完成） | 多模态与主线复用 | **P0** | 复用短剧模块已有 TTS 与角色配音识别，直接解锁听书/导出 |
| F-04 | 创作工坊扩容（Skill / 小说模板 / 设定卡 / 画布工作流）（已完成） | 连载发布与社区生态 | **P1** | 盘活站内已有高价值创作资产，打通分享与一键导入 |
| F-05 | 百万字级「分层摘要金字塔」（阶段弧 / 分卷记忆压缩） | 长篇创作与 AI 质量 | **P1** | 解决超长篇（300 章+）早期摘要被截断导致的主线失忆 |
| F-06 | 按业务场景分流默认模型与主备自动故障转移（Fallback） | 模型治理与开放架构 | **P1** | 大幅降低自动分析/抽取 Token 成本，提升生成稳定性 |
| F-07 | 正文多候选抽卡（A/B 对比）与编辑器行内补全（Ghost Text / `/` 指令） | 长篇创作与 AI 质量 | **P1** | 减少侧栏往返操作，提升关键桥段择优效率与码字心流 |
| F-08 | 沉浸式「禅模式」+ 番茄钟/实时字速 + 单场景摘要一键生成 | 沉浸码字与团队审稿 | **P1** | 降低多场景维护负担，补齐网文作者日常拼字/沉浸体验 |
| F-09 | 角色语言声纹（台词样本 + 动态称谓矩阵）与 OOC 专项检测 | 长篇创作与 AI 质量 | **P2** | 解决 AI 写对白“千人一面”与角色人设崩塌问题 |
| F-10 | 免登录「加密试读分享链接（Beta Reader）」与段落反馈收集 | 连载发布与反馈 | **P2** | 满足责编审稿、内测群友试读与“本章说”式互动收集 |
| F-11 | 账号邮箱绑定、自助找回密码、邮件/站外告警与 PWA 缓存 | 模型治理与开放架构 | **P2** | 复用已有 SMTP 基建补齐账号闭环，改善移动端弱网体验 |
| F-12 | 编辑审稿「修订建议模式（Track Changes）」与平行分支草稿 | 沉浸码字与团队审稿 | **P2** | 支撑工作室主笔-责编审校流程与多走向剧情试错 |
| F-13 | 对外暴露 MCP Server + Webhook 事件推送 + 细粒度读写开放 API | 模型治理与开放架构 | **P2** | 打通桌面 AI 客户端、Obsidian 与自动化发布工作流 |
| F-14 | 轻小说正文插图嵌入（图文版 EPUB）与条漫/动态漫导出 | 多模态与主线复用 | **P3** | 拓展图文轻小说与竖屏条漫创作场景 |
| F-15 | 大规模知识库 `pgvector` 原生检索、分词增强、Rerank 与扫描件 OCR | 模型治理与开放架构 | **P3** | 突破内存向量矩阵瓶颈，提升超大参考资料库召回精度 |

---

## 一、 超长篇网文创作与 AI 质量控制

### F-01 全书节奏曲线与情绪/爽点可视化诊断看板（P0 · 已完成）
- **背景与痛点**：`analysis_service.py` 已逐章计算 `pacing`、`engagement`、`coherence` 三项评分、段落均长、`dialogue_ratio`（对白占比）与章末钩子类型（悬念/冲突/情感/反转），但目前只能在单章抽屉内孤立查看，无法从全书/分卷视角发现节奏拖沓区间。
- **关联模块**：`backend/app/services/analysis_service.py`、`backend/app/api/v1/analysis.py`、`backend/app/schemas/analysis.py`、`frontend/src/utils/pacingDiagnostics.ts`、`frontend/src/components/pacing/`、`frontend/src/pages/project/PacingPage.tsx`
- **功能拆解**：
  - [x] **后端聚合接口**：新增项目级章节分析趋势查询接口 `GET /api/v1/projects/{project_id}/analysis/trends`，支持按分卷、未归卷或起止章号返回全书分卷目录、各章评分、客观指标（未分析非空章本地测算兜底，空章置空）、钩子/冲突/情绪摘要及分析状态（`none/analyzing/analyzed/stale`），零迁移、零额外模型调用。
  - [x] **前端节奏折线图**：在作品工作区新增懒加载「节奏看板」（`/projects/:pid/pacing`，侧栏「写作与校验」与章节页顶栏双入口），采用知页书墨双主题色谱原生 SVG 绘制多维评分/冲突折线、客观文风轨与逐章对齐的章末钩子索引色带，支持三档密度与长篇横滚/全览刷选。
  - [x] **异常区间预警与联动跳转**：自动标出“连续 N 章吸引力低于阈值”“连续多章无强钩子”与“对白占比极端偏离”区间（页内即时调参），支持图表高亮定位、单章只读速览抽屉、跳转章节编辑器/阅读器，以及一键排队补跑全书待分析/过期章节与任务完成自动刷新。
- **验收标准**：无额外模型调用开销；空章、未分析章、分析中章与过期章在图表中清晰区分；查看者只读可看，编辑者与作者可触发补分析，非成员与纯代管管理员按 404 隔离。

---

### F-05 百万字级「分层摘要金字塔」（阶段弧 / 分卷记忆压缩）（P1）
- **背景与痛点**：`context_builder.py` 当前在超出 `CONTEXT_CHAR_BUDGET` 时直接从最早章节开始丢弃逐章摘要。连载至数百章后，前中期主线脉络会整段丢失，仅靠 `memory_service` 散点召回容易遗漏跨卷因果。
- **关联模块**：`backend/app/services/context_builder.py`、`backend/app/services/outline_service.py`、`backend/app/ai/prompts/`、`frontend/src/pages/project/OutlinesPanel.tsx`、`frontend/src/components/chapter/ContextPreviewPanel.tsx`
- **功能拆解**：
  - [ ] **阶段/分卷摘要模型**：新增 `story_arc_summaries`（阶段剧情弧摘要，如每 10～20 章一段）与分卷级实绩摘要字段，记录覆盖起止章节与源章节内容指纹（用于判断源章节改稿后摘要是否过期）。
  - [ ] **AI 归档合成任务**：提供手动及完结卷触发的后台摘要合成任务，基于范围内各章分析摘要与关键事件提炼精简的阶段摘要/卷摘要，允许作者人工修订与锁定。
  - [ ] **金字塔式上下文组装**：升级 `assemble_context` 裁剪策略为「远期分卷总摘要 → 中期阶段弧摘要 → 近期逐章摘要 → 最近 N 章全文」；当早期逐章摘要因预算被裁剪时，自动退化保留其所属的分卷/阶段摘要，而非直接抹除历史。
  - [ ] **上下文预览同步**：在 `ContextPreviewPanel.tsx` 中展示分层前情提要命中与折叠情况。
- **验收标准**：500 章规模作品在默认 12000 字预算下仍能完整保留前序各卷核心主线脉络，且旧作品无分层摘要时行为与现有逐字兼容。

---

### F-07 正文多候选抽卡（A/B 对比）与编辑器行内补全（Ghost Text / `/` 指令）（P1）
- **背景与痛点**：正文生成与局部改写目前每次仅返回单条结果，写关键高潮或黄金开头时反复“生成→撤销→重生成”效率低；且所有 AI 操作均需移步右侧栏，打断沉浸写作。
- **关联模块**：`backend/app/services/generation_service.py`、`backend/app/services/rewrite_service.py`、`frontend/src/components/chapter/RewritePanel.tsx`、`frontend/src/components/scenes/RichSceneEditor.tsx`
- **功能拆解**：
  - [ ] **局部改写与续写多候选（1/2/3 路）**：扩展局部改写/光标续写接口与 `RewritePanel.tsx`，支持一次生成 2～3 个候选版本（可透传微调不同温度或走向提示），前端并排展示 Diff 并一键选用最佳项，费用预估与用量明细按实际路数准确计量。
  - [ ] **富文本 `/` 快捷指令菜单**：在 `RichSceneEditor.tsx` 光标处输入 `/`（或选中文本弹出浮动工具条）即可就地触发扩写、精简、去 AI 味、换种写法、插入作者区块，无需展开右侧停靠栏。
  - [ ] **可选行内幽灵续写（Ghost Text）**：提供可开关的光标停顿/快捷键单句轻量补全预览（灰色虚影展示，按 `Tab` 采纳、`Esc` 忽略），严格遵守 IME 中文输入法合成态（`composing`）守卫，绝不破坏富文本标记与作者区块锚点。
- **验收标准**：多候选生成中途取消或单路失败时不影响原稿安全；行内交互不破坏现有 `RichSectionGuard` 与自动保存一致性。

---

### F-09 角色语言声纹（Few-shot 台词样本 + 动态称谓矩阵）与 OOC 专项检测（P2）
- **背景与痛点**：长篇多角色对话中，模型极易把冷酷长老、市井少年写成同一种书面腔，或弄混角色之间的特定称呼（如师徒、宿敌、前任）。
- **关联模块**：`backend/app/models/entities.py`、`backend/app/services/context_builder.py`、`backend/app/services/consistency/check.py`、`frontend/src/components/entities/CharacterFormFields.tsx`、`frontend/src/components/relations/`
- **功能拆解**：
  - [ ] **角色声纹档案**：在角色卡扩展结构化「说话风格/口癖/禁语」与 1～3 条「代表性台词样本（Few-shot）」，支持从已写章节正文中一键摘录该角色的高光台词存入档案，并遵守字段级 AI 可见性设置。
  - [ ] **人物关系双向称谓**：在人物关系及按章演变记录中增加双向称谓字段（如 `A 称呼 B` / `B 称呼 A`，支持随章节关系破裂或晋升而演变），组装本章出场角色上下文时自动注入有效称谓表。
  - [ ] **OOC（人设/口吻偏离）检查项**：在一致性检查中新增可选维度「角色言行与称谓一致性」，识别明显违背角色声纹、禁语或当章有效称谓的对白并定位原文。
- **验收标准**：称谓随章节/场景演变预览准确；单书备份与设定卡导入导出（`ainovel.cards`）兼容新增声纹字段。

---

## 二、 多模态基建复用与改编扩展

### F-03 阅读器接入云端多角色神经 TTS 与有声书导出（P0 · 已完成）
- **背景与痛点**：后端已有成熟的 OpenAI 兼容与 MiniMax T2A 语音合成实现（`audio_tts.py`），阅读器也已完成 AI 台词分角与情绪识别（`ReaderAICasting.tsx`），但 `useReadAloud.ts` 仅能调用系统本地机械语音且无法保存导出。
- **关联模块**：`backend/app/media/ffmpeg.py`、`backend/app/models/reader_tts.py`、`backend/app/services/reader_{script,cloud_tts,audiobook}_service.py`、`backend/app/services/task_engine/handlers/reader_tts.py`、`frontend/src/hooks/useCloudReadAloud.ts`、`frontend/src/components/reader/{ReaderCloudCastingPanel,ReaderAudiobookPanel}.tsx`、`frontend/src/pages/ReaderPage.tsx`
- **功能拆解**：
  - [x] **角色云端音色绑定**：在阅读器配音面板支持切换「设备本地语音（免费）」与「云端神经语音」，允许作者设置作品默认音频模型（协作者使用本人配置或回退作者默认模型，互不覆盖），共享旁白、未知对白及各出场角色的云端音色（预设分组 + 自定义 `voice_id`、单句试听与同厂商过滤 AI 分角）并随单书备份 `v30` 跨实例迁移。
  - [x] **分段语音合成缓存与流式跟读**：按确定性码点分句与句段参数哈希增量缓存至媒体存储（受 `reader.cloud_tts` 音频预算与媒体配额门禁保护），阅读页双 `<audio>` 预加载高亮跟读与客户端零扣费倍速，支持边合成边听、局部改稿仅补算变更句段及 `viewer` 只读零扣费共听。
  - [x] **有声书与字幕导出**：复用内置 FFmpeg 纯音频管线，支持单章或多章合并导出为完整 **MP3** 或带 `;FFMETADATA1` `[CHAPTER]` 毫秒书签的 **M4B** 有声书文件，并同步生成时间轴对齐的 **`.srt`**（可选角色名前缀）与 **`.lrc`** 字幕。
- **验收标准**：预算超限前准确拦截；正文修订后仅重算变更句段并明确提示旧配音失效；协作者访问、所有权模型隔离与模型计费归属符合既有协作规则。

---

### F-14 轻小说正文插图嵌入（图文版 EPUB）与条漫/动态漫导出（P3）
- **背景与痛点**：平台已具备设定缩略图、AI 生图及节点式短剧画布，但小说正文无法插入场景插图导出图文 EPUB，也缺少面向漫画平台的竖屏条漫长图产出。
- **关联模块**：`backend/app/services/rich_document_core.py`、`backend/app/services/epub_service.py`、`backend/app/plugins/`、`frontend/src/components/scenes/RichSceneEditor.tsx`
- **功能拆解**：
  - [ ] **场景插图节点**：支持在场景段落间插入受媒体存储管理的插图块（本地上传、引用设定/画布成图，或按当前段落上下文 AI 生成插画并带入出场角色设定外观），对纯文本 TXT 导出自动忽略，对 Markdown / Word / EPUB 导出可选择内嵌图片。
  - [ ] **条漫/漫剧分镜长图插件**：基于现有插件机制（`app/plugins/`）或短剧画布扩展「条漫排版工坊」，支持在分镜图上叠加对白气泡/旁白框并导出适配移动端阅读的切片长图（Webtoon 格式）。
- **验收标准**：插图不影响纯文本字数统计、搜索偏移映射与作者区块坐标安全；媒体引用纳入统一生命周期清理与配额统计。

---

## 三、 连载发书、试读反馈与社区生态

### F-02 各网文平台一键排版复制 +「作者的话（作话）」字段（P0）
- **背景与痛点**：`SerializationPage.tsx` 已有存稿统计与敏感词核对，但发布仍需下载通用 TXT 再手动改缩进、空行和引号格式后贴去各平台后台，且缺少网文连载必备的“作者的话”。
- **关联模块**：`backend/app/models/scenes.py`（或章节表）、`backend/app/services/serialization_*.py`、`frontend/src/pages/project/ChapterEditorPage.tsx`、`frontend/src/pages/project/SerializationPage.tsx`
- **功能拆解**：
  - [x] **章节独立「作者的话」字段**：支持在章节编辑页与定稿抽屉维护前置/后置「作者的话」（不计入正式正文字数、不混入 AI 前情提要上下文，定稿快照独立保存，发布词表检查一并覆盖）。
  - [x] **多平台排版预设引擎**：内置主流网文平台排版规则（起点/阅文、番茄、晋江、刺猬猫、海外 Webnovel 等）及自定义规则：控制段首两全角空格缩进、段间空行与否、直角引号 `「」` 与双引号 `“”` 规范化、省略号/破折号标准化。
  - [x] **定稿抽屉一键复制**：在连载发布抽屉提供「一键复制章名」「一键复制格式化正文」「一键复制成稿作话」，复制前自动校验是否已通过最新敏感词预检。
- **验收标准**：排版转换纯无损不篡改原稿数据库正文；定稿快照与单书 JSON 备份完整保留「作者的话」。

---

### F-04 创作工坊（Workshop）扩容：Skill、小说模板、设定卡与画布工作流（P1 · 已完成）
- **背景与痛点**：`schemas/workshop.py` 中 `WorkshopKind` 目前仅支持 `style` 与 `prompt`，而平台已成熟的 `SKILL.md` 写作技能、个人小说模板、设定卡包与短剧画布工作流模板只能线下传文件。
- **关联模块**：`backend/app/schemas/workshop.py`、`backend/app/services/workshop_assets.py`、`backend/app/services/workshop_service.py`、`backend/alembic/versions/0102_workshop_asset_expansion.py`、`frontend/src/pages/WorkshopPage.tsx`、`frontend/src/components/workshop/`
- **功能拆解**：
  - [x] **扩展工坊资源类型**：将 `WorkshopKind` 扩展支持 `skill`（含输入表单定义与参考资料）、`prompt_component`（提示词组件）、`novel_template`（脱敏后的世界观/职业/大纲骨架模板及纯设定卡包）与 `drama_workflow`（画布节点流模板），通过迁移 `0102` 拓宽 `kind` 列并落地有损降级硬拒与 `sqlite_restore` 双向校验。
  - [x] **投稿前引用展开与隐私校验**：新增 `POST /api/v1/workshop/prepare` 并于提交端二次硬校验——严格展开提交者本人组件引用、剥离 `novel_template` 私密条目/隐藏字段/配图并级联清理悬空引用、剥离 `drama_workflow` 单剧角色绑定并拦截原样搬运内置预设，在审核与详情提供统一结构化预览。
  - [x] **一键导入本地库**：全站同步改名「创作工坊」并在四处个人资产库接入分享入口，支持预览输入项、五维设定与节点拓扑，一键导入个人库时受配额与插件启用态保护，遇同名/同 `slug` 返回 `409 workshop_import_conflict` 零副作用并提供另存重命名或跳过确认框。
- **验收标准**：审核状态流转、匿名投稿、上下架及操作审计与现有工坊机制一致；导入重名资源时提供清晰的跳过或重命名提示。

---

### F-10 免登录「加密试读分享链接（Beta Reader）」与段落反馈收集（P2）
- **背景与痛点**：外部责编看前三章审签、找群友内测试读时，强制对方先注册站内账号再走协作邀请门槛过高；且缺少类似网文平台“本章说”的段落级读者体感反馈。
- **关联模块**：新增 `backend/app/api/v1/share_links.py`、`backend/app/models/share_links.py`、`frontend/src/pages/ReaderPage.tsx`、`frontend/src/pages/project/OverviewPanel.tsx`
- **功能拆解**：
  - [ ] **可控范围试读链接**：仅作品作者可创建 1～N 条分享链接，支持配置「章节范围（如仅第 1～10 章或仅已定稿章节）」「访问口令」「过期时间 / 最大访问次数」「禁止复制文本 & 动态访客水印」及一键吊销。
  - [ ] **免登录轻量试读页**：访客凭链接与口令在独立只读阅读视图中看稿，浏览器本地记录访客阅读进度，严禁暴露作品设定库、作者区块、批注及未授权章节。
  - [ ] **可选段落反馈（内测本章说）**：作者开启反馈收集后，试读访客可填写昵称对指定段落点选「催更/爽点/毒点/捉虫」标签并留言（带频率限制与长度校验）；作者在编辑器侧栏汇总查看并一键转为待修改批注。
- **验收标准**：作品移入回收站、删除或吊销链接后立即返回 404；防爬限流独立于开放 API 配额。

---

## 四、 沉浸码字与团队审稿体验

### F-08 沉浸式「禅模式」+ 番茄钟/拼字冲刺 + 单场景摘要一键生成（P1）
- **背景与痛点**：日常日更 4000～10000 字时，作者需要零干扰全屏码字环境与即时码字时速激励；同时 `README` 中提到的“场景摘要由作者维护”在多场景拆分后手写负担较重。
- **关联模块**：`frontend/src/pages/project/ChapterEditorPage.tsx`、`frontend/src/components/scenes/SceneWritingPanel.tsx`、`backend/app/api/v1/scene_ai.py`
- **功能拆解**：
  - [ ] **全屏专注禅模式**：快捷键（如 `F11` 或编辑器顶栏按钮）一键收起全局导航、章节头与检视侧栏，提供柔和纸张宽度、可选「打字机光标垂直居中滚动」及微弱底栏状态（保存状态 + 本章字数 + 今日目标进度）。
  - [ ] **番茄钟与实时时速统计**：内置倒计时/锁定目标字数冲刺组件（如“45 分钟目标 1500 字”），实时计算当次会话净增手写字数与平均时速（字/小时），结束时汇总并与既有 `writing_stats` 手写统计联动。
  - [ ] **单场景摘要一键 AI 生成**：在场景摘要编辑框旁增加「AI 提炼本景摘要」按钮（及整章定稿时批量补齐空场景摘要选项），生成后经预览确认写入场景摘要。
- **验收标准**：禅模式下自动保存、断网本地草稿保护与输入法兼容性保持 100% 一致；AI 提炼的场景摘要不计入手写码字统计。

---

### F-12 编辑审稿「修订建议模式（Track Changes）」与平行剧情分支草稿（P2）
- **背景与痛点**：团队协作中，`viewer` 只能留言无法直接给改稿词句，`editor` 直接改稿又会覆盖主笔原文；此外写分岔关键剧情时缺少同章多分支探索能力。
- **关联模块**：`backend/app/models/collaboration.py`、`backend/app/services/rich_document_review.py`、`backend/app/services/chapter_version_service.py`、`frontend/src/components/scenes/`
- **功能拆解**：
  - [ ] **审稿修订建议角色/模式**：支持编辑者（或新增 `reviewer` 审校角色）开启「建议模式」，对场景正文的增删改保存为锚定原稿修订号的逐处修改提案（类似 Word 修订 / Google Docs Suggesting），主笔可逐条或批量「接受 / 拒绝」并自动生成历史版本。
  - [ ] **章节平行分支草稿（What-if Branches）**：支持从当前章节克隆出命名实验分支（如“分支 B：男主提前暴露身份”），在分支内独立编辑与调用单章 AI 试写而不污染主线章节分析、事实台账与字数统计；满意后可一键设为主线稿（原主线自动归档为历史版本）。
- **验收标准**：原稿在他人提交修订建议后发生并发修改时，能精确定位冲突区间而非静默错位覆盖；切换主线稿后自动触发修改影响过期提示。

---

## 五、 模型治理、检索架构与开放生态

### F-06 按业务场景分流默认模型（省钱路由）与主备自动故障转移（Fallback）（P1）
- **背景与痛点**：`ai_config_service.py` 目前每种模型类型（`text`）仅允许设一个全局默认模型。作者若把昂贵的旗舰推理模型设为默认，后台自动章节分析、一致性台账抽取、拆书反推也会全部消耗高价模型额度；且单一中转站限流（`429`）或故障会导致批量任务直接中断。
- **关联模块**：`backend/app/services/ai_config_service.py`、`backend/app/services/project_ai_config.py`、`backend/app/services/ai_dispatch.py`、`frontend/src/pages/AIConfigPage.tsx`
- **功能拆解**：
  - [ ] **分场景模型路由表**：在个人「模型配置」及作品级设置中，支持为不同任务槽位分别绑定首选文本模型（未设置时回退到全局默认文本模型）：
    - `creative_writing`（正文生成、续写、润色、局部改写）
    - `planning_agent`（创作向导、大纲扩展、项目智能体）
    - `fast_analysis`（章节自动分析、一致性事实抽取、摘要提炼、拆书消化、阅读页台词分角）
  - [ ] **主备模型自动降级（Fallback）**：允许为模型配置指定 1～2 个同类型备用配置；当主配置遇到连接超时、`429` 速率限制或 `5xx` 上游错误（非策略拦截或取消）时，在受控发送门禁与预算允许前提下自动切换备用配置重试，并在生成记录与 AI 用量账单中真实记录实际命中的配置与单价。
- **验收标准**：`VisibilityPolicyError` / 撤权拦截等安全错误严禁触发 Fallback 重发；批量生成费用预估按各阶段实际路由模型分别计算。

---

### F-11 账号邮箱绑定、自助找回密码、站外告警推送与 PWA 离线静态缓存（P2）
- **背景与痛点**：备份模块已具备完整 SMTP 发信实现（`backups/mail.py`），但普通用户无法绑定邮箱自助找回密码；长耗时任务失败或预算告警离开页面后无法及时获知；断网状态下新开标签页无法加载编辑器前端静态资源。
- **关联模块**：`backend/app/api/v1/auth.py`、`backend/app/services/backups/mail.py`、`backend/app/services/notification_service.py`、`frontend/src/pages/AccountSecurityPage.tsx`、`frontend/vite.config.ts`
- **功能拆解**：
  - [ ] **通用邮件服务抽取与邮箱绑定**：将 SMTP 配置提升为系统级可选通知通道，支持用户在「账号安全」绑定/验证邮箱，提供基于一次性限时哈希令牌（防枚举、带速率限制、重置后递增 `token_version` 并保留 2FA 校验约束）的「忘记密码」自助找回流程。
  - [ ] **多渠道站外通知**：在站内信偏好设置中，允许用户为「长后台任务完成/失败」「AI 预算达到阈值」「协作邀请」勾选邮件或个人自定义 Webhook（飞书 / 企微 / Discord / Bark / Telegram）推送，做好私有地址 SSRF 防护。
  - [ ] **PWA 离线壳缓存**：为前端接入 Web App Manifest 与受控 Service Worker（仅缓存构建静态壳资源，严禁缓存 `/api/*` 鉴权接口响应），实现桌面/手机主屏幕安装及断网状态下仍能打开页面访问 IndexedDB 本地应急草稿。
- **验收标准**：账号登出或切换用户时彻底隔离本地存储；未配置系统 SMTP 时自动隐藏邮件相关入口且不影响本地注册登录。

---

### F-13 对外暴露 MCP Server + Webhook 事件推送 + 细粒度读写开放 API（P2）
- **背景与痛点**：当前平台仅能作为 MCP Client 调用外部工具，且 `/api/open/v1` 完全只读，外部工具（如 Claude Desktop、Cursor、Obsidian 笔记库、自动化工作流 n8n）无法安全地检索作品知识库或回写笔记/草稿。
- **关联模块**：`backend/app/api/open/`、`backend/app/services/open_api/`、`backend/app/services/api_key_service.py`、`frontend/src/pages/ApiKeysPage.tsx`
- **功能拆解**：
  - [ ] **API Key 细粒度权限范围（Scopes）**：升级平台 API Key 模型，保持旧 Key 默认仅拥有 `read` 权限，新增可选授权范围（如 `notes:write`、`kb:read`、`chapters:draft_write`、`serialization:read`）。
  - [ ] **开放 API 增强与变更游标**：补齐按章节时点回溯有效设定的查询参数、软删除/改名增量同步事件流，以及创建作品笔记、追加章节草稿（走版本保护，不直接覆盖已定稿内容）的受控写入接口。
  - [ ] **内置远程 MCP Server 端点**：基于平台 API Key 鉴权暴露标准 Streamable HTTP MCP Server 端点（如 `/api/open/mcp`），将授权作品的「检索知识库/剧情记忆、查询角色/世界观有效状态、读取大纲细纲、读写作品笔记」封装为标准 MCP Resources & Tools。
  - [ ] **作品级 Webhook 订阅**：支持为作品配置带 HMAC 签名的出站 Webhook（如 `chapter.finalized` 定稿事件、`batch.completed` 批量完成事件），打通外部自动化归档或发布脚本。
- **验收标准**：所有外部写入走与网页端同等的输入长度校验、修订号冲突保护及每 Key 速率限制，且审计可追溯。

---

### F-15 大规模知识库 `pgvector` 原生检索、分词增强、Rerank 与扫描件 OCR（P3）
- **背景与痛点**：`retrieval_service.py` 目前把项目候选分块向量全部拉入进程内存由 NumPy 计算，且中文关键词仅使用双字二元组（Bigram，单字核心词如“剑”“蛊”“毒”不入索引），海量参考书场景下多 worker 内存重复占用高、长尾专有名词召回精度有限。
- **关联模块**：`backend/app/services/retrieval_service.py`、`backend/app/services/kb_parser.py`、`backend/app/models/`、`frontend/src/pages/project/KnowledgePanel.tsx`
- **功能拆解**：
  - [ ] **PostgreSQL `pgvector` 可选加速**：检测数据库引擎与扩展可用性——PostgreSQL 启用 `pgvector` 时走数据库侧 HNSW / 余弦距离 Top-K 索引检索（大幅降低多进程内存驻留），SQLite 开发测试环境及未装扩展环境无缝保留现有 NumPy 内存检索兜底。
  - [ ] **专有名词感知分词与单字保底**：优化 `tokenize` 策略，自动将当前作品登记的角色名、别名、世界观专有名词注入词典整体切分，并支持高信息量单字检索兜底。
  - [ ] **Reranker（重排模型）接入**：在「模型配置」支持可选的 Rerank 模型类型（兼容 Cohere / Jina / BGE-Reranker OpenAI 兼容重排接口），对混合检索 Top-N 候选做精排后再截断注入上下文。
  - [ ] **多模态/OCR 文档导入**：在 `kb_parser.py` 与拆书导入中支持对无文字层扫描版 PDF 调用已配置的视觉多模态模型提取文本后入库。
- **验收标准**：双引擎（SQLite + NumPy 与 PostgreSQL + `pgvector`）检索契约一致并通过回归测试；未配置 Rerank 模型时零感知退回现有混合打分逻辑。
