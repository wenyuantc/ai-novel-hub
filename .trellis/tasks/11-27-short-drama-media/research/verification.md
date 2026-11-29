# 完整媒体制作验证记录

本轮完成原任务剩余范围：三类素材图片、参考解析、分镜视频、版本、成片和界面，并补齐数据库、备份、部署及任务身份边界。源工作区 `/Users/wenyuantc/.codex/worktrees/short-drama-media/aiNovel`，分支 `codex/short-drama-media-finish`。

## 验收证据

| 范围 | 证据 |
| --- | --- |
| 正式 HTTP 模型协议、权限、用量、预算、停启、备份及物理清理 | [HTTP 验收](media-completion-http.md) |
| 页面生成、刷新接续、失败重试、版本切换、成片下载、375px、选图刷新和查看者 | [浏览器验收](media-completion-browser.md) |
| PG16 迁移、降级保护、原生恢复、视频任务、导出和生命周期（25 项） | [PostgreSQL 验收](media-completion-postgres.md) |
| 完整镜像及容器内真实拼接、时长与海报 | [Docker 验收](media-completion-docker.md) |

模型和 S3 测试使用受控服务或测试替身，FFmpeg 和本地媒体为实际文件；没有调用商业模型，不评价画质或代表全部厂商实账测试。

## 质量门禁

- 前端最新完整 `npm run lint && npm run test && npm run build`：退出码 0，306 个文件、2,043 项测试通过，生产构建通过。日志 `/tmp/ainovel-short-drama-media-final-frontend.log`。
- 后端第一轮完整 `LC_ALL=en_US.UTF-8 uv run ruff check .` 与 `pytest -n 4 --dist loadfile --durations=20`：Ruff 通过；测试为 7,959 passed、27 failed、155 skipped、19 xfailed，耗时 3,192.54 秒。原始日志保留于 `/tmp/ainovel-short-drama-media-backend-pass1.log`，节点与计数在同名前缀的 `-result.json`。25 项失败涉及任务登记、媒体备份提示、当前导出 schema 版本、新公开只读模型实例字段，以及按上传规则位置取值的旧测试；均已按实际新契约修正并定向通过。另 2 项在 Agent 测试撤权操作前等待任务进入暂停状态时超出 8 秒，未调整超时或跳过用例。
- 两项 Agent 超时分别执行两轮 `-n 0` 和一轮 `-n 4`，三轮各 2 passed，原 8 秒限制不变；尚不能仅据此证明资源竞争为根因，记录见 [超时复核](agent-timeout-review.md)。
- **最终后端完整门禁通过**：2026-11-28 23:28 至 2026-11-29 00:11（Asia/Shanghai）独立执行 Ruff 和 `pytest -n 4 --dist loadfile --durations=20`。Ruff 与 pytest 退出码均为 0；**7,991 passed、155 skipped、19 xfailed、0 failed**，pytest 报告 2,575.74 秒，外层全过程 2,580.61 秒。155 项为当前环境条件跳过，19 项为既有预期失败；没有删除用例、修改原超时、将失败用例改为跳过或降低断言标准。原失败两例在完整运行中通过。日志 `/tmp/ainovel-short-drama-media-final-backend.log`，命令、退出码、时间在 `/tmp/ainovel-short-drama-media-final-backend-result.json`。
- 独立后端审查补了 9 项回归，修正长短角色名误匹配、活动导出输入保护和损坏媒体引用误删。独立前端审查补了 4 项回归，修正素材选图后参考预览的刷新，并保留编辑草稿。
- 查看者参考预览使用实际 HTTP 先复现 403，再验证读取当前素材无需私人模型；生成仍拒。配套前端 SSR 覆盖只读与模型限额两分支。

## 收口状态

全部功能和质量门禁已完成。2026-11-29 用户明确授权“提交 收尾 合并到main，不推送”；提交范围见 [提交计划](commit-plan.md)。按功能提交、Trellis 归档、会话记录的顺序收尾，并合并到本地 `main`。功能提交与归档状态以本任务 `task.json` 及 Git 历史为准。

验收用后端、受控模型服务和 Vite 已正常关闭，三个端口无监听；临时数据库、媒体和日志保留供复查。验收所用的 `backend/.venv` 依赖软链接已移除，主项目虚拟环境未修改。
