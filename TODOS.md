# 功能待办

基于 2026-11-03 对 Novelcrafter 官方文档与 aiNovel 当前源码的对比，记录功能进度和待完善的能力。

“部分已有”表示已有相关基础，待办只覆盖尚缺的部分。以下优先级为建议，不代表已经排期；未勾选项仍待完成。

本次项目功能盘点补充了第 1 项和第 14–18 项。近期建议先落地自动保存与全书搜索；核心产品能力继续完善按章节回溯设定。第 14 项（跨章节一致性检查与修改影响追踪）已实现。

2026-11-18 第 1–18 项全部交付后再次盘点，补充了第 19–25 项（已交付功能的收尾欠账）和第 26–32 项（后续功能候选）。

2026-11-30 短剧无限创作画布完成对标 LibTV 首轮 M1–M6 交付后，按深度能力差异盘点补充了第 35–44 项（LibTV 进阶能力补齐清单）。2026-12-05 第 42 项实现后，把其中的点击/框选智能选区拆为第 45 项。

## 建议优先补齐

### 1. 设定随剧情演变（Progressions / Additions）

当前状态：章节级与真实场景位置均已实现并完成验证，支持已有或计划章节的章初／章末，以及真实场景的开始／结束。旧作品的现有档案保留为待校准基础，未记录的历史需由作者校准或补录；场景位置能力与第 7 项一同交付。

- [x] 为角色、地点、物品等设定记录变化，并绑定其生效章节或真实场景。
- [x] 支持追加与替换两种变化模式，并支持对文本类型的自定义字段单独记录变化。
- [x] 根据目标章节／场景位置计算有效设定，回到早期位置写作时排除后续变化。
- [x] 将角色状态、人物关系、职业阶段及组织成员状态纳入按章节／场景回溯，生成与重写时使用截至目标位置的有效设定。
- [x] 在设定详情中展示变化及关联章节，支持查看和维护。

验收示例：角色在第 20 章晋升后，重写第 5 章时，AI 上下文仍使用当时的旧境界。

