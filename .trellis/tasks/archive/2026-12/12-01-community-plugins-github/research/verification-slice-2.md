# Slice 2 验证记录

日期：2026-12-01。范围仅为清单、归档、GitHub 拉取、源与安装管理 API、社区设置兼容及对应专项测试；任务整体继续保持 `in_progress`。

## 交付

- 新增 `app/community_plugins/` 的清单与市场目录解析、安全 ZIP 暂存与原子发布、可注入 GitHub 客户端、源管理和安装生命周期服务。
- 新增 `schemas/community_plugins.py` 与 `/api/v1/admin/community-plugins`，工厂通过 `community_plugin_github` 注入离线 Fetcher；卸载使用 query `revision` 与 `purge_data=false`。
- 扩展现有设置服务，复用管理与运行时设置接口；社区插件停用时运行时读取返回 `403 plugin_disabled`。
- 网络和线程解包期间释放数据库事务，发布前重新授权与复核修订号；失败审计、Token 脱敏、提交失败回滚清理、同包目录复用和卸载保留/清空均纳入专项回归。
- 同步 README 与后端功能插件规范，仅记录本切片已经实现的管理契约。

## 最终验证

在 `backend/` 下执行：

```bash
UV_CACHE_DIR=/private/tmp/ainovel-community-slice2-uv uv run ruff check .
UV_CACHE_DIR=/private/tmp/ainovel-community-slice2-uv uv run pytest -n 4 --dist loadfile tests/test_community_plugins_admin.py tests/test_feature_plugin_settings.py tests/test_feature_plugins_api.py tests/test_community_plugins_audit.py
```

- ruff：`All checks passed!`。
- pytest：`173 passed in 30.91s`，4 个 worker，退出码 0。
- GitHub 测试全部使用 Fake Fetcher 或 `httpx.MockTransport`，DNS 使用测试替身，未请求真实 GitHub。
- 默认 uv 缓存路径受环境权限限制，因此仅将缓存目录切换到允许写入的临时目录，未更改依赖或扩大检查范围。

首轮修正一处 ruff B018，以及新增审计测试对 Slice 1 摘要默认字段的错误假设；修正后重跑上述专项门禁。保留 Slice 1 审计代码与其白名单契约。

未运行全仓 pytest、前端检查或 PostgreSQL 专项；未实现 Slice 3–6；未执行 Git commit。
