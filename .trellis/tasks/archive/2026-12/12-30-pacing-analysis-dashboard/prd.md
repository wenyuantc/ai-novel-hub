# 全书节奏曲线与情绪/爽点可视化诊断看板（F-01）

## Goal

复用各章已落库的章节分析数据（四维评分、客观文本指标、章末钩子、冲突强度与情绪基调），在作品工作区提供**零额外模型调用开销**的全书/分卷节奏曲线与异常区间可视化诊断看板，帮助作者快速识别节奏拖沓、钩子乏力或对白失衡的章节段，并就地预览单章分析、跳转编辑器或一键排队补跑待分析/已过期章节。

## Background & Repository Facts

1. **现有分析数据底座**（`backend/app/models/entities.py:931`、`backend/app/services/analysis_service.py:252,390`）：
   - `chapter_analyses` 按次追加历史，单章最新分析为 `max(id)`；结合 `analysis_fingerprints`（正文 + 可见作者区块指纹）与活跃 `chapter.analyze` 任务派生四态：`none | analyzing | analyzed | stale`。
   - 最新分析行已落库：`scores`（`overall`、`pacing`、`engagement`、`coherence`，范围 `1.0–10.0`）、`metrics`（`words`、`paragraphs`、`avg_paragraph_chars`、`dialogue_ratio`）、`hooks`（`[{type, strength, text}]`，类型含 `悬念/冲突/情感/反转/其他`，强度 `1–10`）、`conflict`（`{level, types}`，等级 `1–10`）、`emotion`（`{tone, start, middle, end}`）与 `summary`。
   - 本功能为纯只读聚合与前端诊断，**无需新增 Alembic 数据库迁移，无需升级单书 JSON 备份格式（保持 `0099` / `v28`）**。
2. **分卷关联口径**（`backend/app/models/entities.py:578`、`backend/app/services/reader_service.py:40`）：
   - 章节通过 `Chapter.outline_id -> Outline(volume_no, volume_title)` 解析所属分卷；无关联大纲的章节 `volume_no = null`，归为「未归卷」并支持在筛选器中查看。
3. **权限与多租户安全边界**（`backend/app/services/analysis_service.py:552`、`frontend/src/components/AppLayout.tsx:52`）：
   - 读取边界：作品 `owner` 与已接受邀请的协作者（`editor` / `viewer`）具备查看权限；非成员及非协作者纯代管管理员访问分析接口返回 `404`（遵循 `admin-projects.md` AI 记录隔离规则），活跃 `task_id` 经 `_recheck_task_references` 快照校验，不跨人泄露私有任务。
   - 动作边界：仅 `canUseAI = true`（`owner` 与 `editor`）展示并可调用 `POST /projects/{pid}/analysis/analyze-pending` 与 `POST /chapters/{cid}/analyze`；`viewer` 仅只读查看看板与单章分析速览。
4. **前端架构与主题门禁**（`frontend/src/router.tsx:18`、`frontend/src/theme/palette.ts:1`）：
   - 路由采用 `lazyPage` 独立懒加载分包，不向入口主包（含 `ChaptersPanel.tsx`）引入重组件；不引入第三方图表库，全部可视化采用原生响应式 SVG，所有非 AntD 色值统一定义于 `frontend/src/theme/palette.ts`（`light` / `dark` 双套），通过 `noHardcodedColors.test.ts` 校验。

## Requirements

- **R1 作品工作区入口与导航架构（已确认决策）**：
  - 在左侧导航「写作与校验」分组新增独立入口 **「节奏看板」**（路由 `/projects/:pid/pacing`，通过 `router.tsx` `lazyPage` 懒加载），可见性与 `ai-usage` 一致（对 `owner` 及协作者 `editor` / `viewer` 显示，对纯非成员代管管理员隐藏）。
  - 在「章节」页（`ChaptersPanel.tsx`）顶部操作栏新增「节奏看板」快捷跳转按钮（同上可见性守卫），并支持 URL 查询参数（`?volume=...&from=...&to=...`）保持筛选深链。
- **R2 后端项目级章节分析趋势聚合接口**：
  - 新增 `GET /api/v1/projects/{project_id}/analysis/trends`，支持可选过滤参数：`volume_no: int | None`（另支持 `unassigned: bool = False` 筛选未归卷章节）、`from_chapter_no: int | None`、`to_chapter_no: int | None`（校验正整数与 `from <= to`，非法返回 `422`）。
  - 单次返回：
    1. `volumes`：全书已存在章节关联的分卷选项列表（`volume_no`、`volume_title`、`chapter_count`）及 `unassigned_chapter_count`，不受当前 `volume_no` 过滤裁剪以便前端切换分卷。
    2. `summary`：当前筛选范围内的统计概要（总章数、空章数、已分析章数、已过期章数、分析中章数、未分析非空章数、待补跑章数）。
    3. `items`：按 `(Chapter.chapter_no, Chapter.id)` 排序的逐章趋势数组，含章节基础信息（`chapter_id`、`chapter_no`、`title`、`word_count`、`chapter_status`、`volume_no`、`volume_title`）、分析状态（`status`、`is_empty`、`latest_analysis_id`、`analyzed_at`、`active_task_id`）、四维评分 `scores`、客观指标 `metrics`（未分析但非空章节由 `compute_metrics` 轻量现算客观指标或不调模型安全返回，已分析章节直接取落库 `metrics` 并标注 `stale`）、钩子汇总（`hook_count`、`strongest_hook`、完整 `hooks` 列表）、冲突强度 `conflict_level`、情绪基调 `emotion` 与简短 `summary`。
