# UI / 交互设计规范：创作工坊扩容（F-04）

> 阶段：Phase 1 视觉与交互设计规范（**不修改任何 `frontend/` 或 `backend/` 业务源码**）
> 关联契约：[prd.md](../prd.md) · [design.md](../design.md) · [implement.md](../implement.md)
> 适用范围：创作工坊主页面（`/workshop`）、详情与审核抽屉、分享脱敏弹窗、导入重名冲突弹窗，以及四处个人资产库的「分享到工坊」入口。

---

## 0. 产品定位与设计立意

升级后的**「创作工坊」**不再只是「提示词与风格清单」，而是「知页」实例内创作者交换**可复用创作手稿与蓝图**的陈列架。六类资产——写作风格、提示词模板、写作技能（`skill`）、提示词组件（`prompt_component`）、小说模板与设定卡（`novel_template`）、画布工作流（`drama_workflow`）——共用同一套「知页」温润纸面与黛青墨色语言，同时在卡片与详情中保留各自最具辨识度的**档案样本特征（Specimen）**。

**唯一视觉焦点**：把全部视觉表现力集中在**「顶部 6 类横向分类轨 + 卡片内的类型专属微样本带（Specimen Strip）」**上；页头、按钮、阴影、徽标与审核表单全部保持克制安静，避免装饰喧宾夺主。

---

## 1. 设计令牌系统（第一轮规划 & 第二轮去模板化审视）

### 1.1 色彩令牌（100% 复用 `theme/palette.ts`，零硬编码豁免）

所有业务源码与 CSS **严禁出现 `#hex` / `rgb()` / `rgba()` / `hsl()` / `hsla()`**，完全通过 `var(--color-*)`（由 `ThemeSync.tsx` 注入）与 Ant Design `theme.useToken()` 读取，保证 `src/theme/noHardcodedColors.test.ts` **零豁免**通过。

| 语义角色 | 唯一令牌来源 | 浅色基准值（供审校参考） | 暗色基准值（供审校参考） | 工坊用途 |
| --- | --- | --- | --- | --- |
| **黛青主墨** | `var(--color-primary)` / `token.colorPrimary` | `#285548` | `#a9c6af` | 选中态分类轨下划线、主导入按钮、卡片左侧语义条（文风与指令族）、键盘焦点环 |
| **宣纸底面** | `var(--color-surface)` | `#f7f6f0` | `#202823` | 工坊页面底层画布 |
| **浮纸卡面** | `var(--color-surface-raised)` | `#fffefb` | `#29322c` | 工坊资产卡片、详情分区纸面、预览表格底色 |
| **微样本底带** | `var(--color-panel)` | `#eeeee5` | `#303b33` | 卡片内类型专属 Specimen 条、引用写法条（`{{> slug }}`）、脱敏核对摘要底框 |
| **温润纸边** | `var(--color-border)` | `#d9ddd3` | `#475346` | 卡片 `1px` 边框、列表分隔线、表格边框（替代重阴影） |
| **墨青正文 / 次要墨灰** | `var(--color-surface-foreground)` / `var(--color-muted)` | `#283b33` / `#647067` | `#e5eadf` / `#b2bdb0` | 标题/正文与辅助元信息（WCAG AA 对比度 ≥ 4.5:1） |
| **语义警示色** | `var(--color-success)` / `var(--color-warning)` / `var(--color-danger)` | `#346653` / `#90642b` / `#ac493e` | `#b5d1b7` / `#dbbd88` / `#edb3a5` | 已导入/已通过、插件停用/管理员下架/脱敏提示、驳回/删除/配额错误 |

> **6 类资产的克制色带编码（三大工艺族群，禁用 6 色彩虹 Tag）**：
> - **文风与指令族**（`style` 写作风格、`prompt` 提示词模板）：左侧 `3px` 竖线 `var(--color-primary)`，文字标签用中性底 `var(--color-panel)` + `var(--color-surface-foreground)`。
> - **可复用构件族**（`skill` 写作技能、`prompt_component` 提示词组件）：左侧 `3px` 竖线 `color-mix(in srgb, var(--color-success) 75%, var(--color-primary))`（偏苔绿），配合对应线性图标区分。
> - **结构蓝图族**（`novel_template` 小说模板与设定卡、`drama_workflow` 画布工作流）：`novel_template` 用 `var(--color-warning)`（沙赭书脊感），`drama_workflow` 用 `var(--color-muted)`（冷墨石青）。
> - **选中与悬停态**：统一由 `color-mix(in srgb, var(--color-primary) 10%, var(--color-surface-raised))` 与边框色 `color-mix(in srgb, var(--color-primary) 48%, var(--color-border))` 生成，明暗主题自动协调。

### 1.2 字体与排版标尺

