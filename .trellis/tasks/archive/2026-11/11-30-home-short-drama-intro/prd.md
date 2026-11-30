# 首页增加短剧介绍

## Goal & User Value

在公开官网首页（`HomePage`）增加平台「短剧」及「无限创作画布」能力的专题介绍与轻量化呼应，使未登录访客与创作者进入首页时，既能延续「知页小说」从灵感到成书的核心叙事，也能直观了解如何把小说章节延展改编为短剧剧本、素材图、分镜视频与多轨成片。

## Confirmed Facts

- **首页定位与权限边界**：`/` 为独立公开懒加载路由（`frontend/src/router.tsx:24`），不包在 `RequireAuth` 或 `AppLayout` 中；`HomePage` 仅读取 `useAuthStore.status` 与 `registrationEnabled`，不请求私有作品或后台任务，公开示意须标明「功能示意」或「创作方向示例」，不引入原型作品 ID、作者、统计或体验账号（`frontend/src/pages/HomePage.tsx:107-122`，`.trellis/spec/frontend/component-guidelines.md:444-445`）。
- **现有首页区段结构**（`frontend/src/pages/HomePage.tsx:110-122`）：依次为 `.home-header`（5 项导航：`#features`、`#steps`、`#stories`、`#questions`、`/developers`）、`.home-hero`、`.home-capability-band`（4 项词条）、`#features`（`Capabilities` 4 Tab）、`#steps`（3 步指引）、`#stories`（`StoryDirections` 3 方向）、`#questions`（邀请卡 + 3 条 FAQ）与 `.home-footer`。
- **短剧功能真实能力**：
  - `drama` 为内置功能插件，未开启前默认停用（`backend/app/plugins/state.py:47`），由管理员在 `/admin/plugins` 开启后于作品内「改编 → 短剧」使用（`frontend/src/plugins/drama/index.tsx:4-25`，`backend/app/plugins/drama/manifest.py:18-51`，`README.md:861`）。
  - **剧集流水线工作台**：支持选择连续小说章节建集、AI 改写或手写剧本、角色造型/场景/道具素材库与参考图生图、拆解分镜、参考图核验并批量生成分镜视频及多版本管理、按序拼接导出 H.264/AAC MP4 成片（`README.md:65, 863-869`，`.trellis/spec/backend/drama.md:5-115`）。
  - **无限创作画布**：支持 5 类节点（文本、`script` 剧本拆镜、图片、`audio` 配音音频、视频）、角色化连线（首尾帧/参考/音轨）、分组框与工作流模板、单节点多候选择优、2×2/3×3 分镜宫格拆图、AI 图像工坊（局部重绘/扩图/放大/去背/3D 导演机位）、TTS 配音与多轨时间线剪辑转场导出 MP4、素材/分镜双向存回，以及「AI 导演」项目智能体编排画布（`README.md:65, 871-877`，`.trellis/spec/backend/drama.md:124-156`）。
- **视觉、交互与测试硬性约束**：
  - 严禁写死颜色值（`frontend/src/theme/noHardcodedColors.test.ts`），样式须使用主题 CSS 变量并兼顾浅色与暗色主题。
  - 选项卡遵循方向键、`Home`/`End` 与单 Tab 焦点及 ARIA 关联；FAQ 使用 `aria-expanded` / `aria-controls` + `hidden`；`prefers-reduced-motion` 关闭动画；`320 / 375 / 768 / 1024 / 1440px` 下无文档或区段横向溢出（`.trellis/spec/frontend/component-guidelines.md:449-450`）。
  - 首页变动需同步评估并更新根目录 `README.md` 与 `.trellis/spec/frontend/component-guidelines.md`（`.trellis/spec/frontend/quality-guidelines.md:19-21`）。

## Key Decisions

- **D1（版面与信息比重）**：采用「新增独立短剧专题板块 + 轻量联动首屏与能力带」——保留知页小说既有主叙事与书桌氛围，新增 `#drama` 专题板块全面介绍短剧，并在首屏副文案/能力条带、顶部导航与 FAQ 做轻量呼应。
- **D2（插件开关可见性）**：公开首页始终展示短剧专题与相关词条（不随 `enabled_plugins` 隐藏），同时在专题标注与 FAQ 中明确说明其为「内置功能插件 · 可由管理员按需开启」。

## Requirements

- **R1 · 首屏与能力带轻量联动**：
  - 在 `.home-hero` 描述或承诺词条中自然体现故事可从章节进一步改编为短剧（不改变「你的下一部小说，从这里开始。」的主标题定位与主/次 CTA 路径）。
  - 在 `.home-capability-band` 词条列表中补入「短剧改编」「无限画布」词条（与现有 4 项共同展示，移动端自动换行不溢出）。
