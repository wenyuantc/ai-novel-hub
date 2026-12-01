# 阶段 A：后端交接与验证

日期：2026-12-01。范围：Slice 1、Slice 2、Slice 3 及对应后端测试。前端实现与 README / TODOS / spec 同步留待下一轮；共享 `connectionCases.json` 已更新。本任务继续保持 `in_progress`，未提交或归档。

阶段 B 启动补记：用户在同一会话明确确认，阶段 A 后端改动已复核，被沙箱拦截的 TCP 用例和新增后端测试已在宿主环境通过。此为用户提供的宿主验证结果，未提供额外通过数与耗时；下列沙箱内原始执行记录保留，不将其改写为本代理的宿主执行记录。

## 验证结果

- 全后端 Ruff：`All checks passed!`。
- 用户指定的 10 个测试文件：`257 passed, 4 skipped in 249.93s`，无失败。4 个跳过项为未配置隔离 PostgreSQL 测试库的迁移分支；本轮未声称完成 PostgreSQL 实库验证。
- 所有更新版本断言的 23 个测试文件：`321 passed, 5 skipped, 1 failed in 152.09s`。唯一失败为既有 `tests/test_series_transfer.py::test_series_restriction_rejects_stale_real_dispatch_in_every_adopting_book`，在 `asyncio.start_server(..., "127.0.0.1", 0)` 被沙箱拒绝；最新备份断言本身通过。原日志：`/private/tmp/ainovel-stage-a-version-tests.log`。
- 该 TCP 用例单独串行复核仍为同一 `PermissionError`：`1 failed in 1.36s`，可排除并行测试负载导致的偶发失败。日志：`/private/tmp/ainovel-stage-a-tcp-repro.log`。
- 额外画布、智能体撤销、正文批注及管理员详情回归：`70 passed in 57.31s`。
- 额外管理员回归 `tests/test_admin.py -x -q`：`29 passed in 26.78s`。
- 完整后端门禁受到当前沙箱禁止本机 TCP 监听的环境限制：收集 8381 项，执行至 `204 passed / 91 failed` 时中断，91 项失败均为 `PermissionError: Operation not permitted`（`socket.bind` / `asyncio.create_server` 绑定 `127.0.0.1`）。示例为 `tests/test_collaboration_stream_running_e5c1.py:88` 的 `sock.bind(("127.0.0.1", 0))`。完整门禁尚未通过，需在允许本机监听的环境复跑。原日志：`/private/tmp/ainovel-stage-a-full-pytest.log`。

## 下一轮前端对接契约

### 便签

- `NodeType` 增加 `note`；`ResultKind` 仍只有 `text/image/video/audio/script`。
- 使用既有 `POST /api/v1/plugins/drama/canvases/{cid}/ops` 的 `add_node/update_node/delete_node`。便签正文存 `text`，最多 20,000 字；`settings` 只允许 `title`（清除控制字符与首尾空白后最多 100 字，可空）和 `color`。
- `color`：`default/blue/green/amber/purple/rose`，默认 `amber`。`update_node.settings` 是整对象替换；仅改色时也应传入需要保留的标题。
- 便签支持分组、复制与个人工作流；智能体布局估算为 `260 × 200`，节点 `width/height` 仍可为空。
- 便签不能有 `ref_type/ref_id`，不能作为连线起点或终点；运行、输入预览和媒体副作用拒绝。`is_stale` 恒为 `false`，不传播上游过期；智能体整组运行跳过便签，显式指定便签拒绝。生成输入及智能体工具的已有便签读取/提案预览屏蔽正文与标题。

### 审片批注

所有路径前缀：`/api/v1/plugins/drama/canvases/{cid}`。

| 方法与路径 | 请求 | 响应 |
| --- | --- | --- |
| `GET /comments` | 可选 `status=all/unresolved/resolved`、`target_type`、`node_id` | `200 {items, unresolved_count, total_count}` |
| `POST /comments` | `{target_type, body, node_id?, result_id?, anchor_x?, anchor_y?, timecode_ms?, operation_id?}` | `201` 顶层线程 |
| `POST /comments/{comment_id}/replies` | `{body, operation_id?}` | `201` 回复 |
| `PATCH /comments/{comment_id}` | `{resolved: boolean}` | `200` 顶层线程 |
| `DELETE /comments/{comment_id}` | 无 | `204`；删顶层同时删回复 |