沿用 `index.css` 既有字体栈，不引入任何新字体包：
- **展示衬线（`--font-display`）**：`'Fraunces Variable', 'Songti SC', 'SimSun', serif` — 仅用于页面主标题「创作工坊」（`30px / 500`，移动端 `27px`，沿用 `.studio-page-heading h1`）。
- **界面无衬线（`--font-sans`）**：`'Geist Variable', 'PingFang SC', 'Microsoft YaHei', sans-serif` — 用于筛选轨、卡片、表单、结构化清单与预览表格（正文行长控制 `≤ 72ch`，行高 `1.65`）。
- **等宽片段（仅用于真正的代码/语法占位）**：`ui-monospace, SFMono-Regular, Menlo, monospace` — **严格限定于** `prompt_key`（如 `chapter.generate`）、组件引用语法（`{{> slug }}`）、Skill 输入项占位（`{{ name }}`）与提示词/模板正文；**禁止**用等宽字体渲染时间、点赞数、下载数等普通数据标签。

| 层级 | 字号 / 字重 / 行高 | 对齐 | 用途 |
| --- | --- | --- | --- |
| 页面标题 | `30px` / `500` / `1.35`（窄屏 `27px`） | 左对齐 | `创作工坊`（`StudioPage` 标题） |
| 抽屉 / 分区标题 | `18px` / `600` / `1.4` | 左对齐 | 条目名称、`我的分享` 二级标题 |
| 卡片标题 | `15px` / `600` / `1.45` | 左对齐 | 工坊条目名称（单行省略 + `title`） |
| 正文 / 摘要 | `14px` / `400` / `1.65` | 左对齐 | 条目说明、预览正文、审核意见 |
| 辅助信息 / 样本指标 | `12px` / `400` / `1.5` | 左对齐 | 作者署名、更新日期、五维账本标签 |

### 1.3 第二轮审视与去模板化修订记录（Pass 1 → Pass 2）

| 初稿容易滑向的模板套路（已剔除） | 本规范修订后的具体设计 | 修订原因 |
| --- | --- | --- |
| 顶部放置「总收录 / 6 类 / 总下载」大数字统计栏 | 直接沿用「知页」`StudioPage` 编辑部页眉，下方紧接 6 类切换轨与搜索条 | 创作者打开工坊是为了找可复用资产，不是看运营报表 |
| 6 类资产配 6 种鲜艳 Ant Tag 彩虹色 + 顶栏 6 个独立发布按钮 | 收敛为 3 大工艺族群 `3px` 左侧微色带 + 线性图标；6 类官方发布收束进单个「发布官方内容 ▾」下拉菜单 | 避免调色盘喧宾夺主，防止桌面与移动端顶栏爆行 |
| 卡片顶部放置跟踪全大写英文眉标（`SKILL` / `WORKFLOW` / `TEMPLATE`） | 一律使用中文自然大小写类型短名（如「写作技能」「小说模板与设定卡」） | 中文编辑部气质拒绝无意义的英文全大写装饰眉标 |
| 用中点 `·` 拼成一长串元信息（`作者 · 时间 · 3 节点 · 2 连线`） | 类型专属数据沉入独立的 `var(--color-panel)` **微样本带（Specimen Strip）**，作者/互动数各居清晰列位 | 扫视效率更高，避免「A · B · C」机器拼接感 |
| 在按钮文案末尾加 `→` 箭头（如 `去查看 →`）或给非序列列表加 `01/02/03` 编号 | 按钮使用纯净动宾中文（「打开写作技能库」「另存导入」）；仅在真实有向连线拓扑中使用 `源 → 目标` | 结构符号只编码真实语义，不做装饰 |
| 进场每张卡片 fade-and-slide-up 与重阴影 hover 浮起 | 无自动入场动画；静止仅 `1px var(--color-border)` 纸边；仅响应 hover/focus 的边框变色（遵守 `prefers-reduced-motion`） | 保持纸面陈列架的安静稳重 |

---

## 2. 「创作工坊」主页面版式与 6 类筛选（`WorkshopPage.tsx`）

### 2.1 全站命名升级清单（注意漏项）

原名称「提示词工坊」须同步升级为 **「创作工坊」**（路由保持 `/workshop` 不变）：
1. `frontend/src/components/StudioNavigation.tsx:29` — 侧栏「创作资源」菜单项
2. `frontend/src/components/AppLayout.tsx:90` — 右上角账号下拉菜单项（**易漏，实施必改**）
3. `frontend/src/pages/WorkshopPage.tsx:49` — 页面主标题与副标题（改为：「浏览与分享写作风格、提示词模板、写作技能、提示词组件、小说模板与画布工作流。」）

