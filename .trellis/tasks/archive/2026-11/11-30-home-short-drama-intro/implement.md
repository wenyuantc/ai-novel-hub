# 实施计划：首页增加短剧介绍

## 1. 实施前准备

1. 阅读 `.trellis/spec/frontend/component-guidelines.md`（「公开官网首页」章节）与 `.trellis/spec/frontend/quality-guidelines.md`。
2. 核对 `frontend/src/pages/HomePage.tsx` 与 `frontend/src/pages/HomePage.css` 的既有实现与类名约定。

## 2. 有序实施清单

### Step 1：首页结构、数据与交互实现（`frontend/src/pages/HomePage.tsx`）
- [x] 更新顶部 `.home-navigation`，在 `#features` 与 `#steps` 之间加入 `<a href="#drama">短剧改编</a>`。
- [x] 轻量更新 `.home-hero-description`（补充故事可从章节延伸至短剧分镜的表达）及 `.home-capability-band` 词条列表（加入「短剧改编」「无限画布」）。
- [x] 定义 `DRAMA_MODES` 常量数组（严格对应仓库已实现的「剧集流水线工作台」与「无限创作画布」功能，无虚构数据），并实现 `ShortDramaShowcase` 区段（`id="drama"`）：
  - 含「内置功能插件 · 可由管理员按需开启」提示、`role="tablist"` 双模式切换（复用 `moveTab` 键盘交互）、`role="tabpanel"` 详情要点、引导前往 `/projects` 入口，以及 `aria-hidden="true"` 的双模式纯 CSS「功能示意」舞台。
- [x] 在 `QUESTIONS` 中新增短剧与无限画布如何开启与进入的 FAQ 项。

### Step 2：首页样式与全断点适配（`frontend/src/pages/HomePage.css`）
- [x] 为 `.home-navigation` 调整 6 项导航在 `1200px+`、`<= 1199.98px`、`<= 959.98px`、`<= 767.98px`、`<= 359.98px` 下的排布与间距，防止挤压右侧登录/创作按钮。
- [x] 编写 `#drama` 专题板块、双模式切换选项卡、能力列表、流水线示意与无限画布节点示意样式（仅使用现有 CSS 变量与 `color-mix()`，严禁写死颜色值）。
- [x] 补充 `#drama` 在 `1199.98px`、`959.98px`、`767.98px`、`359.98px` 下的响应式布局及 `prefers-reduced-motion` 覆盖。

### Step 3：自动化检查与真实浏览器走查
- [x] 在 `frontend/` 执行静态检查、构建与全量单元测试（包含 `noHardcodedColors.test.ts` 与 chunk 体积检查）。
- [x] 在真实浏览器中检查：
  - 未登录状态下 `/` 的展示及 CTA 行为；
  - `#drama` 双 Tab 点击与键盘方向键切换；
  - 顶部「短剧改编」锚点跳转、FAQ 展开收起；
  - 暗色主题视觉对比（注：受限工具能力未在浏览器内主动切换浅色模式）；
  - `320px`、`375px`、`768px`、`1024px`、`1440px` 五个宽度下的无横向溢出与布局检查。

### Step 4：文档与规范同步
- [x] 更新 `.trellis/spec/frontend/component-guidelines.md` 中「公开官网首页」一节，补充 6 项导航、`#drama` 专题与双模式示意契约。
- [x] 检查并更新根目录 `README.md` 相关公开首页能力描述（符合「功能变更必须同步 README」门禁）。
- [x] 运行 `git diff --check` 确认无空白格式问题。

## 3. 验证命令

```bash
cd frontend && npm run lint && npm run build && npm test
```

## 4. 评审门禁与回滚点

- **关键检查项**：
  - `frontend` `lint`、`build`、`test` 零错误零警告（主包与各 chunk 低于 1500 kB）。
  - `noHardcodedColors.test.ts` 确认无新增硬编码颜色。
  - `HomePage` 未引入 `plugins/drama` 运行时模块、未在公开页发起私有作品 API 请求。
- **回滚点**：所有代码改动限定在 `frontend/src/pages/HomePage.{tsx,css}`（及可能的小型纯展示子组件）与文档，可单提交安全回退。
