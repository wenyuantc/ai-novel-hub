# 功能插件体系（`11-27-admin-plugin-packages`）收尾集成评审

> 核对日期：2026-11-30
> 核对基线：`main` @ `2e949661f99411f15fa2e39c079cd32f21fec9dc`（迁移头 `0089`，单书备份格式 `v22`）
> 父任务角色：仅承载共同需求、跨子任务验收与最终集成评审，无直接代码实现（实现已于 7 个子任务及后续短剧画布对标迭代中完成）。

## 1. 子任务交付与归档核查

7 个规划子任务均已完成、标记 `completed` 并归档至 `.trellis/tasks/archive/2026-11/`，另有短剧画布延伸升级任务一并归档并合入当前 `main`：

| 序号 | 子任务 | 状态 | 主落地范围 | 归档验收证据 |
| --- | --- | --- | --- | --- |
| 1 | `11-27-plugin-framework` | `completed` | `0080`、清单/注册表、启停/并发修订/审计、后台任务取消与路由/导航显隐 | [框架验收](../../11-27-plugin-framework/research/verification.md) · [路由兼容](../../11-27-plugin-framework/research/route-compatibility.md) · [浏览器](../../11-27-plugin-framework/research/browser-verification.md) |
| 2 | `11-27-media-storage` | `completed` | `0081`、本地/S3 存储、Range 传输、配额与租约清理、管理页 | [存储验收](../../11-27-media-storage/research/verification.md) · [部署验收](../../11-27-media-storage/research/deployment-verification.md) · [浏览器](../../11-27-media-storage/research/browser-verification.md) |
| 3 | `11-27-ai-media-models` | `completed` | `0082`、生图参考图/画幅、4 家视频厂商适配、外部台账续等与按秒计费 | [模型验收](../../11-27-ai-media-models/research/verification.md) · [厂商协议](../../11-27-ai-media-models/research/providers.md) · [浏览器](../../11-27-ai-media-models/research/browser-verification.md) |
| 4 | `11-27-short-drama-plugin` | `completed` | `0083`、建集快照、剧本改写/取消、资产关联、分镜与提示词、文档导出与 v19 迁移 | [文本验收](../../11-27-short-drama-plugin/research/verification.md) · [浏览器](../../11-27-short-drama-plugin/research/browser-verification.md) · [本地模型](../../11-27-short-drama-plugin/research/live-model-verification.md) |
| 5 | `11-27-short-drama-media` | `completed` | `0084–0086`、剧集模型选择、素材图与参考解析、分镜视频版本、FFmpeg 拼接成片 | [媒体验收](../../11-27-short-drama-media/research/verification.md) · [HTTP](../../11-27-short-drama-media/research/media-completion-http.md) · [PG16](../../11-27-short-drama-media/research/media-completion-postgres.md) · [Docker](../../11-27-short-drama-media/research/media-completion-docker.md) · [浏览器](../../11-27-short-drama-media/research/media-completion-browser.md) |
| 6 | `11-27-drama-canvas` | `completed` | `0087`（及后续 `0088–0089` LibTV 升级与 `M1–M6`）、无限创作画布、百节点性能、单书 `v20–v22` 与智能体联动 | [画布验收](../../11-27-drama-canvas/research/verification.md) · [LibTV 升级](../../11-30-drama-canvas-libtv-upgrade/prd.md) · [LibTV M1–M6](../../11-30-drama-canvas-libtv-full/prd.md) |
| 7 | `11-27-plugin-developer-docs` | `completed` | `/developers` 分组目录与插件开发指南、字段/路径一致性测试、`hello` 最小插件实操 | [文档与实操验收](../../11-27-plugin-developer-docs/research/verification.md) |

## 2. 共同需求（R1–R7）与跨子任务验收（AC1–AC8）复核

### 共同需求 R1–R7