### 2.2 桌面端布局线框（≥ 1024px，全左对齐内容流）

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ 创作工坊                                       [ 刷新 ] [ 发布官方内容 ▾ ]    │  ← StudioPage 页眉
│ 浏览与分享写作风格、提示词模板、写作技能、提示词组件、小说模板与画布工作流。      │    (publish 权限可见下拉)
├──────────────────────────────────────────────────────────────────────────────┤
│  浏览    我的分享    审核 [3]                                                 │  ← Ant Tabs
├──────────────────────────────────────────────────────────────────────────────┤
│  全部   写作风格   提示词模板   写作技能   提示词组件   小说模板与设定卡   画布工作流 │  ← 6 类横向分类轨
│ ──────                                                                       │    (选中项黛青底线，无多余框)
├──────────────────────────────────────────────────────────────────────────────┤
│ [🔍 搜索名称或说明            ] [全部分类 ▾] [按完整标签筛选   ] [最新分享 ▾] │  ← 第二行精简过滤
│   （仅在 kind === 'prompt' 或 '全部' 时显示 [模板 key 筛选] 输入框）            │    避免无关筛选噪点
├──────────────────────────────────────────────────────────────────────────────┤
│ ┌────────────────────────┐ ┌────────────────────────┐ ┌────────────────────┐ │
│ │▌ 写作技能        官方  │ │▌ 小说模板与设定卡      │ │▌ 画布工作流        │ │  ← 3 列等高纸面卡片
│ │▌ 长篇节奏校准          │ │▌ 东方仙侠宗门卡包      │ │▌ 三镜定妆到成片    │ │    (xl:8 md:12 xs:24)
│ │  按章节节奏校验冲突…    │ │  不含立项配置，可直接… │ │  从分镜文本生成…   │ │
│ │  ┌──────────────────┐  │ │  ┌──────────────────┐  │ │  ┌──────────────┐  │ │
│ │  │ /节奏 /校准  +1  │  │ │  │ 纯设定卡包        │  │ │  │ 4 节点 3 连线 │  │ │  ← 类型专属 Specimen 带
│ │  │ 3 项输入 · 2 资料│  │ │  │ 角0 世6 组3 职2 章0│  │ │  │ 文本→图片→视频│  │ │
│ │  └──────────────────┘  │ │  └──────────────────┘  │ │  └──────────────┘  │ │
│ │  #长篇  #节奏          │ │  #仙侠  #设定卡        │ │  #短剧  #分镜      │ │
│ │  林间客    ♡ 12  ↓ 34  │ │  匿名      ♡ 8  ↓ 19   │ │  官方      ♡ 21 ↓ 56│ │
│ └────────────────────────┘ └────────────────────────┘ └────────────────────┘ │
│                                                    共 28 条  < 1 2 3 >       │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 2.3 「发布官方内容 ▾」收束菜单设计

仅具备 `workshop.publish` 权限时显示，点击弹出 Ant Design `Dropdown` 分组菜单，**严禁在顶栏铺开 6 个独立按钮**：

- **文风与指令**
  - `写作风格`（`<BgColorsOutlined />`）
  - `提示词模板`（`<FileTextOutlined />`）
- **可复用构件**
  - `写作技能`（`<BulbOutlined />`）
  - `提示词组件`（`<BlockOutlined />`）
- **结构蓝图**
  - `小说模板与设定卡`（`<BookOutlined />`）
  - `画布工作流`（`<ApartmentOutlined />`） — 若 `enabledPlugins` 不含 `'drama'`，该菜单项置灰 `disabled` 并附 `title`「短剧插件未启用」

点击后直接以对应 `kind` 挂载 `ShareToWorkshopModal`（`direct={true}`）。

### 2.4 「我的分享」Tab 引导条（个人库直达）

替换原有仅包含 2 个链接的 `Alert`，采用安静的纸面引导条（`var(--color-panel)` 背景、`1px var(--color-border)` 边框），按 3 组陈列快捷链接（全部左对齐自动换行）：

> 从个人资产库选择内容发起分享：
> [写作风格库](/styles) · [提示词模板](/prompt-templates) · [写作技能库](/skills) · [提示词组件库](/prompt-components) · [小说模板库](/novel-templates)
> （短剧插件启用时追加一行静音小字：`画布工作流：前往任意短剧项目的无限画布 →「工作流」面板中分享个人模板。`）

（注：此处仅为纯文本链接清单，可改为 `flex` `gap: 12px` 间距排列的轻按钮链接，完全不需要用 `·` 分隔。）

### 2.5 `375px` 窄屏适配（Browse & 页眉）

- `StudioPage` 页眉：`flex-direction: column`，主标题与「刷新 / 发布官方内容 ▾」垂直排列左对齐，按钮不挤压换行。
- **6 类横向分类轨**：`display: flex; overflow-x: auto; white-space: nowrap; gap: 4px; -webkit-overflow-scrolling: touch; scrollbar-width: none`，每项最小点击高度 `36px`，两侧留微妙边缘渐隐提示可横滑，**不折成拥挤的 3 行按钮墙**。
- **筛选行**：搜索框占满 `100%`，`分类` 与 `排序` 两列各占 `50%`，`标签`（及仅 `prompt`/全部态显示的 `模板 key`）各占 `100%`。
- **卡片网格**：单列 `xs={24}`，卡片内边距 `14px`，Specimen 带内部自然换行，无横向溢出。

---

## 3. 卡片紧凑摘要（`WorkshopItemCard.tsx`）

### 3.1 统一卡片骨架