- **R2 · 独立「短剧与无限画布」专题板块（`#drama`）**：
  - 新增 `id="drama"` 区段，标明「内置功能插件 · 可由管理员按需开启」与「功能示意」，严格基于平台已实现能力撰写文案，不虚构未实现功能或私人作品数据。
  - 提供双模式交互切换（`role="tablist"` + 键盘导航）：
    1. **剧集流水线工作台**：涵盖选章建集、AI 改写/手写剧本、角色造型/场景/道具素材图生成、拆解分镜、参考图批量生成视频多版本与拼接导出 MP4。
    2. **无限创作画布**：涵盖 5 类节点（文本/`script` 拆镜/图片/`audio` 配音/视频）与首尾帧运镜、2×2/3×3 宫格拆图、AI 图像工坊（重绘/扩图/放大/去背/3D 导演机位）、TTS 配音与多轨时间线剪辑成片、AI 导演编排与双向存回。
  - 配有与当前选中模式联动的纯 CSS 影视分镜 / 节点画布「功能示意」视觉舞台（`aria-hidden="true"`），以及遵循现有 `CreationEntry` / `/projects` 规则的体验入口引导（指向创作空间 `/projects`，登录/注册流不变）。
- **R3 · 导航锚点与 FAQ 补充**：
  - `.home-header` 的 `.home-navigation` 新增「短剧改编」锚点（`<a href="#drama">`），点击平稳跳转（`prefers-reduced-motion` 时关闭平滑滚动）。
  - `#questions` 的 FAQ 新增一条关于如何开启与使用短剧及无限创作画布的问答（说明需管理员在「功能插件」启用及进入路径「改编 → 短剧」）。
- **R4 · 主题、无障碍与多断点响应式**：
  - 全部色彩使用 `theme/palette.ts` 映射的 CSS 变量（`--color-*` / `--home-*`），通过 `noHardcodedColors.test.ts` 检查，浅色/暗色主题对比清晰、暗色下无刺眼浅色块。
  - 兼容 `320 / 375 / 768 / 1024 / 1440px` 视口，无页面或区段级横向溢出；交互控件具备完整键盘访问与 `:focus-visible` 焦点环。
- **R5 · 文档与规范同步**：
  - 完成编码与验证后，更新 `.trellis/spec/frontend/component-guidelines.md` 的「公开官网首页」小节与根目录 `README.md` 相关公开首页说明（若涉及区段/导航描述）。

## Acceptance Criteria

- [x] **AC1（首屏与能力带）**：未登录访问 `/` 时，首屏仍保持小说创作主标题与原有登录/注册交互，`.home-capability-band` 与首屏文案清晰体现短剧改编与无限画布能力；未发出任何私有项目或短剧数据请求。
- [x] **AC2（独立短剧板块与模式切换）**：页面存在 `#drama` 专题区段，清楚标注「内置功能插件 · 可由管理员按需开启」及「功能示意」；可在「剧集流水线工作台」与「无限创作画布」两个 Tab 间点击及通过方向键 / `Home` / `End` 切换，左侧能力要点与右侧 CSS 视觉示意同步更新，所有描述与平台真实能力一致。
- [x] **AC3（导航与 FAQ）**：顶部导航包含「短剧改编」锚点且可直达 `#drama`；FAQ 包含短剧插件开启与入口说明且可正常展开/收起。
- [x] **AC4（配色与主题）**：`frontend` 目录下 `npm run lint && npm run build && npm test` 全部通过（含 `noHardcodedColors.test.ts`），无新增 chunk 超限警告；浏览器实测暗色主题下短剧板块文字对比可读、无突兀色块（注：当前浏览器子代理工具不支持 `emulateMedia` / `localStorage` 注入，浅色主题通过共享 `palette.ts` token 与 `noHardcodedColors.test.ts` 验证）。
- [x] **AC5（多断点响应式）**：在 `320 / 375 / 768 / 1024 / 1440px` 视口下完成实测验证，页面与各区段无横向溢出或文字遮挡。
- [x] **AC6（文档同步）**：`.trellis/spec/frontend/component-guidelines.md` 与 `README.md` 已同步反映首页新增短剧板块与导航项。

## Out of Scope

- 不根据 `/api/v1/auth/config` 的 `enabled_plugins` 隐藏首页短剧介绍（D2 已定）。
- 不新增独立的公开短剧体验页面或免登录试用账号，不改动 `HomeEntryDialog`、`LoginPage` 的认证流程与路由守卫。
- 不修改短剧后端接口、插件框架或作品内短剧工作台/无限画布功能代码。