- **R1 服务端持久化启停门禁**：路由装配经 `main.py` 统一挂 `require_plugin(manifest.id)`；后台任务在 `task_service`（新建/重试/继续）和领取处调用 `require_kind_enabled`；媒体接口 `app/media/access.py` 校验 `plugin_id` 登记与启用态；项目智能体经 `list_tools_for_db` / `get_tool_for_db` 过滤工具。停用瞬间对排队/运行/暂停任务写持久取消标记（`AdminCancellationDrain`）。
- **R2 核心隔离与例外说明**：插件路由、导航、任务处理器、上传限制、作品备份表规则和白名单工具均经 `PluginManifest` / `PluginRegistry` 注册，未向核心路由或导航写入针对 `drama` 的硬编码分支。需要如实记录的局部耦合：`11-30-drama-canvas-libtv-full`（M6）在项目智能体层加入了三处画布交互适配——`backend/app/services/agent/context.py`（`_PAGE_SECTIONS` 含 `"drama"` 及 `plugin_state.is_enabled(db, "drama")` 下校验 `drama_series_id`/`drama_canvas_id`）、`backend/app/services/agent/runner.py`（`drama_canvas_*` 禁止静默自动执行）、前端 `AgentConversationView.tsx` / `AgentChangeCard.tsx`（画布上下文快捷指令与拓扑运行提示）。停用 `drama` 时均自动屏蔽并退回通用核心行为。
- **R3 核心小说行为不变**：空清单路由对比保持原 607 条核心路由顺序和路径零变更；`drama` 默认停用下前后端全量核心回归通过。
- **R4 备份与生命周期**：`drama` 清单已登记 18 张导出表（13 文字 + 5 画布）与 5 张 `not_exported` 表；`test_project_transfer.py -k registry` 全绿；`recycle_bin_service` 彻底删除时先清理项目级 `media_objects` 并触发物理文件回收，再级联删除剧与画布数据。
- **R5 多用户与计量审计**：数据归属、`viewer`/`editor` 协作权与作者模型授权、AI 用量/费用与预算、管理员启停操作审计已由各子任务回归与集成测试覆盖。
- **R6 README 与 `.trellis/spec/` 同步**：根目录 `README.md` 已同步功能概览、视频模型、媒体存储、管理功能插件、短剧/画布、`/developers` 与单书 `v22` 备份；本轮收尾按 `trellis-update-spec` 补齐了 `.trellis/spec/backend/feature-plugins.md`（`PluginManifest.agent_tools` 与工具停用确认门禁）、`.trellis/spec/backend/agent.md`（`list_tools_for_db` / `get_tool_for_db` 与 `extra_id_keys`）、`.trellis/spec/backend/index.md` 与 `project-transfer.md`（备份版本由 `v18`/`v19` 同步至当前 `v22` / `0089`）。
- **R7 MCP 插件不变**：`/mcp-plugins` 页面、`/api/v1/mcp-plugins` 11 条接口及专项测试保持不变。

### 跨子任务验收（AC1–AC8）

| 验收项 | 本轮及归档证据 | 实际覆盖范围与保留边界 |
| --- | --- | --- |
| AC1 默认停用与核心回归 | `test_parent_integration.py::test_upgrade_0079_to_head_defaults_drama_disabled_and_keeps_core_healthy[sqlite]` + 本轮前后端全量回归 | SQLite 从 `0079` 升级至 `0089` 后 `drama` 默认停用（`enabled=false`, `revision=0`），`enabled_plugins=[]`，接口返回 403 `plugin_disabled`，旧作品与核心功能正常。PostgreSQL 参数项本轮未设 `AINOVEL_POSTGRES_TEST_URL` 跳过，沿用子任务 PG16 验证。 |
| AC2 短剧全流程 | `test_drama_workflow.py`、`test_drama_asset_media.py`、`test_drama_videos.py`、`test_drama_media_exports.py`、`11-27-short-drama-plugin` / `short-drama-media` 浏览器、Docker、PG16 记录 | 建集→改写→提资产→生图→拆分镜→生视频→FFmpeg 拼接下载成片全链路已在受控模型服务 + 真实 FFmpeg + Chrome/Docker/PG16 走通。**保留边界**：`11-27-ai-media-models` `prd.md` 第 2 条（Seedance / OpenAI 兼容 / MiniMax / 百炼 Wan 四家真实付费密钥出片）仍未勾选，待真实账号密钥单独实测。 |
| AC3 无限创作画布 | `test_drama_canvas_*.py`（含 `m1`–`m6`、`transfer`、`ops`、`refs`）、`11-27-drama-canvas/research/verification.md`、前端 `canvas/*.test.ts` | 节点摆盘/连线/生成/参考引用/存回资产分镜/百节点 58.5–60 FPS/v22 导出导入/智能体联动已验证。 |
| AC4 停用隔离与数据保留 | `test_drama_task_guards.py`、`test_parent_integration.py`、`media-completion-http.md`、`drama-canvas/research/verification.md` | 停用后页面、导航、API、`drama_canvas_*` 工具及媒体读取立即不可用，运行中任务被取消，小说正常；重启用后剧、集、剧本、分镜、画布与媒体全部恢复。 |
| AC5 双实例启停与双存储访问 | `test_parent_integration.py`（双 `spawn` 进程 + 真实 `DRAMA` + 共享本地媒体目录）、`test_feature_plugins_cross_process.py`、`11-27-media-storage/research/deployment-verification.md` | 本轮用两个真实 OS 进程验证 A 启停 `drama` 后 B 立即放行/拦截剧、画布与媒体（200/206 ↔ 403/404）；S3（TLS RustFS）与本地错卷 503 诊断由子任务 2 的三进程 + PG16 部署验收覆盖。跨物理主机共享卷未在本机模拟。 |
| AC6 单书备份、回收站与彻删 | `test_parent_integration.py`、`test_drama_lifecycle.py`、`test_drama_image_lifecycle.py`、`test_drama_media_integration.py`、`test_drama_canvas_transfer.py` | 本轮实测单书 `v22`（`0089`）导出含媒体排除提示、结构完整且排除媒体表；作品进回收站（404）→ 恢复（200）→ 彻底删除后，短剧全表、画布表、`media_objects` 与磁盘媒体文件均清零。 |
| AC7 `/developers` 文档一致 | `test_plugin_docs_consistency.py`、`frontend/src/components/developerDocs/content.test.ts`、`11-27-plugin-developer-docs/research/verification.md` | 门禁校验 `PluginManifest` 13 个字段与引用路径一一对应；`hello` 最小插件实操按文档跑通并已清理示例残留。 |
| AC8 MCP 插件不变 | `11-27-plugin-framework/research/route-compatibility.md`、`test_mcp*.py`、`test_parent_integration.py`、`skillsMcpUI.test.ts` | `/api/v1/mcp-plugins` 11 条路由顺序及接口不变，停启用 `drama` 不影响 MCP 插件读写。 |