- **容器**：替代带大留白 `actions` 栏的臃肿 `<Card size="small">`，采用自定义语义按钮/链接卡片或精简 `Card`（`border: 1px solid var(--color-border)`，`border-left: 3px solid <族群色>`，`background: var(--color-surface-raised)`，`border-radius: var(--radius-card)`，无静态阴影）。
- **点击热区**：整张卡片底部保留显式「查看详情」按钮（保证键盘 Tab 可达与清晰焦点环），同时标题可点击打开抽屉。
- **结构自上而下严格固定 4 层**（对齐干净，卡片在同行内视觉基线整齐）：
  1. **顶行（类型与官方/状态）**：左侧线性图标 + 类型中文短名（`12px` 次要墨色）；右侧仅在需要时出现极简状态标签（`官方`、`已导入`、`作者下架` / `管理员下架`、`已赞`）。最多保留 2 个高频标签（优先状态 + 官方），避免 5 个标签挤满一行。
  2. **标题与简介**：条目名（`15px / 600` 单行省略 + `title`）；说明（`2` 行省略，无说明时显示安静的「暂无说明」）。
  3. **Specimen 微样本带（`var(--color-panel)`，圆角 `6px`，内边距 `8px 10px`）**：见 §3.2。
  4. **标签与底栏（`margin-top: auto` 推至底边）**：最多展示 3 个用户标签（超出显示 `+N`）；底栏左侧「作者（匿名管理员态补注真实账号，普通用户仅见「匿名」）」，右侧点赞数、下载数与相对/短日期（如 `12-30`、`title` 悬停显示完整时间戳）。

### 3.2 六类资产 Specimen 微样本带内容规范（依赖后端 `item.summary`）

| `kind` | 左侧色带族群 | Specimen 带展示内容（零裸 JSON，单行/双行紧凑） |
| --- | --- | --- |
| `style` | 主墨黛青 | 轻量显示已填写维度数（如 `已填写 8 项风格维度`）及是否含 `示例段落`（若有） |
| `prompt` | 主墨黛青 | 等宽单行显示 `prompt_key`（如 `chapter.generate`，`overflow-wrap: anywhere`） |
| `skill` | 苔绿构件 | 第一行：前 2–3 个 `/触发词` 轻标签（超出显示 `+N`）；第二行：`N 项输入` `M 篇参考资料` `X 字` |
| `prompt_component` | 苔绿构件 | 单行等宽 `{{> slug }}` 引用片段 + 右侧字符数（如 `420 字`） |
| `novel_template` | 沙赭蓝图 | 第一行：标记 `含立项配置` 或 `纯设定卡包`；第二行：**5 格微账本**（`角色` `世界` `组织` `职业` `章纲` 对应数字，数量为 `0` 的格降低文字透明度至静音灰 `var(--color-muted)`，有内容的格加粗 `var(--color-surface-foreground)`，一眼分清是全书骨架还是纯世界观/职业设定卡包） |
| `drama_workflow` | 冷墨蓝图 | 第一行：数量标签 `N 节点` `M 连线` `G 分组`；第二行：若节点类型可概括，展示精简类型分布（如 `文本 1 · 图片 2 · 视频 1` → 改为无中点间隔排布 `文本 1  图片 2  视频 1`） |

> 注：当 `novel_template` 或 `skill` 无 `summary`（极端兼容回退）时，前端纯函数安全地从 `item.content` 计算同名统计，绝不崩页。

---

## 4. 统一结构化预览组件（`WorkshopContent.tsx`）

`WorkshopItemDrawer.tsx`（浏览详情）与 `ReviewPanel.tsx`（提交记录 & 管理员审核）**共用同一 `WorkshopContent` 组件**。

- **接口契约建议**：将原 `content: Record<string, string>` 扩展为 `content: Record<string, unknown>`，按 `kind` 窄化读取并做防御性空值兜底；**严禁在任何分支直接 `JSON.stringify` 渲染整块内容**。
- **安全约束**：正文与所有字段一律作为 React 文本节点渲染（`white-space: pre-wrap; overflow-wrap: anywhere`），绝不使用 `dangerouslySetInnerHTML`，不执行模板替换。

### 4.1 `skill` 写作技能结构化预览

1. **身份与触发区（`var(--color-panel)` 信息栏）**：
   - 推荐标识（等宽）：`skill_slug`
   - 技能分类标签（`skill_category`，非空时展示）
   - 触发词列表：`/触发词` 轻标签（空时显示「未设触发词，由智能体按需加载」）
2. **自定义输入项定义表**（仅 `inputs.length > 0` 时展示）：
   - 轻量 Ant `Table`（`size="small"`、`pagination={false}`、`scroll={{ x: 'max-content' }}`）：
     | 占位语法 | 显示名 | 类型 | 必填 | 默认值 / 选项 | 说明 |
     | --- | --- | --- | --- | --- | --- |
     | `{{ name }}`（等宽） | `label` | 单行文本 / 多行文本 / 下拉选择 | 是 / 否 | 默认值；下拉列出选项标签 | `help`（空显示 `—`） |
3. **工作流正文**：
   - 纸面容器（`border: 1px solid var(--color-border)`，`max-height: 460px`，内部滚动），标题栏附字符数统计（如 `2,340 字`），纯文本 `pre-wrap` 展示已展开的完整正文（不含 `{{> }}` 组件引用）。
4. **参考资料（默认折叠）**：
   - `Collapse` 面板标题为 `参考资料（N 篇）`，每篇单独作为子项，显示**标题 + 字符数**；展开后以 `max-height: 360px` 内滚展示全文；若 `references` 为空则直接隐藏该区块（减少视觉噪音）。