参考：[Progressions/Additions](https://www.novelcrafter.com/help/docs/codex/progressions-additions)、[Progressions on Codex Details](https://www.novelcrafter.com/help/docs/codex/progressions-codex-details)。

### 2. 全文提及追踪、跳转与出场热力图

当前状态：已实现。角色、六类世界观、组织与职业均支持名称或已有别名的字面追踪；正文编辑器提供草稿标记视图，阅读器支持标记；正文、项目聊天、独立笔记与知识库资料均可反向定位。章节热力图与时间线区分确定提及、歧义和未写章节，旧位置在改稿后会提示失效。匹配开关见第 5 项。

- [x] 在正文中自动识别并标记角色、地点、物品的名称与别名，支持跳转到对应设定。
- [x] 汇总条目在正文、聊天和笔记中的提及位置，支持反向导航（同时覆盖知识库解析资料）。
- [x] 提供提及时间线、出场频次和热力图，帮助发现长期未出场或过度集中的元素。

参考：[Codex 功能](https://www.novelcrafter.com/features/codex)、[Codex Tracking](https://www.novelcrafter.com/help/docs/codex/codex-tracking)。

### 3. 规划矩阵与支线交织视图

当前状态：已有章节、未建章细纲与独立场景均已接入。矩阵支持全部现有设定类型、按项继承／覆盖、支线推进与明确交汇；章／计划／场景顺序轴分别计算间隔，不混算。规划接入 AI 生成与重写，建章、删除来源、快照及作品备份保持兼容；场景 POV 与网格能力随第 7 项交付。

- [x] 提供章节／未建章细纲／场景与角色、地点、其他设定及支线交叉的矩阵视图。
- [x] 独立维护支线及章级／场景推进节点，展示明确交汇事件与各自顺序轴的实际位置间隔。
- [x] 在矩阵中查看和批量调整 POV、标签及全部现有类型的手动设定关联；场景可逐项覆盖或恢复继承。
- [x] 让目标位置的 POV、节点、交汇和显式参考进入 AI 生成／整章重写／局部改写，并提供只读预览。

关联能力：独立场景与场景 POV 的完整写作闭环见第 7 项。

参考：[Planning with the Matrix](https://www.novelcrafter.com/help/docs/plan/planning-with-the-matrix)、[Subplots](https://www.novelcrafter.com/help/docs/write/subplots)。

## 其余待补能力

### 4. 自定义设定字段与分类

当前状态：已实现。角色、各世界观子类型、组织与职业支持按类型配置多行、单行、下拉和条目引用字段，保留旧字段及按章变化；支持按当前整理标签或下拉条件设置任一／全部规则自动分类，查看当前或指定章节结果。完整备份／卡片已升级 v5 并兼容合法旧格式。

- [x] 支持单行文本、下拉选项和设定条目引用等更多字段类型。
- [x] 为不同设定类型配置字段，并按标签或字段组织自定义分类。

验收记录：自动化与主体真实界面验收已完成。只读分类页、读取失败重试两项当时因浏览器驱动工具的站点权限阻挡未验，2026-11-18 改用 Playwright 驱动本机 Chrome 补验通过：只读管理员的分类页、结果翻页、只读抽屉与草稿预览，以及列表、结果、分类配置、草稿预览四处读取失败后的重试（[浏览器补验](.trellis/tasks/archive/2026-11/11-18-browser-acceptance-backlog/research/verification.md)）。

参考：[Codex Details](https://www.novelcrafter.com/help/docs/codex/codex-details)、[Codex 功能](https://www.novelcrafter.com/features/codex)。

### 5. 设定条目与字段的 AI 可见策略

当前状态：已实现。角色、六类世界观、组织和职业共用策略；「永不加入」和字段隐藏适用于应用提供结构化设定的所有 AI 入口。新条目默认检测加入并开启追踪，旧条目保留兼容行为。收紧后，不能安全续跑的智能体会话保留为只读。作品备份与设定卡片升级至 v6，仍可导入合法旧格式。

- [x] 为设定条目提供“始终加入”“检测到才加入”“检测到不自动加入”“永不加入”策略。
- [x] 支持手动指定与作者配置的单向一跳关联，不递归、不绕过「永不加入」。
- [x] 支持内建、共享与旧条目级字段隐藏，作者仍可查看原值与历史。
- [x] 支持追踪开关、大小写匹配和排除短语，九类条目复用统一匹配规则。

参考：[Codex Tracking](https://www.novelcrafter.com/help/docs/codex/codex-tracking)、[Codex Details](https://www.novelcrafter.com/help/docs/codex/codex-details)。

### 6. 系列作品与跨书共享设定

当前状态：首版已实现。同一作者的系列作品可共享角色、地点及其他世界观的基础档案；显式采用后进入本书选角、规划、提及和 AI 候选，仍遵守可见策略。各书剧情变化独立，归属调整保护现有引用，单书备份恢复为独立作品。

- [x] 建立系列作品分组及系列层共享设定库。
- [x] 允许角色、地点、世界观等条目在系列内多本作品中共享。
- [x] 区分作品专属与系列共享条目，支持查看和调整归属。

参考：[Series Codex](https://www.novelcrafter.com/help/docs/codex/series-codex)。

### 7. 独立场景、场景 POV 与标签

当前状态：已实现并完成验证。旧章节原文无损保留为一个初始场景，不自动拆分；章内支持独立正文／作者摘要、POV／标签／全类型引用、按项继承覆盖、卡片／网格与排序、光标拆分和相邻合并。场景 AI 与整章保结构处理、结构历史、旧稿明确提取及作品备份形成完整闭环；真实场景时点与演变共用有效设定。跨章移动与 AI 拆并建议见第 24 项，自动保存见第 1 项，富文本能力见第 8 项。

- [x] 支持一个章节包含多个独立场景，分别维护正文、摘要和顺序。
- [x] 为场景绑定视角人物、标签和关联设定。
- [x] 提供场景卡片／网格规划与拖动排序，并支持键盘／移动端按钮替代。

验收记录：完整后端 2669 用例、前端 147 文件／1054 用例及静态／构建门禁通过；包含真实 SQLite／PostgreSQL 迁移与竞争，以及实际浏览器写作、规划、AI、取消、恢复、备份、双页冲突、撤权和移动布局闭环。测试使用隔离数据与 FakeLLM，不代表实际模型创作遵从保证；未把所有故障与类型组合标为人工穷举。

参考：[功能总览](https://www.novelcrafter.com/features)、[Planning with the Matrix](https://www.novelcrafter.com/help/docs/plan/planning-with-the-matrix)。

### 8. 富文本编辑、正文标记与分区块

当前状态：已实现。场景正文支持可视化格式、正文／区块标记及全书时间线；作者区块默认不进入阅读、导出和 AI，可逐块开启或明确确认后单次发送选区。改稿无法可靠继承格式或定位区块时须核对；作品备份已升级 v8。编辑仍需显式保存，区块转换后可从章节版本恢复。

- [x] 提供加粗、斜体、标题、列表、引用等可视化富文本格式。
- [x] 支持正文高亮标记及标记时间线，方便定位待修改内容。
- [x] 支持可折叠、拖动和命名的正文分区块，用于备注或备选段落。
- [x] 允许单独控制分区块是否进入 AI 上下文，并将分区内容转为普通正文。

验收记录：后端完整回归 2899 通过、116 跳过；专用真实 PostgreSQL 另有 92 项通过。前端 172 文件／1175 用例、lint 和构建通过；另用隔离数据、FakeLLM 与真实浏览器验证写作、核对、阅读／导出、备份和权限竞争。输入法采用浏览器模拟，未穷举所有系统原生输入法；批量提案采纳后的外部分析若在调用前后中断，需人工核对是否补跑，不能保证故障下恰好调用一次。

参考：[编辑功能总览](https://www.novelcrafter.com/features)、[Sections](https://www.novelcrafter.com/help/docs/write/sections)。

### 9. 随手笔记（Snippets）

当前状态：已实现。作品内笔记支持创建、编辑、搜索、删除、并发版本保护和备份恢复；可收藏（列表筛选）与固定（列表置顶并进入章节编辑页「笔记」栏），切换标记不改变修订号与更新时间。章节编辑页可在侧栏查看、搜索、新建和独立保存笔记，切标签或收起侧栏不丢草稿，离开页面会拦截。作品备份升级至 v9，仍可导入合法旧格式。

- [x] 提供作品内的自由笔记，用于零散想法、研究记录和待办。
- [x] 支持收藏和固定笔记，并在写作时与正文并排查看。

验收记录：后端完整回归 2903 通过、116 跳过；前端 172 文件／1180 用例、lint 与构建通过。另用隔离 SQLite 与真实浏览器验证收藏筛选、固定排序、标记不改修订号、笔记栏保存与 Ctrl/⌘+S 隔离、切标签／收起侧栏保留草稿、切换与离开拦截及 v9 导出。只读账号界面（查看者与只读管理员各验一遍）与 375px 移动端抽屉已于 2026-11-18 在浏览器补验通过。 [浏览器补验](.trellis/tasks/archive/2026-11/11-18-browser-acceptance-backlog/research/verification.md) · [跨断点草稿验收见第 23 项](#23-笔记栏跨断点丢失未保存内容)

参考：[Creating a snippet](https://www.novelcrafter.com/help/docs/snippets/snippets)。

### 10. 提示词组件与自定义输入表单

当前状态：已实现。作者个人组件库可在自己的 Skill 正文与模板覆盖中以 `{{> 标识 }}` 引用，覆盖先展开再执行原有沙箱校验，被引用时不能删除或改标识，改坏引用方会被拒绝；导出与分享到工坊时展开为正文，全局 Skill 不能引用。Skill 可声明单行／多行／下拉输入项（必填、默认值），正文以 `{{ 标识 }}` 占位；六个手动入口选用时展示表单与填入预览，服务端校验后快照，重试沿用；智能体自行加载或触发词启用时按对话代填，`start_task` 可传输入值。SKILL.md 往返保留输入项（迁移 0042、0043）。

- [x] 支持在多个提示词中引用可复用组件，并查看组件的使用关系。
- [x] 允许作者为提示词定义输入项、必填规则、下拉选项和默认值。
- [x] 在实际使用提示词时展示对应输入表单，并预览填入参数后的结果。

验收记录：后端完整回归 2938 通过、116 跳过；前端 178 文件／1222 用例、lint 与构建通过。另用隔离 SQLite、本地假模型与真实浏览器验证组件库冲突／占用／改坏拦截、导出展开，以及章节编辑页表单默认值、必填拦截、预览与实际出站补充工作流一致（含组件内占位填充、输入值不二次解析、未声明占位原样保留），智能体手动指定 Skill 的必填校验与注入顺序。批量、局部改写、场景 AI、区块改写四个入口与智能体代填路径已于 2026-11-18 在浏览器补验通过，并按出站请求核对了输入值（[浏览器补验](.trellis/tasks/archive/2026-11/11-18-browser-acceptance-backlog/research/verification.md)）；代填路径使用假模型，只验证输入项送达与工具调用的受理和拒绝，不代表代填语义正确。

参考：[Prompt Components](https://www.novelcrafter.com/help/docs/prompt-components/prompt-components)、[Prompt Inputs](https://www.novelcrafter.com/help/docs/prompt-inputs/prompt-input-creation)。

### 11. 作品级协作者邀请

当前状态：已实现。作者可按准确用户名邀请查看者或编辑者，并修改角色、撤销权限，或单独授权其使用作者模型配置（费用由作者承担）。被邀请人在书架上处理待处理邀请，接受后可看到共享作品及自己的角色。系列作者可另行邀请设定协作者。服务端按动作校验人工读写、导出、AI、智能体、任务、知识库和系列权限；撤权或降级后，进行中的任务、索引、模型发送和订阅都会失效关闭。聊天、任务输出和生成记录按实际发起人隔离。新增迁移 0044–0054。

- [x] 允许作者邀请其他用户成为指定作品的查看者或编辑者，并管理授权。
- [x] 在被邀请用户的书架中展示共享作品。
- [x] 支持系列共享设定的协作授权，并区分系列设定权限与单本作品权限。

验收记录：后端 Ruff 和 SQLite 全量回归（364 个文件）在修复 1 处迁移冻结契约测试后通过；108 个 PostgreSQL 测试文件及按领域补跑的分支均在隔离的 PostgreSQL 16.15 上通过，没有剩余跳过项，只保留既有的 strict xfail。前端 lint、构建和全量 Vitest（220 个文件、1576 个用例）通过。真实浏览器已在 2026-11-13 和 2026-11-15 两轮验证作者、查看者、编辑者（含作者模型回退、撤权与降级即时生效、智能体提案作废、知识库费用提示）；E4i-h 之后的智能体前端（受理后清空输入、被拒时不清空、已停止的工具步骤显示），以及系列设定协作者、管理员兼协作者两条路径，已于 2026-11-18 在最终代码上用隔离环境与本地假模型做了浏览器补验，全部通过（[浏览器补验](.trellis/tasks/archive/2026-11/11-18-browser-acceptance-backlog/research/verification.md)）。其中编辑者被降级后发送的场景，按用户确认改为预期「请求被拒、提示授权变化并转为只读，输入区随只读移除，未发送内容不保留」。补验中发现轮次进行时读取会话详情会偶发 404，见第 33 项。协作者的实时进度订阅与协作审计查询界面已分别完成，见第 22、21 项。部署、旧任务排空和快照回滚已在隔离的 SQLite 与 PostgreSQL 16 完成演练；未排空升级的旧任务治理待第 34 项，详见 [C8 演练记录](.trellis/tasks/archive/2026-11/11-20-collab-migration-deploy-drill/research/verification.md)。

范围说明：此项记录分享与权限协作；Novelcrafter 的参考文档不将同时实时共写列为可用能力。

参考：[Collaboration and Coauthoring](https://www.novelcrafter.com/help/docs/app/collaboration-and-coauthoring)。

### 12. Word 导出与内容组合导出

当前状态：已实现。支持 DOCX、TXT、Markdown 的正文、摘要和资料组合导出；EPUB 和项目 JSON 备份保留原有功能。

- [x] 支持 Word（DOCX）格式导出。
- [x] 支持按章节／场景选择导出正文、摘要或二者组合。
- [x] 支持将设定、聊天和笔记等创作资料按具体条目一并导出为可阅读文档。

仅导出已保存内容；聊天限定当前用户本人会话。章节摘要缺失或可能过期时会明确提示。

参考：[Novel Export](https://www.novelcrafter.com/help/docs/export/novel)。

### 13. 笔名分组、小说模板与设定缩略图

当前状态：已实现私人笔名署名与筛选、个人小说模板，以及四类设定的本地缩略图和 AI 生图；系列共享角色、世界观也支持 AI 生图。

- [x] 支持按笔名组织与筛选作品。
- [x] 支持保存和复用个人小说模板。
- [x] 为角色、地点等设定条目配置和展示缩略图。
- [x] 为设定缩略图增加 AI 生成图片入口。

参考：[功能总览](https://www.novelcrafter.com/features)。

## 本次功能盘点补充（2026-11-03）

### 14. 全书一致性检查与修改影响追踪

当前状态：已实现。一致性检查由作者手动发起，逐章抽取事实台账后跨章比对，产出带原文证据、可跳转、可跟踪状态的「潜在冲突」清单；修改影响追踪分两级：正文保存后按指纹即时标出该章已过期的章摘要、剧情记忆和设定变化（不调用模型），并可手动评估影响，按改动前后的事实差异列出可能受影响的后续章节，逐项确认复核。两者都不自动改写任何内容，评估不改变问题清单的状态；新增数据随作品备份（v13）迁移。此前 SQLite 慢模型下协作者进度流的中断问题已修复并补验，见第 22 项。已知限制：受影响章节只依据后续章节已有的最新事实台账判断，尚未抽取或已过期的章节列为「无法判断」并引导先运行检查；评估需要该章改动前的台账，每章只保留最近一次评估；结论由模型给出，可能误报或漏报。

- [x] 按全书或指定章节范围检查人物经历、人物状态、物品去向、时间顺序和伏笔前提之间的矛盾。
- [x] 为每个问题展示相关章节、原文证据和修改建议，支持跳转定位。
- [x] 支持将问题标记为待处理、已解决或已忽略，并在正文变化后重新核查。
- [x] 修改早期剧情后，提示可能受影响的后续章节、摘要、剧情记忆和设定，由作者确认复核或更新。

验收示例：将第 5 章改为“佩剑已毁”后，能提示第 12 章继续使用该剑的潜在冲突，并展示两处原文。

验收记录：一致性检查部分完成后的后端完整回归为 6725 通过、845 跳过、1 失败（向导协作撤权用例，单独重跑 3 次通过，判定为高负载偶发，未查根因）；此后的缺陷修复与修改影响追踪只跑了受影响测试：一致性相关后端用例 294 通过，本地 PostgreSQL 16.15 上 10 个一致性迁移／协作用例通过；前端 241 文件／1718 用例、lint 与构建通过。一致性检查另用隔离 SQLite、本地假模型与真实浏览器验收了 13 项（佩剑示例、台账复用、范围检查、失效提示、状态冲突、权限、出站内容、备份往返等），发现的 3 个缺陷与修改影响追踪的界面（影响页签、评估流程、编辑页提示）已于 2026-11-18 在浏览器补验通过（[浏览器补验](.trellis/tasks/archive/2026-11/11-18-browser-acceptance-backlog/research/verification.md)）。补验中修复了两处：1280 宽下编辑页页头被工具栏挤没导致过期提示不可见，以及问题抽屉保存后焦点落到第一个状态选项。慢模型下进度流两轮均未中断，轮询兜底路径未在浏览器中走到。2026-11-17 用户要求提交、收尾并推送，按现有验证记录交付：推送时包含全部改动的最终后端完整回归尚在运行，未记为通过。测试使用隔离数据与 FakeLLM，不代表真实模型的检出率。

关联待办：第 1 项设定随剧情演变、第 2 项全文提及追踪、第 16 项全书搜索与批量修订。

### 15. 自动保存与异常草稿恢复

当前状态：已实现并验收。章节标题和场景正文停顿约 1.5 秒后自动同步。已打开的编辑器可在断网时继续写作，联网后用同一账号和浏览器找回本地草稿，正文格式、作者区块和标记一并恢复。服务端版本变化时可以核对差异或下载草稿。

- [x] 在手动编辑停顿后自动保存标题与正文，清晰展示保存中、已保存和保存失败状态。
- [x] 保留本地草稿，刷新、异常关闭或网络中断后重新打开时可恢复。
- [x] 网络恢复后允许重试同步，并在覆盖服务端内容前识别版本差异。
- [x] 检测多标签页或多端编辑冲突，让作者比较并选择保留的版本。
- [x] 与后台 AI 写作任务、现有版本恢复机制协调，避免自动保存覆盖新生成的正文。

2026-11-18 验收。前端 lint、构建及 1757 项测试通过，后端 Ruff 通过，SQLite 全量 6770 项通过、19 项预期失败。Chrome 实测断网后重开、回执丢失、多端冲突、权限变化和存储失败。详见[任务](.trellis/tasks/archive/2026-11/11-17-autosave-draft-recovery/prd.md)和[验收记录](.trellis/tasks/archive/2026-11/11-17-autosave-draft-recovery/research/verification.md)。

### 16. 全书搜索与批量修订

当前状态：已实现。作品工作区支持按原文查找全部或指定范围内的章节，打开阅读页可定位到具体命中。编辑者可逐处勾选并提交修订。撤销时若任何受影响章节又被编辑或删除，整批停止并列出冲突章节。

2026-11-18 已用真实浏览器验证搜索定位、跨页勾选、整批撤销、协作者编辑冲突及失败重试。备份 v14 的「章节版本」选项可携带批次历史。[任务需求](.trellis/tasks/archive/2026-11/11-18-book-search-batch-revision/prd.md) · [验收记录](.trellis/tasks/archive/2026-11/11-18-book-search-batch-revision/research/verification.md)

- [x] 搜索全书正文，支持限定章节范围，展示命中片段并跳转到对应段落。
- [x] 支持人物改名、地名统一和术语调整等跨章节替换。
- [x] 替换前展示逐章差异，允许逐项勾选确认。
- [x] 为一次批量修订保留记录，支持整批撤销；若修订后章节又发生变化，应提示冲突。

验收示例：将某地名统一修改时，能预览所有命中位置、排除不应替换的片段，并撤销本次批量修改。

关联待办：第 2 项全文提及追踪、第 14 项修改影响追踪。

### 17. AI 用量与费用管理

当前状态：已实现。迁移 `0061` 新增调用计量、模型单价、预算和全站用量查看权限，`0062` 增加分时定价，`0063` 增加缓存命中输入计价。费用从计量启用后累计，旧生成日志可在原入口查询。

- [x] 记录文本、图片、向量等模型调用，覆盖正文生成、自动分析和重试。
- [x] 按作品、模型、任务类型和时间范围查询汇总，支持查看指定章节的调用明细。
- [x] 模型配置支持人民币和美元单价，区分实际、估算、未知用量。调价后的新调用使用新单价。
- [x] 模型可启用分时定价。默认北京时间，每天可添加多个可跨零点的空闲时段，共用一档空闲价。调用和重试按各自发送时刻选价，批量预估和明细展示计价档位。
- [x] 文本模型可为固定价或高峰／空闲两档设置缓存命中单价。明细显示实际命中量及该次调用的命中价，批量预估按普通输入价。
- [x] 在批量生成前展示正文生成与自动分析的预计费用，按活动场景计算正文调用次数。
- [x] 账号预算按北京时间自然月重置，作品预算按全书累计且只计作者承担的费用。协作者自费计入其本人账号预算。达到阈值或额度时提示。
- [x] 管理后台提供独立的「全站 AI 用量与费用」只读页面，支持查看全站汇总与调用明细。

验收覆盖首次生成失败、重试、自动分析逐次入账，以及按档位计算缓存命中费用。隔离 Chrome 验证多时段保存与删除、个人和作品预算、批量预估、章节明细和全站筛选。SQLite 与 PostgreSQL 16 验证旧定价和历史金额保留、迁移及多时段数据的降级保护。[实施与验收](.trellis/tasks/archive/2026-11/11-18-ai-usage-cost-management/implement.md)

### 18. 连载与存稿工作台

当前状态：首版已实现。作品导航提供共用排期、定稿存稿统计和分平台发布记录。修改草稿后仍保留上次定稿，跨平台补发只完成一次首发。

- [x] 独立维护待修订、待校对、定稿、已发布等编辑状态，区分正文生成完成与作者确认定稿。
- [x] 支持设置日更目标与发布日历，展示计划进度和待发布章节。
- [x] 根据可发布存稿和更新计划计算存稿可支撑天数。
- [x] 支持手动标记发布渠道、发布时间，并保留当次发布的正文版本。
- [x] 展示当前草稿与已发布版本的差异，方便后续修订与重新导出。

首版范围：排期、存稿统计、手动标记发布与发布版本留档；自动对接外部发布平台另行评估。

验收示例：每天计划发布两章、已有十章定稿未发布时，显示可支撑五天；标记发布后仍可查看该次发布的原始版本。

验收记录：桌面与窄屏 Chrome 验证 10 章定稿可支撑 5 天，同章先后发往两平台后为 4 天余 1 章。三个格式的历史下载都保留了起点首发正文。单书备份 v15 包含连载资料，兼容旧备份。前端全量 1,803 项通过，后端全量 6,933 项通过、19 项预期失败。默认环境跳过的 9 项已在双库专项通过。[实施与验收](.trellis/tasks/archive/2026-11/11-18-serialization-workbench/implement.md)

## 已交付功能的收尾欠账（2026-11-18 盘点）

第 1–18 项全部交付后，对照各项验收记录与 README「当前限制」整理出的遗留项。这些不是新功能，而是已交付能力里明确记下的未验收、未查清或受限部分。

### 19. 补齐未做的浏览器验收

当前状态：已完成（2026-11-19）。下列七组共 59 个场景已在最终代码上用隔离环境、本地假模型和本机 Chrome 做了浏览器验收，全部通过（[浏览器补验](.trellis/tasks/archive/2026-11/11-18-browser-acceptance-backlog/research/verification.md)）。过程中就地修复两处前端小缺陷：1280 宽下章节编辑页页头被工具栏挤没，以及一致性问题抽屉保存后焦点落到第一个状态选项。智能体编辑者被降级后发送的场景按用户确认调整了预期。会话详情偶发 404 记为第 33 项。验证上限：智能体代填只验证到输入项定义送达与工具调用受理，假模型验不了代填语义；慢模型下的轮询兜底路径未在浏览器中走到；窄屏为视口模拟。

- [x] 修改影响追踪：影响页签、评估流程和编辑页过期提示（第 14 项）。
- [x] 一致性检查：浏览器验收后修改的 3 个缺陷复验（第 14 项）。
- [x] 作品协作：系列设定协作者、管理员兼协作者两条路径（第 11 项）。
- [x] 智能体前端：E4i-h 之后的改动，即发送后清空输入、已停止的工具步骤显示（第 11 项）。
- [x] 自定义分类：只读分类页、读取失败重试，此前因浏览器站点策略阻挡未验（第 4 项）。
- [x] 随手笔记：只读账号界面与移动端抽屉（第 9 项）。
- [x] Skill 输入表单：批量、改写、场景区块入口与智能体代填路径（第 10 项）。

### 20. 向导协作撤权用例的偶发失败

当前状态：已完成（2026-11-19），只改测试，未改产品代码。[根因记录](.trellis/tasks/archive/2026-11/11-19-flaky-wizard-revoke-resource-conflicts/research/root-cause.md)

`test_resource_conflicts`：已查清并修复，属用例时序问题。用例在生成任务进行中提交的角色向导若先写入新角色，作品的 AI 可见性快照就会变化，生成任务按设计失效关闭；另有一处假模型响应取错。改为由用例控制先后后，并发重复 200 次全部通过。

向导协作撤权用例（`test_revocation_notification_after_commit_still_finalizes_from_receipt`）：在负载下重复 296 次未复现。按审查加诊断收口：撤权取消可能落在 done 核验中、done 已发布后、收尾中、任务结束后四处，各补了确定性用例，全部正确按收据收尾并释放资源，产品侧未发现竞争。最可能的原因是当时全量运行中 GC 暂停导致的等待超时（同日已由 `af3137b` 修复），但无法确认那次回归启动于修复之前，**原失败仍未复现，不能保证就是已覆盖的落点之一**。该用例与新增用例失败时会输出任务状态与收据标记，超时则表现为 `TimeoutError`，下次可直接区分。

新发现：本次在同机 9 个测试进程并发时，`test_tasks.py::test_global_limit`（未改动）失败 1 次，单独运行 20 次全部通过。它在排队后固定等 0.05 秒再断言排队位置，疑为负载下的时序假设，未查根因。

- [x] 定位失败根因，区分测试非隔离与撤权逻辑本身的竞争（未复现，按审查加诊断收口，见上）。
- [x] 修复后在高负载下重复运行确认不再出现。
- [x] 同样定位并修复 `test_resource_conflicts` 的偶发失败。
- [ ] 查清 `test_global_limit` 在重负载下的偶发失败。

### 21. 协作审计查询界面

当前状态：已完成（2026-11-19）。作品与系列作者均可在现有协作者面板的「协作审计」标签页按成员、动作、结果和时间范围查询本资源的协作审计与合法参与方失败记录；服务端在查询层排除非作者越权尝试，并对未确认目标的失败邀请（含 `invitee_unavailable`）在 SQL 筛选和响应中双层脱敏，保持已禁用与不存在账号不可区分。管理员在「操作日志」（`/admin/audit-logs`）新增只读「协作审计」标签页，复用现有 `audit.read` 权限，可查全站（含已删除作品／系列快照、越权尝试及 `resource_id = 0`），且不受管理操作日志 `audit.cleanup` 按日期清理影响。

验收记录：后端 `ruff` 通过，SQLite 全量回归 `6955` 通过、`10` 跳过、`19` 预期失败；隔离 Docker PostgreSQL 16 专项（`test_collaboration_audit_query_postgresql.py`）通过。前端 `eslint`、`tsc -b && vite build` 与 Vitest `262` 文件／`1821` 用例通过。隔离环境与本机 Chrome 桌面（`1280×900`）和移动端（`375×812`）实测 8 项场景全部通过（作品抽屉、防枚举与越权隔离、协作者 404 隔离、系列卡片、管理员全站与已删作品／`#0`、管理日志清理隔离、无 `audit.read` 拒访、375px 无横向溢出）。详见[验收记录](.trellis/tasks/archive/2026-11/11-19-collaboration-audit-query-ui/research/verification.md)。

- [x] 为作者提供本作品协作审计的查询界面，支持按成员、动作和时间筛选（同步覆盖系列设定协作）。
- [x] 明确管理员在全站操作日志中能否查看协作审计，并与现有权限保持一致（复用 `audit.read` 只读查看，不受 `audit.cleanup` 清理影响）。

### 22. 协作者的实时进度订阅

当前状态：已完成（2026-11-20）。① 已通过 `AgentHandler.stream_guard`（`publication_only=True`）及 `SendGuard._agent_stream_shape` / `_verify_agent_conversation` / `stream_evidence._verify_agent_change_frame` / `publication_successor` 对协作者开放 `agent.turn` 受控 SSE 实时流订阅（含多轮跨断点续跑、中途重连快照与早订阅，`kb.index` / `book.import` 仍保持 404）；撤权、降为查看者、关闭 `allow_owner_ai`（含无通知直接改库）、改密、停用、重邀或收紧可见性时立即以 `error {code: "permission_denied"}` 断开且零泄露后续帧；前端将 `'agent.turn'` 纳入 `COLLABORATOR_STREAM_KINDS`，`useAgentConversation` 与 `useTaskStream` 为已就绪且具 `canUseAgent` 能力的协作者开启实时流并在失权时立即切只读或不可访问。② 修复 SQLite 慢模型下协作者任务进度流中断：在 SQLite 默认回滚日志模式下，`_task_frame_lease` 建立真实 C 层 `SHARED` 读事务并经 8 项物理身份校验供 4 处共享读核验复用（与出站 `_send_lease` 的 `RESERVED` 写锁零互斥、仍阻塞写方 `COMMIT`；WAL 模式保守回退写锁），同时修复持共享帧租约时 `personal_projection._final_visibility` 新开连接的三方死锁与 `engine.subscribe` 初始快照投影期间任务推进误报 `permission_denied` 的竞态，并移除 `consistency/check.py` 与 `impact_task.py` 中的 `SQLITE_SEND_GAP` 临时休眠。

验收记录：后端 `ruff` 通过，SQLite 全量回归 `6976` 通过、`11` 跳过、`19` 预期失败；隔离 Docker PostgreSQL 16 专项（`test_collaboration_stream_agent_postgresql.py`）通过。前端 `eslint`、`tsc -b && vite build` 与 Vitest `262` 文件／`1822` 用例通过。隔离环境 + 本地假模型 + 本机 Chrome（`1440×960`）实测 3 项场景全部通过（编辑者智能体实时流与提案确认续跑、运行中降级 `43ms` / 撤权 `30ms` 即时断开且零泄露、SQLite 下响应头 `>5.5s` 慢模型一致性检查与智能体轮次全程单条 `200` SSE 不断线，`pageErrors: []`）。详见[验收记录](.trellis/tasks/archive/2026-11/11-19-collaborator-realtime-progress-subscription/research/verification.md)。

- [x] 为协作者提供智能体轮次的实时流式订阅，撤权或降级后立即断开。
- [x] 修复 SQLite 上协作者任务进度流在慢模型下中断的问题。

### 23. 笔记栏跨断点丢失未保存内容

当前状态：已完成（2026-11-20）。章节编辑页在桌面侧栏和移动端抽屉间切换时，保留当前笔记、草稿标题和正文，以及未保存提示。

验收记录：隔离 SQLite 环境下用 Chrome 在 1024 px 与 375 px 间双向切换，覆盖已有和新建笔记、关闭与离页确认、笔记快捷键独立保存及只读协作者。

- [x] 跨越断点时保留笔记栏草稿。

### 24. 场景跨章移动与 AI 拆并

当前状态为已实现（2026-11-20）。同书场景可预览位置与继承差异后跨章移动，旧历史仍可对比。AI 可对保存稿给出拆分点或同章合并建议，作者确认后应用。

验收覆盖 SQLite、PostgreSQL、Chrome 桌面和窄屏。前端 1829 项通过。后端全量初次并行未通过的 27 项在终版串行复跑全部通过，完整结果见 Trellis 任务 `11-20-scene-cross-chapter-ai-restructure` 的验收记录。

- [x] 支持把场景移动到其他章节，并保持规划、设定变化锚点、提及位置和结构历史一致。
- [x] 提供 AI 拆分与合并建议，由作者确认后应用。

### 25. 多进程任务调度与部署演练

当前状态：C1–C8 已完成本地验收，支持满足条件的多 worker 与多实例部署；默认仍为一个 worker。SQLite 限同机，跨实例需要验证内部网络和共享备份目录。OrbStack 内置 Docker 的跨网络隔离未通过，不能依赖其默认 bridge 隔离。协作旧版的升级、旧任务排空和快照回滚已在两种数据库演练；未排空升级后的旧任务治理见第 34 项。详见 [C7 验收记录](.trellis/tasks/archive/2026-11/11-20-mp-deploy-acceptance/research/verification.md)及 [C8 演练记录](.trellis/tasks/archive/2026-11/11-20-collab-migration-deploy-drill/research/verification.md)。

- [x] 让任务调度支持多 worker 或多实例部署，避免重复调度和误标中断。
- [x] 演练协作相关迁移的部署、旧任务排空与回滚，并记录操作步骤。

## 后续功能候选（2026-11-18 盘点）

以下条目来自 2026-11-18 的功能盘点，实施与验收进度见各项说明。

### 26. 写作统计与码字目标

当前状态：个人写作统计已接入连载工作台。按人、作品和北京时间统计成功保存的正文，支持日目标、周目标及趋势筛选。旧书从计量启用后开始，单书导入从本次导入起算。[验收记录](.trellis/tasks/archive/2026-11/11-23-writing-stats-goals/research/verification.md)

- [x] 按天记录作者手动写作的字数，与 AI 生成字数分开统计。
- [x] 支持设置每日或每周码字目标，展示完成进度与连续写作天数。
- [x] 提供按作品和时间范围的趋势图，并在连载工作台中与存稿可支撑天数对照。

验收示例：设定每日 3000 字目标，当天手写 2000 字、AI 生成 5000 字时，进度显示为 2000／3000。

### 27. 站内通知

工作台铃铛已接入四类提醒，桌面和 375px 手机宽度都已验证。协作权限撤销后，旧通知从列表和未读数中移除，重新接受邀请也不能打开原通知。[浏览器验收记录](.trellis/tasks/archive/2026-11/11-23-in-app-notifications/research/browser/verification.md)

- [x] 提供统一的通知入口与未读计数，覆盖协作邀请、任务完成或失败、预算阈值和检查结果。
- [x] 通知可跳转到对应位置，支持标记已读与按类型关闭。
- [x] 撤权后不再向该用户推送相关作品的通知，已有通知不泄露其无权查看的内容。

### 28. 协作批注

已实现。查看者和编辑者可从章节「查看」页选中原句发起讨论，作者可在同一处回复和处理。已验证重复原句定位、改稿后平移或失效、过期选区保留草稿，以及 v17 单书备份和两种数据库的整库恢复。详见[浏览器验收](.trellis/tasks/archive/2026-11/11-23-collaboration-annotations/research/browser.md)和[整库恢复记录](.trellis/tasks/archive/2026-11/11-23-collaboration-annotations/research/native-backup-validation.md)。

- [x] 允许协作者对正文选区添加批注并回复，作者可标记为已处理。
- [x] 正文修改后批注位置失效时给出提示，而不是静默错位。
- [x] 普通阅读、书稿导出和 AI 上下文默认排除批注。单书备份和整库备份都完整保留批注与回复，恢复后可继续审阅。

### 29. 发布前检查与外部平台对接

已实现两级词表、定稿和发布前的原稿定位、首次投稿前的定稿 TXT 下载。起点、番茄和晋江均提供人工投稿途径；三家的第三方发章授权、测试作品和发布回执仍待核验。[平台调研](.trellis/tasks/archive/2026-11/11-23-publication-preflight-integrations/research/platforms.md) · [浏览器验收](.trellis/tasks/archive/2026-11/11-23-publication-preflight-integrations/research/browser-verification.md) · [数据库验收](.trellis/tasks/archive/2026-11/11-23-publication-preflight-integrations/research/database-verification.md)

- [x] 支持维护敏感词表，在定稿或标记发布前检查并定位命中位置。
- [x] 评估主流连载平台的发布接口或导出格式，确定可自动对接的范围。
- [ ] 对可对接的平台实现发布，结果写回现有的分平台发布记录。待取得官方作者写入权限并验证实际发布回执后接入。

### 30. 故事内时间线

已实现每书固定历法、章景日期、故事与章节两种顺序及带日期证据的一致性检查。桌面和 375px 窄屏已验证日期录入、刷新、跨章移动、回跳及协作者权限。SQLite 和 PostgreSQL 已验证单书及整库恢复。[需求与验收](.trellis/tasks/archive/2026-11/11-23-story-timeline/prd.md) · [验证记录](.trellis/tasks/archive/2026-11/11-23-story-timeline/research/verification.md)

- [x] 为章节或场景记录故事内时间，支持自定义历法。
- [x] 提供按故事内时间排列的时间线视图，与章节顺序对照以呈现倒叙和插叙。
- [x] 让一致性检查使用已记录的故事内时间判断时间顺序冲突。

### 31. 朗读

阅读页已接入本机中文朗读、逐段高亮、角色选声与情绪朗读，可用已配置的文本模型分析本章、选择角色音色，再逐句纠正或试听。macOS Chrome 已验证多个本机角色声音和情绪参数，待人工确认听感。[需求与验收](.trellis/tasks/archive/2026-11/11-23-reader-read-aloud/prd.md) · [实施与验证记录](.trellis/tasks/archive/2026-11/11-23-reader-read-aloud/implement.md)

- [x] 在阅读页提供朗读，支持调节语速、暂停并高亮当前段落，用于听稿校对。

### 32. 登录方式与本机 MCP 插件

Linux DO、GitHub 登录、验证器动态码、一次性恢复码和带审计的人工恢复已接入。双进程验证了同一作者从两个入口完成第二步后仍能访问原书架及私人插件。2026-11-26 联合测试的外部身份交换使用测试适配器；2026-11-27 提交 `7e17c02` 已确认 Linux DO 和 GitHub 真实应用从授权页返回原书架的验收通过。[登录验证](.trellis/tasks/archive/2026-11/11-26-oauth-two-step-login/research/verification.md) · [联合验收](.trellis/tasks/archive/2026-11/11-26-login-methods-local-mcp/research/integration.md)

- [x] 支持 OAuth 第三方登录与两步验证。
- [x] 支持托管部署者预装并登记的本机 stdio MCP 插件。已验证作者自行启用、真实工具调用、双实例版本差异与进程回收。[插件验收](.trellis/tasks/archive/2026-11/11-26-managed-stdio-mcp/research/verification.md)
- [x] 分别用真实 Linux DO 和 GitHub 应用完成一次从平台授权页回到原书架的验收。

### 33. 智能体轮次进行时会话详情偶发 404

当前状态：已完成。作者和编辑者在轮次推进时读取会话详情，服务端会在同一快照内重读完整详情。并发回归覆盖检查点、步骤游标、提案预览刷新和轮次完成，另验真实撤权和身份替换。[验证记录](.trellis/tasks/archive/2026-11/11-27-agent-conversation-transient-404/research/verification.md)

- [x] 复现检查点与步骤游标推进导致的 404；单独更新进度百分比时请求成功。
- [x] 修复会话详情读取竞争，覆盖作者、编辑者和连续更新。
- [x] 核对第 11 项 E4i-h。详情 404 可触发前端权限处理，当时缺少与提示对应的请求记录，同源性无法确认。

### 34. 旧任务与未决提案的安全核对

当前状态：已完成真实 0043 → 0079 快照的 SQLite、PostgreSQL 隔离验证。现场处置见[人工核对方案](.trellis/tasks/archive/2026-11/11-27-legacy-task-proposal-reconciliation/design.md)。

- [x] 核实旧执行体退出、原章节状态和当前占用。在受控单任务副本中分别恢复草稿和已完成，重启后正文及历史保持一致，原任务仍中断，项目级清理失败记录仍保留。排队、来源不明或已有后继占用时停止复位。[章节实测](.trellis/tasks/archive/2026-11/11-27-legacy-task-proposal-reconciliation/research/chapter-results.md)
- [x] 核对旧版取消与升级后取消重发。受测创建角色提案的全部 18 个旧字段保持一致，重启后仍待确认，角色数为零。外部工具须另查实际回执。[提案实测](.trellis/tasks/archive/2026-11/11-27-legacy-task-proposal-reconciliation/research/proposal-verification.md)

有可用升级前最终快照时，按 [0043 升级与回滚步骤](README.md#从-0043-升级作品协作) 恢复到独立目标；恢复快照后仍须分别核对任务、章节及提案。[回退对照](.trellis/tasks/archive/2026-11/11-27-legacy-task-proposal-reconciliation/research/restore.md)

## 短剧无限画布对标 LibTV 进阶补齐（2026-11-30 盘点）

短剧无限创作画布已完成首轮 M1–M6 交付（涵盖五大节点 `text`/`script`/`image`/`audio`/`video`、角色化连线与首尾帧运镜、视频抽帧与多候选择优、上下游过期追踪、剧本拆镜与 2×2/3×3 分镜宫格切图、双向存回、5 模式图像编辑工坊与 2D 球面导演机位、全局音频模型与 TTS 波形节点、多轨视频/音频时间线剪辑与 MP4 导出，以及项目智能体 7 个白名单工具双入口操控）。

以下第 35–44 项对照 LibTV 完整产品矩阵（第 45 项为第 42 项实现后拆出的后续项），逐项记录进阶能力及其当前交付状态，按推荐落地优先级排序（P1 投入产出比最高、不强依赖新专有模型；P2 体验跃升明显；P3 偏重外部专有模型生态或实时协同底座）。

### 35. 时间线字幕轨、台词自动入轨与成片字幕烧录（P1）

当前状态：已完成。前后端 5 项交付物及文档/规范同步均已落地并通过验证：后端 Ruff 全绿，覆盖 `drama`、`media`、`project_transfer`、`feature_plugins`、`plugin`、`config_security`、`endpoint_guard`、`ai_video_probe` 的全部受影响测试集 429 项通过（20 项 PostgreSQL 专属迁移测试在 SQLite 环境下自动跳过，其中新增 `test_drama_canvas_subtitles_and_erase.py` 73 项全过）；前端 `eslint`、`tsc -b && vite build` 及全量 Vitest（318 个测试文件 / 2156 项用例，含主题配色守卫与字幕/API/状态单测）全绿。未跑真实浏览器 E2E 与全库 8301 项历史迁移回归。

- [x] 扩展 `DramaCanvas.timeline` JSON 契约与 `CanvasExportCreate` 校验，新增 `subtitles` 轨道项（含 `id`、`text`、`start_ms`、`end_ms`、`speaker` 及样式字段 `font_size`、`color`、`outline_color`、`position`、`margin_v`、`bg_opacity`）；字幕配置作为文本数据随单书备份（v22+）保留，导入后置重映射节点并保留时间戳。
- [x] 在 `CanvasTimelineDock.tsx` 新增可视化字幕轨，支持新增/编辑/拆分/合并/删除字幕条、100ms 吸附拖拽及键盘／表单调时、样式应用到全部，以及按裁剪／转场时间实时叠加预览。撤销／重做与 409 冲突重放无损保留字幕。
- [x] 支持「从上游台词一键生成字幕」：按入轨视频片段的起止时间，优先关联上游 `audio` 台词，其次 `script` 拆镜 `dialogue`，避免转场区字幕重叠；支持标准 `.srt` 导入／导出及只读查看者导出。
- [x] 扩展后端 `ffmpeg.render_timeline`：安全 ASS 文案与路径转义、三种视频链末硬烧录、中文字体探测及容器字体包、字幕环境故障降级告警，并清理临时目录及取消中的子进程。
- [x] 视频卡片及详情接入「字幕 / 水印擦除」：视频进度抽帧／海报回退、1–8 区域及预设／数值调整／二值蒙版、可选时间窗、本地 `delogo` 与第三方 API、独立新版本及历史回切、分镜引用派生节点；活动任务恢复与源／目标忙碌保护。

验收示例：从 3 个带配音节点的视频一键生成时间线与字幕轨，将第 2 条字幕改为底部居中大字号并导出 MP4，真实成片播放画面中字幕时间轴、文字内容与转场偏移严格对齐，导出的 `.srt` 可被外部播放器正确加载。

### 36. 画布便签节点与音视频帧级审片批注（P1）

当前状态：已完成。前后端全部交付物、迁移 `0090`、单书备份 v23 及规范/README 同步均已落地并通过自动化验证：后端 Ruff 全绿，宿主环境覆盖全部短剧画布、迁移、备份、智能体、协作批注、管理员及 23 个版本断言测试共 42 个测试文件 **540 项通过、9 项跳过**（跳过项为未配置隔离 PostgreSQL 测试库时的 PG 专属迁移分支，含新增 `test_drama_canvas_notes_and_comments.py` 41 项全过）；前端 `eslint`、`tsc -b && vite build`（`@xyflow/react` 保持懒加载隔离，无超限 chunk）及全量 Vitest（**321 个测试文件 / 2249 项用例**，含主题配色守卫、`comments.test.ts`、`commentController.test.ts`、`mediaReview.test.ts`）全绿。未执行真实浏览器人工 E2E、隔离 PostgreSQL 实库及全库 8381 项历史回归。

- [x] 新增 `note` 便签节点类型（支持标题、安全 Markdown 备注与 6 种亮暗自适应语义底色），明确不参与 DAG 连线与 AI 生成、不触发上下游过期、整组与智能体运行自动跳过，支持 `Ctrl/Cmd+Z` 撤销、409 冲突重放、分组归属、工作流模板及单书备份 v23 迁移。
- [x] 在画布及图片/视频灯箱与音频节点中新增审片批注能力（独立表 `drama_canvas_comments`，迁移 `0090`）：支持画布自由坐标、图片局部归一化锚点、视频毫秒时间码（含可选画面局部坐标）、音频时间码与通用节点 5 类锚点打点评论、两层嵌套回复、幂等 `operation_id` 防重与标记「已解决」/重新打开；批注写入与画布结构 `revision` 隔离。
- [x] 在画布顶部工具栏提供未解决批注计数与审片抽屉（支持状态/类型筛选与嵌套回复），点击画布/图片/视频/音频批注自动平移缩放聚焦到对应坐标或节点，打开图片灯箱高亮局部锚点，或打开懒加载视频审片灯箱并精确暂停定位至目标毫秒帧（支持 `±40ms`/`±100ms` 步进与进度条标记点）。
- [x] 复用作品协作权限契约：作者/编辑者/查看者按角色权限参与审片（查看者可评论与回复但不可改画布/解决/删除），非成员（含管理员与已撤权用户）实时返回 404 不暴露内容；删号自动匿名化署名；单书备份 v23 保留便签与审片讨论（排除媒体结果绑定并兼容合法 v1–v22），删节点/画布/剧/彻删项目级联清理。

验收示例：审片者在某视频节点 `00:02.4` 处标注“镜头推进过快”，导演点击批注直接跳转并定位到该视频帧，修改运镜提示词重跑后将该批注标记为已解决。

### 37. 专业摄影控制面板：一键角色三视图与电影灯光控制器（P1）

当前状态：已完成。无限创作画布已补齐一键角色三视图／2×2 多表情设定表生成、无边框 3×1 宫格拆图与可视化电影灯光控制器，零数据库表变更与零 Alembic 迁移（保持 schema `0092` 与单书备份 v24）。

- [x] 在角色造型引用节点与普通图片节点增加「一键生成三视图 / 设定表」快捷动作：支持选择「正/侧/背三视图（3×1）」或「2×2 多表情设定表（支持自定义 4 项表情）」，非默认角色造型无图时自动回退同角色默认造型图；生成后按 `current_result.params` 一键调用扩展后的 M2 宫格切图（`3×1`/`2×2`，固定 `auto_trim_border=false`、`spawn_videos=false` 零串栏直切，单格 `< 256px` 返回 `warnings`）拆分为独立参考图节点。
- [x] 新增可视化电影布光控制器（`CanvasLightingControls.tsx` + `CanvasLightingModal.tsx`）：支持在 2D 球面极坐标舞台直接拖拽主光（Key）、补光（Fill）、轮廓光（Rim）方位角（`-180°..+180°`）与俯仰角（`-30°..+85°`），调节光强（`0–100%`）、色温（`2700K–8000K`）、电影色纸、明暗光比（`1:1`–`16:1`）与主体锁定，内置 5 套电影经典布光预设（伦勃朗光、蝴蝶光、赛博双色霓虹、黄金时刻逆光、低调悬疑）；所有舞台与色温颜色托管于 `palette.ts`（零硬编码，通过 `noHardcodedColors.test.ts`）。
- [x] 将布光结构化参数接入图像编辑工坊（新增 `lighting` 模式、`camera_angle` 支持可选叠加 `lighting` 组合重绘）、普通图片节点 `settings.lighting`（生图注入与双源 `is_stale` 过期追踪）、原子受理与源素材忙碌保护、弹窗及节点详情内手动选择/切换/刷新图片模型与跳转 `/settings/ai` 修改模型、跨剧工作流模板（新增第 5 套内置预设「角色定妆与电影布光流」与智能体 `drama_canvas_apply_workflow`）及单书备份 v24 往返；验证边界：自动化回归已通过（后端 `ruff check` 零问题、短剧/图片/备份/智能体 88 文件全量回归与 11 项专业摄影专项测试全绿，含 FakeLLM + 真实 OpenAI/Gemini 适配器合同与 Pillow 零串栏像素测试；前端 `eslint`、`tsc -b && vite build` 懒加载 chunk 隔离与全量 Vitest `329 文件 / 2,448 passed`），真实外部图片模型视觉成图一致性与线上浏览器手工交互走查待配置真实图片 API Key 后现场复核。

验收示例：拖入某角色默认造型图，点击「一键三视图」产出三视图设定表并切分为 3 张独立参考图；在首帧图片节点打开布光控制器设为“左侧冷蓝轮廓光 + 右侧暖橙主光”，生成的重打光版本保持人物身份一致且光影方向准确。

### 38. AI 导演全链路闭环升级（时间线编排、导出成片与资产自动入库）（P1）

当前状态：已完成。已将项目智能体短剧画布白名单工具由 7 个扩展至 10 个，打通读画布、建图/改节点/套模板、拓扑生成、自动编排时间线、本地 FFmpeg 成片导出自动追踪与弹窗播放、以及画布资产批量同步回剧内已有目标的全链路闭环；零数据库表变更与零 Alembic 迁移（保持 schema `0093` 与单书备份 v24）。

- [x] 新增 3 个插件白名单智能体工具（延续全站安全契约：全部 10 个 `drama_canvas_*` 工具强制走提案确认卡且不参与撤销，即使 `auto_execute=True` 也不静默执行，停用 `drama` 插件时彻底隐藏，严格校验 `ctx.project_id` 归属与 Gemini SDK Schema 兼容），同时增强 `drama_canvas_get` 多视图分页（`summary`/`nodes`/`sources`/`timeline`）、`<= 7200` 字符自适应预算、`duration_ms`/`script_shot_count`/`available_sources.shots`/`timeline` 摘要及便签隐私脱敏：
  - `drama_canvas_set_timeline`：按与前端统一的严格全序 `(rank, floor(y/80), x, y, id)` 或指定片段将就绪视频、关联音频与上游台词字幕写入 `canvas.timeline`，支持 `transition_ms=0` 硬切（同步修复 `canvas_export.py` 零转场被覆写为 400ms 的问题），预览展示总时长与各轨道差异。
  - `drama_canvas_export`：提议发起本地 FFmpeg `drama.canvas_export` 成片导出任务（非 AI、不消耗模型额度），确认后沿用 `require_task_admission_open` 受控受理入队、触发队列调度唤醒并返回含 `export_id`/`task_id` 的可追踪回执。
  - `drama_canvas_sync_assets`：将画布中就绪的图片/视频/拆镜节点批量提议存回同剧已有的角色造型、场景、道具、分镜视频或整集分镜表（严禁自动新建目标；采用 `media_service.copy_staged`/`promote_staged`/`discard_staged` 两阶段无锁媒体暂存避免锁内大文件 IO 阻塞跨项目写操作；同步补齐 `canvas_writeback.py` 整集 `replace` 的活跃任务互斥与旧媒体清理；前后端混合轮次撤销双向对齐排除 `drama_canvas_*`）。
- [x] 在系统提示词（`agent.system.system.j2`）与项目智能体画布快捷指令（空状态与对话区「导演快捷指令」下拉，均受 `!historySealed && writable` 权限守卫）中提供「一句话全流程分阶段导演模式」引导：按「① 拆剧本与分镜提案 → ② 资产参考与首帧生图提案 → ③ 首尾帧视频生成提案 → ④ 时间线组装、成片导出与资产入库提案」分步推进，并强制 `set_timeline` 与 `export` 两步顺序确认。
- [x] 前端 `CanvasPage.tsx`、`CanvasTimelineDock.tsx`、`AgentChangeCard.tsx` 与新增无头 `CanvasExportController`（`exportController.ts`）同步适配上述 3 个新工具：确认 `set_timeline` 后经 `refreshFromServerAsync()` 校验成功自动展开并刷新底部时间线面板；确认 `export` 后在页面顶层跨时间线折叠/重开保活追踪进度（挂载自动恢复活跃导出、失序响应防旧覆盖、精确匹配 `canvas_id` + `export_id`/`task_id` 且不回退旧历史），完成后在顶部与底部展示「成片就绪条」并一次性自动弹出 `MediaVideo` 播放与 MP4 下载；确认 `sync_assets` 后自动刷新同剧来源面板。验证边界：自动化回归已通过（后端 `ruff check .` 零问题，新增专项 `test_drama_canvas_ai_director.py` + `test_drama_canvas_m6_agent.py` + `test_plugin_docs_consistency.py` 16/16 全绿，短剧/智能体/媒体/插件文档/备份全量关联回归 1,374 passed、7 xfailed、48 skipped，其中 `test_drama_canvas_ai_director_postgresql.py` 因本机未配置 `AINOVEL_POSTGRES_TEST_URL` 跳过；前端 `eslint`、`tsc -b && vite build`、`@xyflow/react` 懒加载 chunk 隔离及全量 Vitest `334 文件 / 2,475 passed` 全绿），隔离 PostgreSQL 专项复核与真实外部模型驱动的浏览器手工 E2E 走查待对应环境配置后现场验证。

验收示例：用户在空画布中对项目智能体输入“帮我做一段 4 镜雨夜追逐短片并合成成片”，按提案卡片逐阶段确认建图、出图、出视频、排时间线与导出后，直接在画布底部即可播放最终带转场与配音的 MP4 成片。

### 39. 轻量 WebGL 3D 导演台节点（3D-BOX 空间布景与人体骨骼摆姿）（P2）

当前状态：已完成。画布已扩展 `stage3d` 节点与 `rendered` 结果来源（数据库迁移 `0094`，单书备份升级至 v25 / `0094`，`sqlite_restore.py` 补齐去注释命名 CHECK 与 `AUTOINCREMENT` 双向校验），前端引入 Three.js 独立懒加载 3D 空间导演台，支持程序化 16 关节（18 自由度，含 3 轴肩关节）人体素模、9 种 3D-BOX 建筑道具、多机位焦段取景、Clay/Depth 双通道离屏出图与下游结构化空间构图词自动注入。

- [x] 前端引入 `three` 并严格隔离在 `stage3d/{sceneBuilder,offscreenRender,Stage3DViewport,CanvasStage3DModal}` 懒加载分包中（由 `CanvasPage.tsx` 条件 `React.lazy` 挂载，静态传递依赖审计证实 `index-*.js` 与 `CanvasPage-*.js` 零依赖 Three.js 分包；全部颜色托管于 `frontend/src/theme/palette.ts`，通过 `noHardcodedColors.test.ts` 与 `stage3d.test.ts` Three.js 零硬编码色扫描）。
- [x] 扩展画布支持 `stage3d` 节点类型与 `rendered` 结果来源（迁移 `0094` 经 `_sqlite_fk_guard` 与 `sqlite_autoincrement=True` 保留外键与高水位，非空拒绝降级）：前后端严格校验紧凑场景描述 JSON（`canvas_stage3d.py` / `stage3d/schema.ts`），完整兼容 `ops` 批量更新、50 步撤销重做、跨剧工作流模板（自动剥离 `character_id`，新增「3D 空间导演构图流」内置预设）、AI 导演紧凑摘要与预设建图（不破坏 Gemini SDK Schema 与 7200 字符预算）以及单书备份 v25 角色 ID 交叠安全重映射（v24 及旧版夹带拒绝）。
- [x] 实现 3D 空间布景编辑器（`Stage3DViewport.tsx` + `CanvasStage3DModal.tsx`）：零外部 `.glb` 依赖，支持最多 12 名带 8 种语义识别色、0.6–1.4× 身高比例、朝前指示面罩与同剧 `DramaCharacter` 绑定的人体素模，7 种手持道具（长剑/长枪/短刀/手枪/盾牌/折扇/杯盏），以及 9 种底部对齐 `y=0` 的 3D-BOX 场景道具（地面/墙体/柱子/桌子/椅子/门框/窗框/台阶/体块），提供 W/E/R 变换轴（`TransformControls`）、0.25m/15° 网格吸附、射线拾取、React 18 StrictMode 幂等清理与 `webglcontextlost` 恢复。
- [x] 实现人体素模骨骼摆姿控制：内置 8 套影视动作预设（自然站立、迈步行走、疾步奔跑、格斗对峙、挥剑劈砍、举械格挡、坐姿交谈、回眸顾盼）、一键左右镜像（含 3-DOF 肩关节 `pitch/roll/yaw` 与左右手持物同步镜像）及 18 自由度单关节滑杆微调（头部/躯干/左右臂 3 轴肩肘/双腿髋膝）。
- [x] 实现虚拟多机位与两阶段无锁离屏出图（`POST /canvases/{cid}/nodes/{nid}/stage3d-render` + `media_service.store_staged`）：支持最多 12 个命名虚拟机位（7 套机位模板、16–200mm 35mm 等效焦段、16:9 / 9:16 / 1:1 裁切取景框与三分构图线），一键离屏渲染柔和素模（Clay）或线性视图空间深度图（Depth）到当前节点历史或单机位/批量多机位派生为独立图片快照节点；跨语言毫单位规范化指纹实现机位独立 `is_stale` 过期追踪与 409 防错配，并按「派生节点 > 源 3D 节点 > 渲染快照 > 默认开启」优先级向下游 `image`/`video` 自动注入空间构图词；`stage3d` 与派生快照在单跑/整组/批量/过期/智能体运行中受守卫保护。验证边界：自动化回归已通过（后端 `ruff check .` 零问题，`test_drama_canvas_stage3d.py` 4 passed / 1 PG skipped，画布/迁移/备份/智能体/文档一致性关联回归 451 passed / 13 skipped + 版本断言回归 351 passed / 4 skipped，含 `test_drama_canvas_m6_agent.py` + `test_drama_canvas_ai_director.py` 12/12 独立复跑全绿；前端 `eslint .` 零告警、`tsc -b && vite build`、Three.js 懒加载静态传递依赖审计及全量 Vitest `335 文件 / 2,495 passed` 全绿），PostgreSQL 隔离迁移复核（未配置 `AINOVEL_POSTGRES_TEST_URL`）与真实浏览器 GPU WebGL 交互 / 外部生图模型视觉成图一致性待对应环境现场走查。

验收示例：在 3D 导演台中摆放一高一矮两个角色面对面持剑对峙并切换越肩机位与低仰拍机位各渲染 1 张参考图，接入下游生图节点后人物左右站位、前后景深与透视关系与 3D 预览完全一致。

### 40. 独立对口型（Lip-sync）节点与后配音口型同步（P2）

当前状态：已完成。新增独立 `AIConfig.model_type = "lip_sync"` 模型类型与画布顶部第 5 槽位，支持对已有无声视频或下游 DAG 视频节点执行异步后配音口型同步、历史版本回退与上游台词重配音过期追踪。

- [x] 在后端抽象 `LipSyncProvider` 与 `LipSyncOptions` 驱动层（`backend/app/ai/providers/lip_sync/`），支持可灵对口型（`kling`）、Sync Labs（`sync`）、OpenAI 兼容网关（`openai_compat`）及自托管 MuseTalk / LatentSync HTTP 服务（`self_hosted_lipsync`，支持受控暂存目录流式 multipart 直传与 `media_cleanup.sweep` 自动回收），复用现有 `AiExternalJob` 外部异步任务台账、中断续等、显式能力拒收（零静默丢参）、预算预检、按秒计费与协作计费围栏，并新增 Alembic 迁移 `0095`、10 表有损降级保护与 `sqlite_restore` 约束校验。
- [x] 在画布中复用 `video` 节点提供「原地对口型（生成 `source="edited"` 新版本并冻结原始无声视频防链式劣化，保留原视频随时回退）」与「下游 DAG 对口型（允许普通 `video -> video (default)` 源视频连线与 `video_mode="lip_sync"`）」双模式入口，并支持单人脸归一化框选（`face_box`）、时间起止区间（`start_ms`/`end_ms`）、音视频时长对齐策略（`cut_off`/`loop`/`bounce`/`silence`）、运行中远端取消（`abort_status_aware=True`）、时间线终端节点自动去重与单书备份 v26 无损往返。
- [x] 将上游 `audio` 与源视频结果摘要及对口型参数纳入 `canvas_fingerprint.py` 专属输入指纹：修改台词重配音或调整对口型参数后自动标记 `is_stale` 并支持一键重跑，原地回切原无声版本不误报过期。验证边界：自动化回归已通过（后端 `ruff check .` 零问题，对口型契约/端到端/画布/AI 配置/用量/迁移/备份/文档一致性及媒体清理关联回归全绿；前端 `eslint .` 零告警、`tsc -b && vite build`、`CanvasVideoLipSyncModal` 独立 15KB 懒加载分包与 `@xyflow/react` 隔离、`noHardcodedColors` 零豁免及全量 Vitest `336 文件 / 2,520 passed` 全绿），PostgreSQL 隔离迁移复核（未配置 `AINOVEL_POSTGRES_TEST_URL`）与真实云端对口型厂商账号视觉口型对齐效果待对应环境现场走查。

验收示例：将一段已生成的角色正面特写视频与新合成的中文台词音频节点连入对口型任务，异步完成后新版本视频口型与台词节奏对齐，原无声版本仍保留在历史记录中可随时回切。

### 41. AI 音乐与环境音效生成（Text-to-Music / Text-to-SFX）与音频计价（P2）

当前状态：已完成（单书备份 v27 / 数据库迁移 `0096`）。已支持单一 `AIConfig.model_type = "audio"` 下的 TTS / BGM / SFX 三模式音频生成、ElevenLabs / MiniMax Music / OpenAI 兼容网关三类适配器、三单位互斥音频计价与毫秒精度预算结算，以及画布音频模式切换、模型细分槽位与一键入轨时间线。

- [x] 扩展 `audio` 节点支持三种模式：`tts`（台词配音）、`bgm`（背景配乐生成，3–300s / `instrumental` / `style_tags`）、`sfx`（环境/动作音效生成，0.5–30s / `prompt_influence` / `loop` / `style_tags`），严格校验数值类型（拒收布尔/字符串/NaN/Inf）、隔离视频与音频时长约束，并在生成与本地上传结果中冻结 `params["audio_mode"]`（及 SFX `loop`），实现字幕提取与对口型严格按冻结模式隔离，同时完成单书备份 v27（拒绝 v1–v26 夹带新音频字段）与 `AgentNodeSettings` Gemini Schema 扩展。
- [x] 拆分为 `backend/app/ai/providers/audio/` 包（保留 `audio_tts.py` 重导出兼容），实现 MiniMax（T2A v2 + Music Generation）、ElevenLabs（TTS / Music / Sound Effects / Models，含 `pcm_44100` → WAV 封装与 HTML/JSON 拒收）与 OpenAI 兼容网关（`/audio/speech`、`/audio/music`、`/audio/sound-effects` 二进制与 JSON hex/base64）三套适配器；统一流式限额防 OOM、SSRF 重定向拦截、零高成本 `test_config` 策略，并双处注册 `elevenlabs` 受信白名单接入 `ai_dispatch`、`ai_usage_recording` 与协作者授权撤销链路。
- [x] 完成数据库迁移 `0096`（含 8 表降级守卫、JSON `null` 键剥离与 `sqlite_restore.py` 双向校验），在 `AIConfigPage`、`UsagePriceModal` 与 `UsageLedgerViews` 落地音频三单位互斥单价（`per_1k_chars` / `per_audio_second` / `per_audio_call`，分时定价高峰与空闲须同单位）、毫秒精度结算、`AudioCallContext` 统一计量、`check_audio_budget` 发起前预算预检、`record_operation` fail-closed 检查与隐私安全的 `unknown_usage_calls` 聚合。
- [x] 在 `CanvasAudioNode.tsx`、`NodeDetails.tsx`、`CanvasModelBar.tsx`（保持 5 主槽位并在音频槽位旁提供「配乐/音效」细分模型 Popover）、`CanvasTimelineDock.tsx`、`CanvasVideoLipSyncModal.tsx` 与 `model.ts` 中落地三模式切换、冻结模式提示、32 柱波形试听、一键入轨时间线（同节点同类型去重高亮 + 50 音轨上限）及 `set_timeline` 409 并发重放保护（纯音频追加自动合并，并发改轨报冲突不静默覆盖）。验证边界：前端 `npm run lint`（0 warning）、`npm run build`（`@xyflow/react` 保持懒加载隔离）、`noHardcodedColors` 零豁免与全量 Vitest（336 文件 / 2,525 passed）全绿；后端 `ruff check .` 全绿，新增 3 套音频/计价/画布/迁移测试 32/32 全绿，全量 SQLite Pytest 回归 `8,697 passed, 175 skipped (PG-only), 19 xfailed`（仅 1 例既有历史失败 `tests/test_drama_plugin_settings_canvas.py::test_agent_build_preview_checks_dynamic_node_group_and_duration_limits`，系早期提交 `d296138` 重命名 `_build_graph_ops` 遗留，与本次改动无关）；PostgreSQL 隔离迁移复核（未配置 `AINOVEL_POSTGRES_TEST_URL`）及真实 ElevenLabs / MiniMax Music 云端账号试听效果待对应环境现场走查。

验收示例：新建音频节点切至「背景配乐」模式，输入“古风悬疑弦乐，纯音乐，15 秒”，生成后可在节点内拖动 32 柱波形试听并一键入轨至时间线 BGM 轨参与混音导出。

### 42. 图像工坊专业模型升级（专有分割抠图、AI 细节超分与分屏对比）（P2）

当前状态：已实现，待提交（数据库迁移 `0097`；单书备份格式保持 v27，`APP_SCHEMA` 升至 `0097`）。新增独立 `AIConfig.model_type = "image_tool"`（图像后处理）及 OpenAI 兼容网关、自托管图像后处理服务、Stability AI 三类接入。图像工坊的「透明抠图」「AI 超分」可切换专有引擎，超分支持 2x / 4x 与保真度并按次计价；局部重绘支持蒙版羽化；提交后在弹窗内等待，完成即进入处理前后分屏对比。原计划中的「点击/框选智能选区」拆为第 45 项，本期不做。

- [x] 可插拔引擎：精修请求新增 `engine`（默认 `model`，即原图片生成模型重绘加零依赖后处理，行为不变；`tool` 为专有引擎，仅 `upscale` / `remove_bg` 可用）。专有引擎调用 `LLMProvider.remove_background` / `upscale_image`，经协作者授权绑定、调度守卫、计量三层包装。通用图像后处理协议 v1（`/v1/images/remove-background`、`/v1/images/upscale`，可选异步任务与 `/v1/images/capabilities` 零成本能力声明，预留 `/v1/images/segment`）由 `openai_compat` 与 `self_hosted_image` 共用，本地 rembg / BiRefNet / Real-ESRGAN 等服务可经薄代理接入；Stability AI 对应 remove-background 与 `fast` / `conservative` / `creative` 超分。专有引擎不读写图片节点绑定的模型；结果缺透明通道、尺寸不符或超限即任务失败，不回退泛洪抠图或插值。画布顶栏图片槽位旁新增「抠图 / 超分」细分模型偏好（偏好表新增两列），留空时使用账号默认的图像后处理模型，不借用图片主模型。全程不跟随重定向，结果地址经私网校验，响应流式限额，错误文案不含密钥与签名地址。
- [x] 超分选项与计量：`2x` / `4x` 倍率与 0–1 保真度（越高越忠实原图）；目标长边上限 4096 像素，超出时收敛并记录实际倍率；结果 PNG 超过 10MB 时改存 WebP。描述词不静默丢弃：专有抠图和不接收描述词的超分模型（如 Stability `fast`）前端禁用输入、后端拒收。`image_tool` 复用 `per_image` 单价按「每次处理」计费，2x 与 4x 同价；发起前做图片预算预检；服务明确拒绝计 0 次，已取得结果计 1 次（之后校验失败也计）；用量汇总新增 `image_tool_count`，与生图张数分开。迁移 `0097` 扩展单价形状约束（`OR` 写法）与用量类型约束，降级前加锁并扫描配置、单价、用量、偏好与进行中的专有引擎任务，`sqlite_restore` 双向校验。
- [x] 升级 `CanvasImageStudioModal.tsx`：编辑 / 等待 / 对比 / 失败状态机，支持「后台运行并关闭」与「调整参数再来一次」；新增 `ImageCompareSlider` 分屏对比（拖动或方向键调节分割线，适应 / 100% / 200% 缩放与同步平移，透明结果以 palette 棋盘格显示）；局部重绘增加 0–64 像素边缘羽化与实时预览（模型仍收到硬边蒙版，服务端只在涂抹区内侧过渡，涂抹区外逐像素不变；宽高比偏差超过 4% 时跳过合成并标注「未羽化」）。节点详情历史为精修版本标注模式、倍率与「专有引擎」，并提供「对比源图」，查看者同样可用。验证边界：自动化覆盖后端新增 `test_image_tool_providers.py`（`httpx.MockTransport` 模拟通用协议与 Stability）、`test_image_tool_config_and_pricing.py`、`test_image_tool_migration.py`、`test_drama_canvas_image_tool.py`，并更新约 25 个测试文件中的 `APP_SCHEMA` 断言；前端新增 `imageStudio.test.ts`，更新 `kb.test.ts`、`aiConfigs.test.ts`、`canvasModels.test.ts`、`CanvasModelBar.test.ts`、`UsageLedgerViews.test.ts`。收口全量门禁（2026-12-05）：后端 `ruff check .` 通过，全量 Pytest 8796 通过、178 跳过（含全部 PostgreSQL 用例）、19 预期失败、1 失败——失败用例 `test_drama_plugin_settings_canvas.py::test_agent_build_preview_checks_dynamic_node_group_and_duration_limits` 为既有问题（`4a83ee8` 将 `agent_tools._build_graph_ops` 改名为 `_build_graph_ops_from_resolved`，测试仍调用旧名），与本项无关；前端 lint、build 通过（工坊与对比组件只在画布懒加载分包），Vitest 338 文件／2562 用例通过。以下均未验证：真实 Stability AI 与自托管服务的视觉效果（发丝与半透明边缘、超分纹理）；Stability `fast` / `creative` 的实际输出尺寸（`creative` 按约 4MP 估算）；隔离 PostgreSQL 迁移复核（未配置 `AINOVEL_POSTGRES_TEST_URL`，PG 专属分支跳过）；真实浏览器手工走查。

验收示例：对复杂森林背景的人物图执行去背，发丝与半透明衣摆边缘清晰无杂边；对 720p 首帧图执行 2x AI 超分并在弹窗内拖动分屏滑杆直观对比清晰度提升。

### 43. 视频到视频（V2V）动作迁移、运镜笔刷与可灵原生接入（P3）

当前状态：已完成（数据库迁移 `0098`、`0099`；单书备份格式升级至 v28，`APP_SCHEMA` 升至 `0099`）。分三阶段完整交付可灵（Kling）原生视频驱动与 V2V 动作迁移/重绘连线、首帧画面运动轨迹笔刷弹窗，以及独立 `AIConfig.model_type = "video_tool"` 视频后处理底座与画布视频 AI 超分（1080p/4K）/ 60fps 插帧（本地 FFmpeg `minterpolate` 免费引擎 + 云端双引擎）。

- [x] 扩展画布连线规则与前后端共享契约 `connectionCases.json`（迁移 `0098_drama_canvas_v2v_roles.py` + `sqlite_restore` 双向校验 + 单书备份 v28 与 `_migrate_v27_to_v28` 夹带拒收），允许已有 `video` 节点连入下游 `video` 节点并指定 `motion_ref`（动作迁移参考）或 `style_ref`（视频重绘源）角色，强制单目标至多 1 条 `motion_ref` 与 1 条 `style_ref` 且与 `lip_sync` 互斥。
- [x] 在 `backend/app/ai/providers/video/kling.py` 新增 **可灵（Kling）** 原生视频适配器（复用 `kling_auth.py` AK/SK HS256 JWT，自动路由 `text2video` / `image2video` / `motion-control` / `omni-video` 四路接口）并纳入 `AIConfig` 视频供应商列表；落地统一 `VideoCapabilities` 动态能力矩阵与 `GET /canvases/{cid}/nodes/{nid}/video-capabilities` 接口，前后端按能力表动态开放原生参数（运镜预设与 6 轴分量、运动强度、主体一致性绑定），严格 fail-closed 禁止静默丢弃不支持参数。
- [x] 为支持运动笔刷的视频模型实现独立懒加载弹窗 `CanvasMotionBrushModal`（`15.2 KB` 独立按需 chunk，不进主包与画布静态导入，双层屏蔽画布快捷键），支持静态锁定区域与最多 6 条主体多边形选区 + 三阶贝塞尔运动轨迹路径；双端共享等弧长重采样算法并由直线与 9 点 S 形曲线黄金向量单测锁死逐像素一致，后端经 Pillow `L` 模式光栅化二值掩膜并映射至可灵 `dynamic_masks` / `static_mask`（含与 `camera_control` / `last_frame` / V2V 互斥校验）。
- [x] 新增 `AIConfig.model_type = "video_tool"`（`openai_compat` 通用视频后处理协议 v1 + `self_hosted_video` 免 Key/直传服务）、迁移 `0099_ai_config_video_tool.py`（扩展 `ai_external_jobs.kind`、`ai_model_prices.rate_shape` 保留 `0097` OR 写法、`ai_usage_calls` 与 `drama_canvas_model_preferences` 的 `video_upscale_config_id`/`video_interpolate_config_id` 两列及全表加锁降级守卫）、按秒计价与独立 `video_tool_seconds` 汇总、`media/cleanup.py` 孤儿暂存清理；画布新增 `drama.canvas_video_enhance` 任务与独立懒加载弹窗 `CanvasVideoEnhanceModal`（`9.0 KB` 独立 chunk），实现 AI 超分（1080p/4K，422 硬拒 `local_ffmpeg` 杜绝伪超分）与 60fps 插帧（本地 FFmpeg `minterpolate` 免费兜底 ≤60s / <58fps + 云端 `video_tool`）、FFprobe 真实分辨率与帧率验收、409 忙碌保护、`on_abort` 远端取消与历史版本金色规格标签回切。验证边界：后端 `uv run ruff check .` 零告警；免代理环境下新增 6 套测试（`test_kling_video_adapter_contract.py`、`test_drama_canvas_v2v_kling.py`、`test_video_motion_brush.py`、`test_video_tool_providers.py`、`test_video_tool_migration.py`、`test_drama_canvas_video_enhance.py`）与 43 套受影响关联回归测试共 49 套 **611 passed / 10 PG-only skipped / 0 failed**，另加 `test_ai_config*`、`test_ai_external_jobs_migration`、`test_ai_usage_*`、`test_ai_video_probe`、`test_agent_e2e_e4ig`、`test_agent_effects` 共 **158 passed / 2 skipped / 0 failed**（注：未清理代理变量 `http_proxy` 时本地 `127.0.0.1` 回环 stub 测试会受代理拦截返回 400；本机 macOS FFmpeg 未编译 `libass` 导致既有的 `test_drama_canvas_subtitles_and_erase.py` 3 例字幕烧录测试缺 `subtitles` filter，与本次改动无关）；前端 `npm run lint`（0 warning）、`npm run build`（双弹窗均为独立懒加载 chunk，`index` 主包零引入两弹窗与 `@xyflow/react`）与全量 Vitest **341 文件 / 2,587 passed**（含 `noHardcodedColors` 零豁免）。以下均未验证：真实可灵商业账号实测调用与运动笔刷视觉效果、真实外部 `video_tool`（Real-ESRGAN / RIFE / Topaz 等）服务在线超分插帧画质、隔离 PostgreSQL 迁移与锁表复核（未配置 `AINOVEL_POSTGRES_TEST_URL`），以及真实浏览器手工交互走查。

验收示例：拖入一段真实人物挥手参考视频连入目标角色首帧图下游视频节点（角色 `motion_ref`），生成的角色视频准确复刻参考视频的动作节奏与手势轨迹。

### 44. 画布多人实时协同编辑（WebSocket 增量同步与在线光标）（P3）

当前状态：已完成（零数据库迁移，保持 Alembic `0099` 与单书备份 `v28`）。

- [x] 建立画布房间级实时协同通道（`WS /api/v1/plugins/drama/canvases/{cid}/ws?client_id=...`）：采用双层同步模型（瞬态光标 / 拖拽预览 / 节点提示性软锁走 50ms 节流不写库、不推进 `revision`；持久层继续以服务端 `DramaCanvas.revision` + `POST /ops` 为权威，通过 SQLAlchemy `after_commit` / `after_rollback` 发件箱在真实提交后广播 `ops_committed`（含 `exclude_unset` 局部补丁与 `stale_map`）与 `canvas_changed`（改名、删除、审片批注、媒体上传、分镜宫格、5 类后台任务入队与终态）），事务回滚零广播；`CanvasSyncController.applyRemoteOps` 自动忽略自回声、过期版本与远端 `set_viewport`，缓冲在途 `inFlightOps` 期间到达的远端提交，无感前推并自动重放互不冲突的本地改动，同节点同字段冲突仍无缝回退三方合并面板，版本缺口触发快照追赶。
- [x] 复用第 22 项协作者实时订阅安全契约：握手与运行期复验均使用独立短生命周期只读会话，Cookie 鉴权在 `accept()` 前校验 `Origin`（防 CSWSH，`1008` 拒连），仅放行作品 `owner` 与已接受邀请的协作者（`editor`/`viewer`，非成员系统管理员返回 `4404` 拒连且不展示头像）；查看者出现在线头像并显式带「只读」标识，正常接收下行更新，服务端拒绝除 `ping` 外一切上行帧（`project_readonly` 且零广播）；结合 `task_engine.peer_wakes.watch_member`、`canvas_collab.watch_member`（跨实例 `ainovel:drama:collab_control` 频道）、2.0s 周期复验与内容帧下发前强制核验，实现 `editor -> viewer` 降级毫秒级清除软锁并发 `permission_changed` + `4403`，以及撤权 / 停用 / `token_version` 递增 / 插件停用毫秒级 `4404`/`4401`/`4403` 断开且零泄露后续帧（画布删除对有效成员投递 `deleted` 通知后关闭）。
- [x] 前端画布顶栏新增 `CanvasCollabBar` 展示在线成员头像组（`palette.canvasCollab` 明暗双主题 8 席位色、只读角标、连接态指示、超 5 人 `+N` 折叠与点击定位），`<ReactFlow>` 内新增基于 `<ViewportPortal>` 且仅订阅 `zoom` 的 `CanvasCollabCursors` 平滑渲染远端光标与「某某正在编辑」提示性软锁胶囊（节点边框高亮 + `NodeDetails` 非阻断提示，零禁用控件），多人在线或协作者会话解耦 `onMoveEnd` `set_viewport` 提交、拖动/连线即时冲刷，断线指数退避重连后凭 `welcome.revision` 幂等追赶。
- [x] 兼容第 25 项多进程 / 多实例部署模型：新增可选 `REDIS_URL`（`Settings.redis_url`，`repr=False` 密码脱敏，仅允许 `redis://`/`rediss://`/`unix://`），默认留空使用零依赖 `InMemoryCanvasRoomBus`，配置后自动启用基于 `redis.asyncio` 的 `RedisCanvasRoomBus`（动态房间频道 + 控制唤醒频道 + 30s 僵尸过滤 Presence Hash 与断线自愈），并同步 `.env.example`、`backend/.env.example` 与 `docker-compose.multi.yml`。验证边界：后端 WSL（Ubuntu 20.04 / Python 3.12）`ruff check .` 零告警，`tests/test_drama_canvas_realtime_collab.py` **8 passed**，44 套关联回归（`test_drama_canvas_*.py`、`test_feature_plugin*.py`、`test_plugin*.py`、`test_config_security.py`、`test_open_api.py`、`test_stream_route_lifecycle.py`、`test_collaboration_{invites,access_version,task_revocation_e4,stream_running_e5c1}.py`、`test_migrations.py`）**509 passed / 58 skipped**（仅既有 `test_drama_canvas_video_enhance.py` 3 例因 WSL 环境未安装 `ffmpeg` 报缺二进制，与本次改动无关）；前端 `npm run lint`（0 warning）、`npm run build`（`react-flow__` 零进入 `index` 与 `vendor` 主包）与全量 Vitest **342 文件 / 2,595 passed**（含 `collab.test.ts`、`controller.test.ts` 与 `noHardcodedColors.test.ts` 零豁免）。未验证边界：真实外部 Redis 集群网络分区演练（自动化测试使用内存 Redis 协议替身驱动双实例管理器）、隔离 PostgreSQL 测试库、无关模块全量回归及真实多浏览器手工视觉走查。

验收示例：两名编辑者同时打开同一张短剧画布，A 拖动分组框与新建连线时 B 在 300ms 内实时看到光标与画面同步；作者在另一窗口撤销 B 的编辑权限后，B 的实时通道立即断开并切为只读模式。

### 45. 画布图像工坊 SAM 智能选区（点击/框选）（P3）

当前状态：已完成（零数据库迁移，保持 Alembic `0099` 与单书备份 `v28`）。

- [x] 在通用协议 v1 中落地 `POST {base}/v1/images/segment` 端点（`GenericImageToolClient.segment_image`，供 `openai_compat` 与 `self_hosted_image` 共用）：请求携带源图、1–32 条归一化 `[0, 1]` 提示（正 / 负点击点 `point`、框选矩形 `box`）与固定 `output=mask`，支持同步二进制 / JSON Base64 / JSON URL / `202` 异步轮询与 `/content` 及既有 SSRF / 禁重定向 / 流式限额 / 错误脱敏规则；经 `finalize_segment_mask` / `verify_segment_mask_output` 校验并规整为与源图精确同尺寸、非空、硬边 8 位单通道 `L` PNG（拒收彩色非灰度图、尺寸不符与全黑空选区，`input_downscaled` 时以最近邻还原保持硬边）。在 `LLMProvider` 新增默认不支持的 `segment_image`（`StabilityImageToolProvider` 静态与运行时双拒收），并在 `_BoundModelProvider`、`_GuardedProvider`、`_MeteredProvider` 三层包装完整穿透；`/v1/images/capabilities` 经 `parse_segment_capability` 严格按显式声明解析 `segment`（同步展示于模型连通测试摘要），未声明、404/405/501、超时、仅 Stability 或查看者时界面完全隐藏智能选区入口。
- [x] 计价与计量沿用 `image_tool` 的「每次处理（`per_image`）」口径与发送前图片预算预检（超限零出站，404/422 记 0 次，返回结果后校验失败仍如实记 1 次）；画布同步分割接口（`POST /canvases/{cid}/nodes/{nid}/segment-image`，外呼前 `db.rollback()` 释放锁，返回前复验权限/模型绑定/可见性戳防中途撤权泄露）写入独立 `AiUsageCall.kind = "drama.canvas_segment"`（前端 `USAGE_KIND_LABELS` 展示「画布智能选区分割」），在账本中与后台抠图/超分（`drama.canvas`）区分并共同汇总至 `UsageSummary.image_tool_count`。采用零迁移自动匹配方案，不给 `drama_canvas_model_preferences` 加列：通过 `GET /canvases/{cid}/image-segment/capabilities`（`Cache-Control: private, no-store`）按「画布抠图子槽位 > 本人默认 `image_tool` > 其余支持配置」自动预选并在多配置时于工坊内提供紧凑下拉切换，无本人配置且作品授权回退时探测作者默认 `image_tool` 并严格脱敏返回（零泄露作者配置名/模型/地址/ID，费用归作者）。
- [x] 在 `CanvasImageStudioModal.tsx` 局部重绘页落地「点击选区（正向点 / 排除点，支持右键与 Alt+左键快捷打排除点）」与「框选选区」工具：支持组合标记多点与选框后点击「识别选区」（或按回车）合并发出 1 次请求、仅计 1 次费，返回的单通道硬边蒙版直接作为可撤销一步叠加到有序 `MaskAction[]` 动作栈中；画布蒙版管线升级为离屏二值覆盖画布两阶段合成，消除重叠半透明深浅块并确保 `exportMaskDataUrl()` 始终导出 100% 硬边（选中 `alpha=0`、保留 `alpha=255`）PNG，支持纯智能选区直接提交、画笔/橡皮混编修补、撤销/反选/清空及无缝衔接既有 0–64px 向内羽化合成；所有标注配色托管于 `frontend/src/theme/palette.ts`（`canvasSegment` 明暗双主题，零硬编码色值）；分割失败或服务未实现时提示错误并完整保留手工蒙版与已标提示，不静默降级。验证边界：后端 `uv run --directory backend ruff check .` 零告警；WSL（Ubuntu / Python 3.12）免代理运行定向 7 套测试（`test_image_tool_providers.py`、`test_image_tool_config_and_pricing.py`、`test_drama_canvas_image_segment.py`、`test_drama_canvas_image_tool.py`、`test_drama_canvas_m3.py`、`test_drama_canvas_models.py`、`test_ai_usage_api.py`）**138 passed / 3 PG-only skipped / 0 failed**，关联大回归（`test_drama_canvas_*.py`、`test_image_tool_*.py`、`test_ai_config*.py`、`test_ai_usage_*.py`）**506 passed / 60 skipped**（仅既有 `test_drama_canvas_video_enhance.py` 3 例因 WSL 未安装 `ffmpeg` 报缺二进制，与本次改动无关）；前端 `npm run lint`（0 warning）、`npm run build`（主包 `dist/assets/index-*.js` 零引入 `@xyflow/react` 与工坊分割代码）与全量 Vitest **343 文件 / 2,601 passed**（含新增 `imageSegment.test.ts`、更新 `usagePresentation.test.ts` 与 `noHardcodedColors.test.ts` 零豁免）。未验证边界：真实自托管 SAM / SAM2 服务轮廓贴合度、隔离 PostgreSQL 测试库（未配置 `AINOVEL_POSTGRES_TEST_URL`）及真实浏览器手工视觉交互走查。

验收示例：对一张人物站在树林中的图，在人物身上点两下、在背景点一下作为负样本，几秒内得到贴合人物轮廓的蒙版，用画笔补上被漏掉的佩剑后，设置 8 像素羽化提交局部重绘，涂抹区外的像素与原图一致。

## 已有能力，不重复列入待办

AI 生成与续写、选区重写／扩写／缩写／去 AI 味、正文版本恢复、人物关系图、提示词预览与分享、自定义写作风格、本地模型接入均已有实现。