- `body`：去控制字符与首尾空白，保留换行，清理后 1–2000 字。`operation_id` 为可选 UUID；同作者同操作、同载荷重放返回原记录，载荷冲突返回 `409`，`code=canvas_comment_operation_conflict`。
- 顶层线程与回复均有 `id/canvas_id/node_id/result_id/parent_id/target_type/anchor_x/anchor_y/timecode_ms/body/author_id/author_name/operation_id/resolved/resolved_by_id/resolved_by_name/resolved_at/created_at/updated_at`。顶层另有 `replies` 与 `result_outdated`。身份 ID 可因删号或导入而为空。
- 仅支持顶层和一层回复。回复继承父批注的 `node_id/target_type`，自身坐标、时间码为空，`resolved=false`。列表与回复按 `id` 升序。
- `total_count` 和 `unresolved_count` 统计全画布顶层线程，不受筛选影响；1000 条容量上限包含所有顶层及回复。批注的增删、回复和解决不递增画布 `revision`。
- `result_id` 必须属于目标节点。关联版本被替换或删除时 `result_outdated=true`；原本不绑定结果以及单书导入后的批注为 `false`。

| `target_type` | 必填与限制 |
| --- | --- |
| `canvas` | 无节点、结果、时间码；必填有限 `anchor_x/anchor_y`，绝对值不超过 1,000,000 |
| `image` | 图片节点；必填 `[0,1]` 局部坐标；无时间码 |
| `video` | 视频节点；必填整数 `timecode_ms ∈ [0,3600000]`；局部坐标可整对省略或均在 `[0,1]` |
| `audio` | 音频节点；必填同范围整数时间码；无坐标 |
| `node` | 任意同画布节点（含便签）；无坐标、时间码 |

- 作者、已接受 editor、已接受 viewer 均可查看、创建和回复。解决/重开仅作者与 editor；作者可删任意，editor 仅可删本人，viewer 不能删。越权角色返回 `403`；非成员（含管理员、待接受、已撤权）返回 `404`；插件停用返回 `403 plugin_disabled`。
- 删号将作者和解决者署名改为 `已注销用户`，作者/解决者 ID 经 FK 置空，作者的 `operation_id` 清空。删结果保留批注并清空 `result_id`；删节点清其线程并保留画布批注；删画布、删剧、回收站彻删均清理所有关联批注。

## 数据与备份实现细节

- 迁移 `0090` 使用与 `0089` 一致的 SQLite 外键重建守卫；CHECK 使用跨 SQLite/PG 兼容的 `NOT resolved`。PG 降级先持有 `ACCESS EXCLUSIVE` 锁；仍有便签或批注时拒绝有损降级。
- 为区分“结果已删除”与“备份导入后无绑定”，新增内部 `result_id_snapshot`，不属于 HTTP 或单书备份字段。
- 删除时先删回复再删根，避免先将 `parent_id` 置空违反画布锚点 CHECK；导入同理，先插入根再插入回复，直接映射父 ID，并保留原 `updated_at`。注册表仍将 `parent_id` 标为 `deferred`。
- 单书备份 v23 / `APP_SCHEMA=0090`。批注规则排除 `result_id/result_id_snapshot/author_id/resolved_by_id/operation_id`；重映射画布、节点和父批注 ID。逐行状态摘要检测批注并发改动，包括不改变 `updated_at` 的 FK `SET NULL`。
- 合法 v1–v22 自动补空批注表；旧版夹带便签或非空批注在旧迁移执行前即被拒绝（HTTP 400）。

## 实际执行命令

工作目录：`backend/`。使用临时 uv 缓存是为适应该沙箱的文件权限，不改依赖或项目配置。

```bash
env UV_CACHE_DIR=/private/tmp/ainovel-uv-cache LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 uv run ruff check .

env UV_CACHE_DIR=/private/tmp/ainovel-uv-cache LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 uv run pytest \
  tests/test_drama_canvas_notes_and_comments.py \
  tests/test_drama_canvas_migration.py \
  tests/test_drama_canvas_ops.py \
  tests/test_drama_canvas_transfer.py \
  tests/test_drama_canvas_m6_agent.py \
  tests/test_drama_canvas_workflows.py \
  tests/test_drama_canvas_subtitles_and_erase.py \
  tests/test_project_transfer.py \
  tests/test_migrations.py \
  tests/test_drama_backup_notice.py -q

env UV_CACHE_DIR=/private/tmp/ainovel-uv-cache LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 \
  uv run pytest -n 4 --dist loadfile --durations=20 \
  > /private/tmp/ainovel-stage-a-full-pytest.log 2>&1
```

全部修改过版本断言的文件（完整文件执行，未排除上述 TCP 用例）：