### 4.2 `prompt_component` 提示词组件结构化预览

1. **引用写法条（`var(--color-panel)`）**：
   - 左侧展示等宽语法：`{{> slug }}`，标注「在自己的 Skill 正文或提示词模板覆盖中写入即可引用」；
   - 右侧附「复制引用」小按钮（`CopyOutlined`，点击通过剪贴板 API 复制并轻提示「已复制引用写法」）。
2. **组件正文**：
   - 标题栏显示 `组件正文` 与字数统计（如 `420 字`）；
   - 等宽纯文本展示（`white-space: pre-wrap; overflow-wrap: anywhere; max-height: 460px; overflow: auto`）。

### 4.3 `novel_template` 小说模板与设定卡包结构化预览

1. **立项配置概览**（顶置纸面区块）：
   - 若 `snapshot.config` 存在：
     - 两列紧凑信息栅格（窄屏退化为单列）：`题材`、`目标字数`（格式化为 `约 X 万字` 或精确数字）、`受众`、`主题`、`默认写作风格`（`style.name` 及简短描述，可展开查看各风格维度）。
     - 若有 `premise`（核心前提）、`synopsis`（简介）、`selling_points`（核心卖点）与 `tags`，逐项左对齐纯文本展示（空项自动隐藏）。
   - 若 `snapshot.config === null`：
     - 显示安静的 `var(--color-panel)` 说明条：「**纯设定卡包**：不包含立项配置；导入个人模板库后，可在创建新书时直接作为世界观与设定起点。」
2. **五维分栏结构化清单（Ant `Tabs` 或轻切换条）**：
   - 5 个页签带精确计数，默认选中**首个数量 > 0 的分组**（避免一打开就是空白角色栏，尤其利好纯世界观/职业设定卡包！）：
     - `角色（N）`：卡片式精简列表（无多余阴影）— 姓名、别名标签、定位（`role_type`）、年龄/性别、存活状态中文映射（存活/已故/失踪/其他）；展开项显示性格、外貌、背景、人物档案、当前状态与公开自定义字段值（已脱敏的空值不展示占位垃圾）。
     - `世界观（N）`：标题、分类中文标签（地点 / 势力 / 物品 / 规则 / 历史 / 其他）、别名、正文（超过 3 行折叠可展开）。
     - `组织（N）`：名称、组织类型、地点、实力值（非空时展示 `实力 N/100`）、**上级组织名称**（由前端根据 `ref -> name` 映射表解析，**严禁直接打印 `organization.xxx` 内部 ref**）、宗旨与说明。
     - `职业（N）`：名称、主职/副职标签、要求/能力/规则摘要，下方以**竖向细线阶段阶梯**展示 `stages`（按 `position` 升序：阶段名称 + 公开描述；若脱敏清空了描述则仅展示干净的阶段名）。
     - `章纲（N）`：按卷（`volume_no` + `volume_title`）分组呈现大纲标题与摘要，下方列出各细纲（`第 seq 章` 标题、预计字数、情绪基调、目标、摘要、关键事件标签，以及**解析后的关联角色名**——严禁打印 `character.xxx` 内部 ref）。
3. **配套公开定义与关联摘要（默认折叠）**：
   - 仅当 `field_definitions`、`categories`、`relationship_types`、`relationships`、`memberships`、`assignments` 至少一项非空时展示。
   - 折叠标题如 `配套定义与关联（字段 3 · 分类 1 · 关系 4）` -> 改为自然间距排列 `配套定义与关联（字段 3 / 分类 1 / 关系 4 / 成员 2 / 职业挂接 1）`；展开后用可读名称表列出自定义字段名称与类型、关系（`甲 — 乙 [关系称呼，亲密度]`）、组织成员（`角色 / 组织 / 职位`）、职业挂接（`角色 / 职业 / 阶段`），全部从包内 `ref` 映射为人类可读名称。
4. **隐私说明**：审核员与浏览者看到的均是脱敏后的最终公开快照，界面上**不出现**任何「原本有私密字段」的暗示文案（保护作者隐私）。

### 4.4 `drama_workflow` 画布工作流拓扑清单（严禁引入 React Flow / Three.js）

> **包体积红线**：`WorkshopContent.tsx` 仅导入纯 TypeScript 类型（不导入 `plugins/drama/canvas/` 任何运行时组件、CSS、React Flow 或 Three.js）。

1. **顶部拓扑统计条（`var(--color-panel)`）**：
   - 展示 `N 个节点`、`M 条连线`、`G 个分组`；
   - 右侧或次行以轻量标签展示**节点类型分布**（如 `文本 1` `图片 2` `视频 1` `音频 1` `3D 导演台 1`），节点类型中文映射表：
     - `text` 文本 / `image` 图片 / `video` 视频 / `audio` 音频 / `script` 剧本 / `note` 便签 / `stage3d` 3D 导演台 / `ref` 引用。
