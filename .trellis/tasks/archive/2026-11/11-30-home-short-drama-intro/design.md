# 技术设计：首页增加短剧介绍

## 1. 架构与边界

- **所属范围**：纯前端公开首页展示层改动，不涉及后端 API、数据库、全局 Zustand store（`useAuthStore` 接口与读取字段 `status`、`registrationEnabled` 保持不变）。
- **主要修改文件**：
  - `frontend/src/pages/HomePage.tsx`（或拆出轻量同域展示组件 `frontend/src/components/home/ShortDramaShowcase.tsx` + 复用 `moveTab`；若代码体量可控，可内聚在 `HomePage.tsx` 或拆为 `HomePage.tsx` 直接引用的小组件，注意必须保持首页作为懒加载路由独立 chunk，不引入 AntD 重型依赖或插件运行时代码）。
  - `frontend/src/pages/HomePage.css`（新增 `#drama` 专题样式、双模式舞台视觉 CSS 示意及各断点响应式规则）。
  - `README.md` 与 `.trellis/spec/frontend/component-guidelines.md`（文档与前端规范同步）。
- **包体积与依赖约束**：
  - `HomePage` 是 `router.tsx:24` 的 `lazyPage` 路由，不得静态导入 `src/plugins/drama/*`（避免将短剧插件内部业务代码打入首页 chunk）。所有短剧展示文案与 CSS 示意均为轻量静态结构，图标仅使用已有的 `@ant-design/icons`。

## 2. 页面布局与视觉节奏设计

### 2.1 区段顺序与明暗交替背景
```text
.home-header          (surface)      ── 6 项导航：创作能力 | 短剧改编 | 如何开始 | 故事示例 | 常见问题 | 开发文档
.home-hero            (surface)      ── 小说主叙事 + 副文案轻量点出「延伸改编为短剧」
.home-capability-band (band-bg)      ── 6 项能力词条：灵感构思 · 故事大纲 · 人物设定 · 正文协作 · 短剧改编 · 无限画布
#features             (surface)      ── 小说创作能力（4 Tabs）
#drama                (band-bg)      ── 短剧改编与无限画布专题（新增独立板块）
#steps                (surface)      ── 三步开始写作（保持原有节奏）
#stories              (band-bg)      ── 创作方向示例（3 书封）
#questions            (surface)      ── 邀请卡 + FAQ（含短剧插件启用问答）
.home-footer          (surface)      ── 页脚
```
> 视觉节奏：`#features`（`surface`）→ `#drama`（`band-bg`）→ `#steps`（`surface`）→ `#stories`（`band-bg`），相邻板块自然形成明暗/底色分层，不破坏原有页面平衡。

### 2.2 `#drama` 板块内部结构
- **头部区域（`.home-section-heading` 复用模式）**：
  - Eyebrow：`内置功能插件 · 可由管理员按需开启`（使用 `--home-accent` 与图标点缀）。
  - H2：`把写下的章节，从文字搬上银幕。`（沿用 `--font-display` 32px 衬线标题）。
  - 右侧说明简述：在写完小说章节之后，随时进入短剧流水线与无限创作画布，完成剧本、素材、分镜与多轨成片。
- **交互主区（`.home-drama-layout`，桌面双栏，平板/手机单栏）**：
  - **左栏（`.home-drama-copy`）**：
    - 模式切换 `role="tablist"`（水平分段选项卡，复用 `moveTab` 支持方向键 / `Home` / `End` / 单 Tab 焦点）：
      - `0`：**剧集流水线**（适合按章节逐步生成剧本、素材、分镜并合成片）
      - `1`：**无限创作画布**（适合自由连线编排节点流、宫格拆图、3D 机位与时间线混剪）
    - 模式说明卡片（`role="tabpanel"`）：标题、简短定位、4 条核心能力要点（真实对应已上线能力，带序号 `01`–`04`）、底部引导区（说明开启路径：`管理后台开启「短剧」插件后，在作品「改编 → 短剧」可用` + `CreationEntry` / `<Link to="/projects">前往创作空间</Link>`）。
  - **右栏（`.home-drama-stage`，`aria-hidden="true"`）**：
    - 使用 `--color-hero` 深林底色圆角舞台容器 + 顶部状态条（「功能示意 · 剧集工作台」 / 「功能示意 · 无限创作画布」）。
    - **剧集流水线示意视图**：展示 3 阶段递进卡片流：`第 01–03 章 原文快照` → `剧本与素材（角色造型 16:9 / 场景 / 道具）` → `分镜视频 × 多版本 → H.264 成片`。
    - **无限创作画布示意视图**：展示节点式 DAG 示意图（`剧本拆镜 2×2` → `图片工坊 · 3D机位` + `TTS 配音音轨` → `视频节点` → `时间线多轨混剪`），节点间用纯 CSS 线条连接并标记连线角色（`首帧`、`音频`、`参考`）。

## 3. 配色、可访问性与响应式设计

- **零写死颜色**：全部背景、边框、文字、高亮均复用 `HomePage.css` 已引入的全局变量（`--color-surface`、`--color-paper`、`--color-panel`、`--color-active`、`--color-border`、`--color-primary`、`--color-primary-foreground`、`--color-hero`、`--color-hero-foreground`、`--color-hero-muted`、`--color-hero-accent`、`--color-hero-detail`、`--home-accent`、`--home-band-bg`），通过 `noHardcodedColors.test.ts` 自动化防线。
- **暗色主题适配**：`--color-hero` 系深青底配暖金/象牙字在深浅主题下均保持高对比；左栏卡片使用 `--color-paper` + `--color-border`，与 `#features` / `#stories` 一致。
- **响应式断点**：
  - `> 1199.98px`（1440px 桌面）：6 项导航单行排布（适当微调 `.home-navigation` `gap` 至 `28px` 或 `24px–32px` 防挤压），`#drama` 双栏 `minmax(0, 1.05fr) minmax(0, 0.95fr)`。
  - `960px – 1199.98px`（1024px 断点）：导航缩小间距至 `16px–20px`，`#drama` 保持紧凑双栏或合理列宽不溢出。
  - `768px – 959.98px`（768px 断点）：`.home-navigation` `order: 3; width: 100%; flex-wrap: wrap`，`#drama` 转为单栏上下排布。
  - `<= 767.98px` & `<= 359.98px`（375px / 320px 断点）：导航自动换行不溢出，`#drama` 单栏紧凑间距，CSS 示意舞台中的节点卡片/流水线卡片自适应纵向或 2 列网格排布，确保在 `320px` 宽度下不发生任何横向滚动条。
- **动效偏好**：所有 hover/tab 切换过渡受 `@media (prefers-reduced-motion: reduce)` 控制，关闭 `transition` 与 `scroll-behavior: smooth`。

## 4. 风险与回滚

- **主要风险**：
  1. 导航由 5 项变为 6 项后，在 `960px–1199px` 或 `320px` 窄屏可能出现折行不均或挤占右侧 `CreationEntry` 按钮。缓解：在 1024px/768px/375px/320px 实际浏览器视口下逐一测量检查。
  2. 新增 CSS 类中意外引入十六进制/rgba 颜色导致 `noHardcodedColors.test.ts` 失败。缓解：严格只用 CSS custom properties + `color-mix()`，并在最后运行 `npm test`。
- **回滚方式**：改动仅局限于首页组件、样式及文档，独立提交，有问题可直接回滚对应 commit，不影响任何用户认证、工作台或短剧插件业务。
