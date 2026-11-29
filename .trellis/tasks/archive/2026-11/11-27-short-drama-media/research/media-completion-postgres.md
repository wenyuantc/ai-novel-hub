# PostgreSQL 16 媒体制作验收

2026-11-28，使用新建的专用 Docker 容器 `ainovel-short-drama-media-test-pg`，实际服务版本为 **PostgreSQL 16.16**。数据库为守卫要求的 `ainovel_test`，端口由 Docker 随机分配且只绑定 `127.0.0.1`。创建前确认同名容器不存在。测试 URL 和随机密码只保存在临时目录的 600 权限文件中，没有使用现有 PostgreSQL 容器或业务连接。

工作区：`/Users/wenyuantc/.codex/worktrees/short-drama-media/aiNovel`。所有 pytest 使用 `LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8`、`-n 0` 和专用 `AINOVEL_POSTGRES_TEST_URL`。

## 迁移与真实数据库约束

实际执行：

```sh
python -m pytest -n 0 'tests/test_drama_media_integration.py::test_media_migration_shape_and_native_restore[postgresql]' -q --durations=10
```

退出码 0，**1 passed in 3.23s**（含 Python/pytest 启动的外层进程 8.18 秒）。验证新增两表的列、空值、检查约束、唯一约束、索引和外键删除规则与 ORM 相符；存在视频与成片记录时降级拒绝，清除本次测试行后允许降至 0085。该测试自身只在 SQLite 分支做文件快照，因此以下另外执行 PostgreSQL 原生备份恢复，未把这一个用例冒称为 PG 原生恢复证据。

临时 `pg_native.py` 退出码 0，18.52 秒，实际执行并验证：

1. `0085 → 0086 → 0085 → 0086` 空数据往返。
2. 插入同一分镜的两个 ready 视频版本及一条 ready 成片；其中一版选定。再选另一版时，PG 的 `uq_drama_shot_videos_selected` 拒绝双选。
3. 有媒体制作记录时降至 0085 抛出保护错误，事务后版本仍为 0086，数据没有被降级丢弃。
4. 使用容器内同版本 `pg_dump --format=custom --schema ...` 导出到 923,477 字节备份，再用 `pg_restore --exit-on-error` 恢复至本容器内新建的 `ainovel_restore` 测试库。
5. 恢复后读取到 2 条视频、1 条成片、中文 JSON 提示词、有序版本 ID 快照和时长；对恢复后的数据库再次尝试双选，唯一约束仍拒绝。
6. 只删除本次脚本的测试视频/成片行后，再次完成 `0086 → 0085 → 0086`；最后删除专用测试 schema。

原生 dump 证明数据库结构、元数据和引用快照恢复，不包含库外媒体文件，也不宣称单独的数据库备份能恢复实际视频文件。

## 任务、视频、成片及生命周期

临时 pytest 插件 `pg_http_plugin.py` 为每例创建随机独立 PG schema，把该例 `Settings.database_url` 指向专用库，并通过仓库现有 `tests.schema_helpers.create_isolated_schema` 建表。产品代码、仓库测试、fixture 和断言都没有修改；未在全局 ORM metadata 上执行 PG `create_all`。

实际执行：

```sh
python -m pytest -n 0 -p pg_http_plugin \
  tests/test_drama_media_exports.py \
  tests/test_drama_media_integration.py::test_parent_delete_marks_videos_and_preserves_independent_export \
  tests/test_drama_media_integration.py::test_parent_delete_rejects_active_media_task \
  tests/test_drama_media_integration.py::test_single_book_backup_excludes_media_and_import_keeps_text \
  -q --durations=10
```

退出码 0，**15 passed in 86.16s**（外层进程 92.31 秒）。覆盖正式 HTTP/任务引擎、真实 FFmpeg 编码与顺序、缺 FFmpeg/缺选定版本、失败临时文件清理、编辑者无 AI 模型导出、查看者只读、取消、选定版本快照、受控 S3 后端、父级删除与替换、运行中删除拒绝、单书备份媒体排除和文字往返。

```sh
python -m pytest -n 0 -p pg_http_plugin tests/test_drama_videos.py -q --durations=10
```

退出码 0，**9 passed in 74.76s**（外层进程 83.54 秒）。覆盖批量单失败隔离、版本互斥与删除、海报和范围读取、总秒预算原子预检、排队取消、跨作品与查看者拒绝、协作者 SSE/计费边界、10 版本上限、运行中取消、重启恢复，以及后处理失败重试沿用原厂商回执而不重复提交。

本轮合计 **25 项 PG pytest 通过、0 跳过**，另有上面的原生备份与迁移脚本；不代表执行了全仓 PostgreSQL 测试矩阵。

## 清理与证据

所有 PG 引擎和测试进程结束后，按本次保存的完整容器 ID、精确容器名和任务专用 label 三重核对，只停止并删除了本任务创建的 PostgreSQL 容器。精确同名查询为空。SQLite 浏览器环境保持运行，后端 `/healthz` 与前端均为 200。

原始命令、退出码、时长、日志、临时插件和 dump 保存在 `/tmp/ainovel-media-completion-cdv_pu89/`：

- `pg-migration.log`、`pg-migration-result.json`
- `pg-export-lifecycle.log`、`pg-export-lifecycle-result.json`
- `pg-videos.log`、`pg-videos-result.json`
- `pg-native.log`、`pg-native-results.json`、`media-native.dump`
- `pg-cleanup-results.json`

这些 PG 专项的模型响应和 S3 服务为测试替身；正式本地受控 HTTP 模型与成片下载的端到端证据另见 `media-completion-http.md`。