2. **分组与节点清单**：
   - 按 `graph.groups` 顺序呈现分组卡片（顶栏展示分组标题 + 组内节点数，左侧 `3px` 细边沿用 `var(--color-border)` 与柔和色语义，不照搬画布彩虹边框）；未归属任何分组的节点归入「独立节点」。
   - 每条节点行包含：
     - **节点标识徽标**：类型图标 + 中文类型名 + 节点显示名（优先 `settings.title`，否则按 `类型 #序号` 呈现，如 `视频 #1`，并在连线拓扑中复用同一显示名！）；
     - **关键参数微标签**（白名单提取，绝不 dump 整个 `settings` 对象）：画幅比例（`aspect_ratio`）、时长（`duration_seconds` 秒）、分辨率（`resolution`）、生成候选数（`candidate_count` 张）、音频模式（`tts` 配音 / `bgm` 配乐 / `sfx` 音效）、角色三视图/宫格模式（`sheet_mode`）、布光预设（`lighting.preset` 中文名）、运镜预设（`camera_control.preset`）、视频模式（`lip_sync` 口型同步）；**过滤忽略 `ai_config_id` 等本机私有配置 ID**；
     - **`stage3d` 安全摘要**：若存在 `settings.stage3d`，仅展示一句安静的构图概要（如「包含 3D 导演台机位与站位参数，导入后不含单剧角色绑定」），绝不渲染原始 3D 矩阵 JSON；
     - **节点文本 / 提示词**：若 `node.text` 非空，纯文本 `pre-wrap` 展示（超 4 行默认折叠可展开）。
3. **有向连线拓扑清单**：
   - 若 `graph.edges.length > 0`，以清晰列表呈现每条有向连接（`源节点显示名` `→` `目标节点显示名` + 连线角色中文标签）：
     - `default` 默认连接
     - `first_frame` 首帧
     - `last_frame` 尾帧
     - `reference` 参考图
     - `audio` 音频
     - `motion_ref` 运动参考
     - `style_ref` 风格参考
   - 若无连线，安静显示「该工作流未配置节点连线」。

---

## 5. 详情抽屉、导入冲突与插件/配额异常交互（`WorkshopItemDrawer.tsx`）

### 5.1 个人库直达链接与主导入按钮文案映射

| `kind` | 主导入按钮文案（未导入 / 已导入） | 成功后 Toast 文案 | 抽屉内「打开个人库」链接 |
| --- | --- | --- | --- |
| `style` | `导入到我的风格库` / `再次导入` | `已导入到我的风格库` | `打开风格库` → `/styles` |
| `prompt` | `覆盖并启用模板` / `再次导入`（先弹差异确认） | `已覆盖并启用模板；导入前内容可从历史版本恢复` | `打开模板与历史版本` → `/prompt-templates?key=...` |
| `skill` | `导入到我的技能库` / `再次导入` | `已导入「{name}」到我的技能库` | `打开写作技能库` → `/skills` |
| `prompt_component` | `导入到我的组件库` / `再次导入` | `已导入「{name}」到我的组件库` | `打开提示词组件库` → `/prompt-components` |
| `novel_template` | `导入到我的模板库` / `再次导入` | `已导入「{name}」到我的模板库，可用于创建新书` | `打开小说模板库` → `/novel-templates` |
| `drama_workflow` | `导入到我的画布工作流` / `再次导入` | `已导入「{name}」到我的画布工作流` | 无独立全局页：安静提示「前往任意短剧项目的无限画布 → 工作流面板使用」（带 [返回作品书库](/projects) 链接） |

### 5.2 重名 / 同标识冲突弹窗（`409 workshop_import_conflict`）

前端捕获 `ApiError` 且 `status === 409`、`extra.code === 'workshop_import_conflict'` 时，**不在页面顶部报红色系统错误**，而是弹出轻量的**「发现同名或同标识资产」确认对话框**（`WorkshopImportConflictModal`，宽 `useModalWidth(520)`，关闭时零副作用、不扣配额、不递增下载数）：

```text
┌──────────────────────────────────────────────────────────┐
│ 发现同名或同标识资产                                  ✕  │
├──────────────────────────────────────────────────────────┤
│ ┌──────────────────────────────────────────────────────┐ │
│ │ ⚠ 个人技能库中已存在相同名称或标识的资产。为避免覆盖  │ │
│ │   您的私有内容，请选择另存为新名称导入或跳过。        │ │
│ └──────────────────────────────────────────────────────┘ │
│                                                          │
│  冲突原因：名称已占用、标识已占用  （按实际布尔字段动态显示）│
│                                                          │
│  新名称 *                                                │
│  [ 长篇节奏校准（工坊 2）                              ] │  ← 预填 suggested_name
│                                                          │
│  新标识 slug *      （仅 skill / prompt_component 显示） │
│  [ rhythm-check-2                                      ] │  ← 预填 suggested_slug，校验 SLUG_RE
│  Skill 正文引用或组件语法 {{> rhythm-check-2 }} 将使用   │
│  此新标识。                                              │
│                                                          │
│                       [ 跳过取消 ]   [ 另存导入 ]        │
└──────────────────────────────────────────────────────────┘
```