- **R3 多维节奏折线图、客观指标视图与章末钩子色带**：
  - 看板顶部提供范围筛选栏（全书 / 分卷 / 未归卷、起止章号、视图维度切换）与核心诊断指标卡（已分析覆盖率、平均综合分、平均节奏/吸引力、平均对白占比、强钩子覆盖率）。
  - 原生响应式 SVG 主图：
    - 支持「评分与冲突走势」（1–10 分轴：`overall`、`pacing`、`engagement`、`coherence`、`conflict_level`，可按图例开关曲线）与「客观文风走势」（`dialogue_ratio` 对白占比、`avg_paragraph_chars` 平均段长、`words` 字数）切换或上下双轨联动。
    - 视觉区分 5 种章节节点状态：`is_empty`（空章占位）、`none`（未分析非空章，断开折线并渲染空心待分析标记）、`analyzing`（脉冲/高亮状态环）、`stale`（已过期虚线环/警示角标，保留旧分参考但明确标注正文已改）、`analyzed`（实心有效点）。
  - 与主图横轴逐章对齐的「章末钩子分布色带」：按最强钩子类型（悬念/冲突/情感/反转/其他/无钩子）与强度（1–10 映射色阶或高度/饱和度）渲染色块条，辅以悬停浮层展示钩子原文、情绪基调（`emotion.tone`）与各项指标。
- **R4 异常区间预警诊断与闭环操作**：
  - 前端纯函数诊断模块基于当前筛选范围自动检测三类节奏风险（支持在界面展开轻量阈值设置并即时重算，默认阈值合理可用）：
    1. **吸引力低谷段**：连续 `N` 章（默认 `3` 章）有效/过期分析的 `engagement < 阈值`（默认 `6.0`）。
    2. **钩子乏力段**：连续 `N` 章（默认 `3` 章）已分析章节无强钩子（最高钩子 `strength < 7` 或无钩子）。
    3. **对白占比偏离**：非空章节 `dialogue_ratio < 下限`（默认 `10%`）或 `> 上限`（默认 `75%`）。
  - 点击任一异常预警卡片可在图表中高亮对应章节区间并滚动定位；点击图表中任一章节节点或下方章节明细行，就地打开 **「单章分析速览抽屉」**（展示本章评分、客观指标、章末钩子、情绪变化、冲突与修改建议；`viewer` 只读可用），抽屉内提供：
    - 「打开章节编辑器」按钮（跳转 `/projects/:pid/chapters/:cid`）；
    - 「阅读本章」按钮（非空章跳转 `/projects/:pid/read/:cid`）；
    - 对 `canUseAI` 用户提供单章「立即分析 / 重新分析」按钮。
  - 看板顶栏为 `canUseAI` 用户提供 **「一键补跑待分析章节（N）」** 按钮（调用 `analysisApi.analyzePending(pid)`，接入 `useTasksStore` 追踪任务进度，后台任务推进或完成时自动刷新看板数据）。

## Acceptance Criteria

- [ ] **AC-1 后端接口契约与零模型开销**：`GET /api/v1/projects/{project_id}/analysis/trends` 在 FakeLLM 零调用断言下返回准确的趋势、分卷统计与钩子/冲突/情绪摘要；支持 `volume_no`、`unassigned`、`from_chapter_no`、`to_chapter_no` 过滤与非法参数 `422` 拦截。
- [ ] **AC-2 权限与隐私安全隔离**：作品 `owner`、`editor`、`viewer` 均可读取趋势接口；非成员与非协作者管理员访问趋势接口均返回 `404`；活跃 `active_task_id` 经快照复验，不向他人暴露私有任务。
- [ ] **AC-3 状态区分与可视化无硬编码色值**：空章、未分析章、分析中章、已过期（`stale`）章与正常已分析章在 SVG 曲线与钩子色带中清晰区分；所有非 AntD 色值均出自 `frontend/src/theme/palette.ts`（明暗主题均可读），`noHardcodedColors.test.ts` 零豁免通过。
- [ ] **AC-4 异常预警与交互联动**：连续低吸引力、连续无强钩子、对白占比偏离三类预警计算准确；点击预警高亮区间，点击章节节点打开单章速览抽屉并可跳转章节编辑器；375px 窄屏与桌面端布局自适应无溢出。
- [ ] **AC-5 补跑分析与只读角色隔离**：`owner` / `editor` 可触发一键补跑待分析/过期章节与单章重跑，任务完成后看板自动刷新；`viewer` 完全隐藏/禁用所有触发分析入口但可完整浏览图表与速览抽屉。
- [ ] **AC-6 构建分包与文档同步**：`PacingPage` 为独立懒加载 chunk（不进入 `index-*.js` 主包）；后端 `ruff` + 定向/关联 `pytest`、前端 `eslint` + `tsc -b && vite build` + `vitest` 全绿；同步更新 `.trellis/spec/`、`README.md` 与 `TASKS.md` F-01 勾选状态。

## Out of Scope

- 不修改 `chapter.analyze` 提示词、不新增任何 LLM 调用或计费项。
- 不新增 Alembic 迁移或改动 `project_transfer` 单书备份格式。
- 不包含跨卷 AI 摘要金字塔合成（归属 F-05）。