## 3. 2026-11-30 本轮收尾实测记录

1. **前端全量检查、测试与构建**（`frontend/`）：
   - `npm run lint`（`eslint .`）：通过，0 错误。
   - `npm run test`（`vitest run`）：**314 个文件、2,109 项用例全部通过**（含插件、短剧、媒体、画布、智能体与 `/developers` 文档）。
   - `npm run build`（`tsc -b && vite build`）：通过；`CanvasPage` 保持懒加载独立分包（`211.59 kB`），主包 `index` `535.70 kB`，`vendor-antd` `1,241.43 kB`。
2. **后端专项与跨子任务集成测试**（`backend/`）：
   - `uv run ruff check . ../.trellis/tasks/11-27-admin-plugin-packages/research/test_parent_integration.py`：全部通过。
   - 插件、文档一致性、上传限制、备份登记、短剧注册/提示词/画布 M2、MCP 及 `2e94966` 修复项专项（`pytest -q`）：**195 passed, 2 skipped**（PG 参数化用例跳过），耗时 166.23s。
   - 跨子任务集成脚本 [test_parent_integration.py](test_parent_integration.py)（`PYTHONPATH=.:../.trellis/tasks/11-27-admin-plugin-packages/research uv run pytest -c pyproject.toml -p tests.conftest -v`）：**2 passed, 1 skipped**（PG 参数项跳过），耗时 11.37s。
   - 备份表规则反射检查 `uv run pytest -q tests/test_project_transfer.py -k registry`：**3 passed, 34 deselected**。
3. **后端 SQLite 全量门禁**（`backend/`）：
   - 命令：`env LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 uv run pytest -n 4 --dist loadfile --durations=20`
   - 首轮结果：**8,046 passed, 158 skipped, 19 xfailed, 1 failed**，耗时 2,650.69s（44 分 10 秒）。其中 `158 skipped` 为未配置 PostgreSQL 测试环境时的条件跳过，`19 xfailed` 为项目既有预期失败，不视为通过。
   - 唯一失败项 `tests/test_recycle_bin_tasks.py::test_unproven_external_blocks_trash_while_confirmation_waits` 在 4 进程并发高负载下 `wait_task(..., within=5.0)` 等待 `paused` 超时（日志记录期间发生 ~2.7 秒调度停顿）。独立复跑 `tests/test_recycle_bin_tasks.py`（**13 passed in 19.07s**）及该单测（**1 passed in 2.07s**）均通过，未修改产品或放宽超时。
4. **当前工作树说明**：主仓库工作区干净；检测到 3 个既有本地 Git worktree（`.codex/worktrees/drama-canvas`、`.codex/worktrees/short-drama-media`、`.claude/worktrees/compassionate-murdock-0912c7`），对应分支提交均已合入 `main`（`drama-canvas` 目录另有早先草稿未提交改动），本轮收尾未触碰这些 worktree。
