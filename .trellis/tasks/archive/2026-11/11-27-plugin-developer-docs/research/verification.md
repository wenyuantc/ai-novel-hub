# 最小示例插件实操验证记录

> 验证日期：2026-11-30
> 依据文档：`frontend/src/components/developerDocs/pluginContent.ts`、`PluginWalkthrough.tsx`

## 验证方法

从 `pluginContent.ts` 中直接提取 `QUICKSTART_*` 示例源码，按文档「最小示例」5 个步骤在工作区临时创建 `hello` 插件，不参考文档外信息：

1. 后端：`backend/app/plugins/hello/{__init__.py, api.py, manifest.py}`，并在 `backend/app/plugins/builtins.py` 注册 `HELLO`。
2. 前端：`frontend/src/plugins/hello/{HelloPage.tsx, index.tsx}`，并在 `frontend/src/plugins/catalog.ts` 注册 `helloPlugin`。

## 验证结果

### 1. 前端构建、规范与路由导航

- `npm run lint`（`eslint .`）：通过，0 错误。
- `npm run build`（`tsc -b && vite build`）：通过；产物生成独立懒加载分包 `dist/assets/HelloPage-Bov8ujI8.js`。
- `npx vitest run src/plugins/registry.test.ts src/pages/AdminPluginsPage.test.ts src/theme/noHardcodedColors.test.ts`：3 个文件 11 条用例通过。
- 对登记了 `hello` 的真实 `PLUGINS` 运行路由与导航守卫验证：
  - `pluginConfigReady = false` 时，`RequirePlugin` 显示「正在读取功能插件状态」。
  - `pluginConfigReady = true`、`enabledPlugins = []` 时，`RequirePlugin` 显示「该功能插件未启用」，`withPluginNav` 隐藏侧栏入口。
  - `enabledPlugins = ['hello']` 时，`withPluginNav` 在「作品」分组注入 `/projects/1/features/hello`。

### 2. 后端启动、鉴权与启停全链路

- `uv run ruff check app/plugins/hello app/plugins/builtins.py`：通过。
- `uv run pytest tests/test_project_transfer.py -k registry -q`：3 通过，34 过滤，确认无项目表遗漏。
- `uv run pytest tests/test_feature_plugins_registry.py tests/test_plugin_docs_consistency.py -q`：22 通过。
- 对真实 `create_app()` + SQLite 临时库的端到端 HTTP 验证：
  1. `GET /api/v1/admin/plugins` 返回 `hello`（名称 `示例插件`，版本 `0.1.0`，`enabled: false`，`revision: 0`）。
  2. `GET /api/v1/auth/config` 的 `enabled_plugins` 不含 `hello`。
  3. 停用状态下调用 `GET /api/v1/plugins/hello/projects/1/ping` 返回 `403`（`code: "plugin_disabled"`）。
  4. 管理员调用 `PATCH /api/v1/admin/plugins/hello`（`{"revision": 0, "enabled": true}`）返回 `200`（`enabled: true`，`revision: 1`）。
  5. 启用后 `GET /api/v1/auth/config` 包含 `hello`，作者调用 `GET /api/v1/plugins/hello/projects/1/ping` 返回 `200`（`{"plugin": "hello", "project_id": 1, "message": "示例插件已启用"}`）；其他用户跨作品访问返回 `404`。
  6. 管理员再次停用后，`enabled_plugins` 移除 `hello`，接口重新返回 `403`（`code: "plugin_disabled"`）。

## 清理

验证完成后已删除临时目录 `backend/app/plugins/hello/` 与 `frontend/src/plugins/hello/`，并恢复 `backend/app/plugins/builtins.py` 与 `frontend/src/plugins/catalog.ts`，无示例残留进入代码库。

## 浏览器多端与主题走查

在本地运行生产构建产物（`uvicorn` 托管 `frontend/dist` + 临时 SQLite）对 `/developers` 进行浏览器走查：

- **桌面端（`1280×800`）**：未登录直接访问 HTTP `200`、0 控制台错误；左侧目录显示「开放接口（8 项）」与「功能插件开发（11 项）」；点击 `#endpoints`、`#plugin-overview`、`#plugin-manifest`、`#plugin-quickstart`、`#plugin-example-drama`、`#plugin-checklist` 均滚动到位且标题可见；复制按钮反馈「已复制 / 示例已复制。」；`Tab` 跳过链接、目录与表格区域焦点清晰；页面无横向溢出。
- **暗色主题（`1280×800` & `375×812`）**：注册账号后在工作区切换「暗色」，`<html data-theme="dark">` 下回到 `/developers`，文字、表格、提示框与代码块对比度清晰，无高亮白块或溢出。
- **移动端（`375×812`）**：浅色与暗色下 `html`/`body` 宽度 `370px`（`<= 375px`），0 页面级横向溢出；移动端折叠目录正常展开全部 19 项；`#plugin-manifest` 与 `#plugin-example-drama` 等宽表全部在 `.developer-table-scroll` 内局部横向滚动。