- **连续冲突处理**：若用户手动修改的新名称或新标识仍然与本人库冲突，后端继续返回 `409 workshop_import_conflict`；弹窗保持打开不关闭，在表单上方以 `Alert type="warning"` 提示原因并刷新建议值，保留用户输入供微调。
- **跳过取消**：直接关闭弹窗，状态回归初始，不弹出「失败」报错。
- **动宾一致性**：确认按钮叫「另存导入」，成功后提示 `已另存为「{imported_name}」并导入`，随后刷新列表下载计数并更新 `imported = true`。

### 5.3 插件停用与配额满异常状态

- **短剧插件被全站停用**（`!useAuthStore((s) => s.enabledPlugins.includes('drama'))`）：
  - 工坊浏览列表仍正常展示历史 `drama_workflow` 条目（不隐藏既有数据）；
  - 详情抽屉内禁用「导入到我的画布工作流」按钮，上方显示 `Alert type="warning"`：「**短剧功能插件当前未启用** — 暂时无法导入画布工作流，请在系统设置开启短剧插件后重试。」；
  - 若用户在抽屉打开期间后台被管理员停用插件，点击导入触发后端 `409`，前端展示相同可读说明。
- **个人库配额已满**（Skill `100` / 组件 `200` / 画布工作流 `max_workflows_per_user`）：
  - 点击导入后返回 `400`/`409`，抽屉内以 `Alert type="error"` 显示后端返回的准确上限文案，并紧跟对应个人库清理链接（如「前往写作技能库清理旧条目后再试」），绝不模糊提示「操作失败」。

---

## 6. 分享与脱敏核对弹窗（`ShareToWorkshopModal.tsx`）

宽度采用 `useModalWidth(800)`，`maskClosable={false}`，支持两种进入模式：

### 6.1 模式 A：从个人资产发起（调用 `POST /api/v1/workshop/prepare`）

- 弹窗挂载后立即显示骨架/加载态请求 `prepare({ kind, source_id })`；若失败（如 `skill` 正文缺失本人组件导致 `400`、脱敏后模板超过 `1 MiB` 或空模板 `400`、短剧插件停用 `409`），展示清晰的 `Alert type="error"`（带问题行号明细，若涉及超体积提示「可在小说模板库中减少所选设定条目后重试」），底部「提交审核 / 发布」置灰，仅留「关闭」与「重试」。
- `prepare` 成功后：
  1. **脱敏 / 展开核对提示条**（当 `notices.length > 0` 时使用醒目 `Alert type="info"` 置顶）：
     - 标题：`已为本次分享完成自动处理`
     - 逐条展示 `notices`（如：「已自动展开 2 处提示词组件引用」「已自动剥离 1 个对 AI 隐藏的私密设定、3 项隐藏字段与 2 张设定配图」「已剥离 3D 导演台中的单剧角色绑定」）
     - 若 `notices` 为空且属于 `novel_template`，仍展示一行安静提示：`纯文本快照已校验通过（体积 {KB} / 1,024 KB），不包含任何图片附件。`
  2. **可编辑元数据表单**：分享名称（必填，≤ 100 字）、分享说明（≤ 500 字）、分类、标签（最多 5 个）、匿名分享开关。
     - `skill` 与 `prompt_component` 额外显示**推荐标识 `slug`** 可微调输入框（附 `SLUG_RE` 校验提示，避免与官方或他人约定冲突；`novel_template` 与 `drama_workflow` 无 `slug`）。
  3. **只读结构化快照核对区**（复用 `WorkshopContent`，置于可折叠「核对将公开的内容（{KB}）」内，默认收起或展开前部，避免弹窗过长）：作者提交前可亲自确认最终公开的脱敏文本与清单。
  4. **体积条（极简）**：仅当 `byte_size > 700 KB` 时在提交按钮旁显示温和提醒 `当前体积 {KB} / 1,024 KB`，接近上限提前感知。

### 6.2 模式 B：更新已发布条目 / 被驳回重提 / 管理员官方直发

- **顶栏状态说明**沿用现有语义：管理员直发显示「管理员提交直接发布，并标记为官方」；更新条目显示「更新需要重新审核，通过前保留已发布内容和计数」。
- **源资产选择器（`Select`）**：
  - `prompt`：保持既有模板下拉选择，不可更改已锁定 `prompt_key`。
  - `novel_template` / `drama_workflow`：弹窗内提供**「从我的{模板库/画布工作流}载入版本」**下拉框 +「载入并脱敏」按钮（更新模式可选择保留原快照仅改名称/分类/标签/说明，或选新源资产重新 `prepare` 覆盖快照；管理员直发模式下**必须**载入一个快照后才可点「发布」）。
  - `skill` / `prompt_component`：支持「从我的{技能库/组件库}载入」下拉快速填充，也保留简洁表单允许管理员直发或作者重提时微调标识、触发词、分类、正文与参考资料（`skill` 正文若仍含 `{{> }}`，提交时由服务端再次严格展开并提示错误行号）。

---

## 7. 四处个人库「分享到工坊」入口位置设计

**核心原则**：不挤压现有卡片标题宽度，不破坏现有单行/换行秩序，所有入口文案一致指向「创作工坊」。