```bash
env UV_CACHE_DIR=/private/tmp/ainovel-uv-cache LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 uv run pytest \
  tests/test_agent_api.py tests/test_batch_revision_transfer.py tests/test_category_transfer.py \
  tests/test_chapter_claim_migration.py tests/test_consistency_impact_transfer.py \
  tests/test_consistency_transfer.py tests/test_drama_canvas_subtitles_and_erase.py \
  tests/test_drama_canvas_transfer.py tests/test_kb_index_claims.py tests/test_mention_compat.py \
  tests/test_notes.py tests/test_pen_names.py tests/test_planning_lifecycle.py \
  tests/test_project_cover.py tests/test_project_transfer.py tests/test_reader.py \
  tests/test_rich_document_transfer.py tests/test_scene_transfer.py tests/test_serialization_transfer.py \
  tests/test_series_transfer.py tests/test_setting_ai_visibility_formats.py \
  tests/test_setting_fields_categories_roundtrip.py tests/test_thumbnail_transfer_effects.py \
  -n 4 --dist loadfile -q > /private/tmp/ainovel-stage-a-version-tests.log 2>&1

env UV_CACHE_DIR=/private/tmp/ainovel-uv-cache LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 uv run pytest \
  tests/test_drama_canvas_m1.py tests/test_drama_canvas_m2.py tests/test_drama_canvas_m3.py \
  tests/test_drama_canvas_m4.py tests/test_drama_canvas_m5.py tests/test_drama_canvas_refs.py \
  tests/test_drama_canvas_generation.py tests/test_drama_canvas_media.py tests/test_agent_effects.py \
  tests/test_collaboration_annotations.py tests/test_admin_user_details.py \
  -n 4 --dist loadfile -q > /private/tmp/ainovel-stage-a-related-tests.log 2>&1

env UV_CACHE_DIR=/private/tmp/ainovel-uv-cache LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 \
  uv run pytest tests/test_admin.py -x -q

env UV_CACHE_DIR=/private/tmp/ainovel-uv-cache LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 \
  uv run pytest tests/test_series_transfer.py::test_series_restriction_rejects_stale_real_dispatch_in_every_adopting_book \
  -q > /private/tmp/ainovel-stage-a-tcp-repro.log 2>&1
```

## 本轮实现文件清单

15 个后端实现文件（`新增`已标记）：

- `backend/alembic/versions/0090_drama_canvas_notes_and_comments.py`（新增）
- `backend/app/plugins/drama/canvas_models.py`
- `backend/app/plugins/drama/models.py`
- `backend/app/plugins/drama/canvas_schemas.py`
- `backend/app/plugins/drama/canvas_transfer.py`
- `backend/app/plugins/drama/agent_tools.py`
- `backend/app/plugins/drama/api/canvas.py`
- `backend/app/plugins/drama/services/canvas.py`
- `backend/app/plugins/drama/services/canvas_run.py`
- `backend/app/plugins/drama/services/canvas_fingerprint.py`
- `backend/app/plugins/drama/services/canvas_comments.py`（新增）
- `backend/app/services/admin_service.py`
- `backend/app/services/backups/sqlite_restore.py`
- `backend/app/services/project_transfer/exporter.py`
- `backend/app/services/project_transfer/importer.py`

25 个后端测试文件（其中 23 个文件包含最新备份版本断言更新，其余两个为迁移及新增专项）：

- `backend/tests/test_drama_canvas_notes_and_comments.py`（新增）
- `backend/tests/test_drama_canvas_migration.py`
- `backend/tests/test_drama_canvas_transfer.py`
- `backend/tests/test_drama_canvas_subtitles_and_erase.py`
- `backend/tests/test_project_transfer.py`
- `backend/tests/test_agent_api.py`
- `backend/tests/test_batch_revision_transfer.py`
- `backend/tests/test_category_transfer.py`
- `backend/tests/test_chapter_claim_migration.py`
- `backend/tests/test_consistency_impact_transfer.py`
- `backend/tests/test_consistency_transfer.py`
- `backend/tests/test_kb_index_claims.py`
- `backend/tests/test_mention_compat.py`
- `backend/tests/test_notes.py`
- `backend/tests/test_pen_names.py`
- `backend/tests/test_planning_lifecycle.py`
- `backend/tests/test_project_cover.py`
- `backend/tests/test_reader.py`
- `backend/tests/test_rich_document_transfer.py`
- `backend/tests/test_scene_transfer.py`
- `backend/tests/test_serialization_transfer.py`
- `backend/tests/test_series_transfer.py`
- `backend/tests/test_setting_ai_visibility_formats.py`
- `backend/tests/test_setting_fields_categories_roundtrip.py`
- `backend/tests/test_thumbnail_transfer_effects.py`

共享前端用例：`frontend/src/plugins/drama/canvas/connectionCases.json`。

任务资料：更新本任务的 `implement.md` 进度清单，新增 `research/backend-stage-a-verification.md`（本文件）；保留其余原有规划资料。后端完整门禁保留未完成项，不归档任务。