| 页面 / 组件 | 入口可见条件 | 精准位置与形态 | 拥挤与窄屏保护 |
| --- | --- | --- | --- |
| **写作技能**<br>[SkillsPage.tsx](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/pages/SkillsPage.tsx) & [SkillCard.tsx](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/components/skills/SkillCard.tsx) | **仅** `skill.scope === 'mine' && skill.editable`（全局 Skill / 内置只读 Skill **绝不显示**） | 放在 `SkillCard` 底部 `actions` 数组、「导出」与「删除」之间，精简文案 **`分享`**（`ShareAltOutlined` + `Tooltip title="分享到创作工坊"`） | 已有 `styles={{ actions: { flexWrap: 'wrap' } }}`，不会截断或撑爆卡片 |
| **提示词组件**<br>[PromptComponentsPage.tsx](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/pages/PromptComponentsPage.tsx) | 所有本人组件 | `List.Item.actions` 当前仅「编辑」「删除」2 项，在中间插入 **`分享`**（`type="link" size="small" icon={<ShareAltOutlined />}` + `Tooltip title="分享到创作工坊"`） | `List.Item` 已有 `flexWrap: 'wrap'`，桌面与 `375px` 均整洁 |
| **小说模板库**<br>[NovelTemplatesPage.tsx](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/pages/NovelTemplatesPage.tsx) | 所有本人模板（含纯设定卡包） | 列表项操作行 `<Space wrap>` 内、「从作品更新内容」与「删除」之间，插入 **`分享到工坊`**（`size="small" icon={<ShareAltOutlined />}`） | 已有 `<Space wrap>` 自动换行，不挤压左侧标题与统计 |
| **短剧画布工作流**<br>[CanvasSources.tsx](file:///Users/wenyuantc/IdeaProjects/my/ai-novel-hub/frontend/src/plugins/drama/canvas/CanvasSources.tsx) | **仅**「我的工作流」个人卡片（内置推荐预设卡片**不显示**；本人资产不受画布只读态阻塞） | 左侧栏宽仅 `280px`，现有顶行右端塞了 3 个图标会严重挤压标题。**重构为 2 个控件**：保留高频 **`+`（插入到画布）**（仅 `canEdit` 可见），将次级操作收束进 **`⋯`（`MoreOutlined` 下拉菜单）**：<br>1. `分享到创作工坊`（`ShareAltOutlined`）<br>2. `编辑名称与说明`（仅 `canEdit`）<br>3. `删除`（危险项，点击弹 `Modal.confirm`，仅 `canEdit`） | 释放约 `32px` 标题可视宽度，同时让「分享到创作工坊」拥有完整可读的中文标签而非难猜的小图标 |

> **统一动作**：点击上述 4 处任一入口，在当前页面按需挂载 `ShareToWorkshopModal`（传 `prepareSource={{ kind, sourceId }}`），提交成功后弹出「已提交，等待管理员审核」（管理员直发为「已发布到工坊，标记为官方」），不强制跳离当前创作流。

---

## 8. 审校清单与轨道 B 实施提醒

1. **禁止硬编码色值**：所有新组件及可选轻量 CSS（推荐 `frontend/src/components/workshop/workshop.css`）只使用 `var(--color-*)`、`color-mix(...)` 与 `theme.useToken()`，确保 `src/theme/noHardcodedColors.test.ts` 零豁免通过。
2. **禁止重型依赖泄漏**：`WorkshopPage.tsx` 与 `components/workshop/*` **严禁**静态引入 `plugins/drama/canvas/` 的 React Flow、Three.js 或 `canvas.css`。
3. **无裸 JSON 与无内部 ref 泄漏**：`novel_template` 的 `parent_ref`、`character_refs`、`a_ref`/`b_ref`、`organization_ref`、`career_ref`/`stage_ref` 必须经包内映射解析为中文名称；`drama_workflow` 不展示 `ai_config_id` 与原始 `stage3d` 对象。
4. **全站命名同步**：除 `StudioNavigation.tsx:29` 与 `WorkshopPage.tsx:49` 外，同步修改 `AppLayout.tsx:90` 的「提示词工坊」→「创作工坊」。
5. **交互可访问性与减少动画**：所有分类轨项、卡片详情按钮、复制引用按钮与冲突弹窗控件均具备可见 `focus-visible` 轮廓（沿用 `index.css` 全局 `outline: 2px solid var(--color-primary)`）与明确 `aria-label`；若有边框悬停过渡，在 `@media (prefers-reduced-motion: reduce)` 下置 `transition: none`。
6. **测试覆盖建议（`workshopUI.test.ts`）**：
   - 6 类 `WorkshopKind` 筛选标签与「发布官方内容」下拉渲染；
   - `WorkshopContent` 渲染 `skill`（触发词/输入项表/折叠参考资料）、`prompt_component`（`{{> slug }}`）、`novel_template`（纯设定卡包提示 + 五维清单 + ref 解析为名称）、`drama_workflow`（节点分布 + 分组清单 + 有向连线拓扑，无裸 JSON）；
   - `WorkshopItemDetail` 短剧插件禁用时禁用画布工作流导入按钮并展示警告文案；
   - `WorkshopImportConflictModal` 预填建议名称与 `slug`、`novel_template` 不显示 `slug` 输入框；
   - `SkillCard` 全局/只读不显示「分享」，个人可写显示「分享」。
