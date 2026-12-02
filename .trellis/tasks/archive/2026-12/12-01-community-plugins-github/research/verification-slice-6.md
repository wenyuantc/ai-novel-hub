# Slice 6 验证记录

日期：2026-12-02。按本轮要求完成参考社区插件、开发者指南、Phase 3.3 规范与 README 同步；未执行 Git 提交或暂存，保留进入本轮前的工作区改动。

## 修改范围

- `docs/examples/community-plugin-sample/`：`plugin.json`、`registry.json`、`index.html`、`ainovel-sdk.js`、`app.js`、`README.md`。全局／作品页面、公开设置、两种 KV 作用域、章节读取与 CAS 更新、逐次宿主写确认、AI 代调用及实时主题 token。
- `backend/tests/test_community_plugin_sample.py`：真实样例清单与索引一致性，以及真实目录 ZIP 的仓库根／源安装单层顶目录两条路径；安装后启用、全局／作品 launch，再匿名加载 HTML、SDK、app.js 并断言 CSP/CORS 与内容。
- `frontend/src/plugins/communityPluginSample.test.ts`：读取真实零依赖客户端，与生产 Host Bridge 通过真实 MessageChannel 联测；覆盖握手、上下文、主题、方法转译、写确认、标准错误和离页清理，共 12 项。
- `frontend/src/components/developerDocs/`：新增 `CommunityPluginGuide.tsx`、`communityPluginContent.ts`，修改 `PluginChecklist.tsx`、`PluginOverview.tsx`、`content.ts`、`content.test.ts`、`pluginContent.ts`；同步 `frontend/src/pages/DeveloperDocsPage.tsx` 说明。
- `backend/tests/test_plugin_docs_consistency.py`：原有三项字段／satisfies／路径与短剧走读门禁保留，新增社区清单字段与 JSON 实例解析、RPC 方法与读写权限对齐，共 5 项。
- `.trellis/spec/backend/feature-plugins.md`、`.trellis/spec/frontend/feature-plugins.md` 及两层 `index.md`、根 `README.md`：按实际代码同步迁移／备份、GitHub 安装与卸载、管理 API、Bundle 与 KV／Host／AI、前端动态导航、沙箱与协议、管理界面及示例发布契约。
- `implement.md`：核对现有实现并勾选 Slice 1～6 全部切片项。

## 后端专项门禁

在 `backend/` 执行：

```bash
uv run ruff check .
uv run pytest -n 4 --dist loadfile \
  tests/test_plugin_docs_consistency.py \
  tests/test_community_plugins_migration.py \
  tests/test_community_plugins_audit.py \
  tests/test_community_plugins_admin.py \
  tests/test_community_plugins_runtime.py \
  tests/test_community_plugin_sample.py
```

本机实际命令均加 `env LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 UV_CACHE_DIR=/private/tmp/ainovel-slice6-uv-cache`。UTF-8 避免 macOS Alembic locale 问题；默认 uv 缓存目录受沙箱限制，改用临时缓存后可正常运行，未修改依赖或放宽检查。

结果：Ruff **All checks passed**；pytest **212 passed, 4 skipped，85.03 秒**，命令退出 0。四个跳过来自迁移测试沿用的 PostgreSQL fixture：未配置隔离测试库 `AINOVEL_POSTGRES_TEST_URL`，不能视为 PostgreSQL 实库验证通过。

文档复制执行问题修复后，再运行 Ruff 与 `uv run pytest tests/test_plugin_docs_consistency.py tests/test_community_plugin_sample.py`：**8 passed，2.67 秒**，退出 0。专项总日志为 `/private/tmp/ainovel-slice6-backend.log`，最终文档／样例复验日志为 `/private/tmp/ainovel-slice6-docs-sample-final.log`。

## 前端专项与全量门禁

实施阶段：SDK 协议专项 **12 passed**；开发者文档／复制工具／主题专项 **3 文件、9 项通过**。两个普通 JavaScript 脚本通过 `node --check`。

在 `frontend/` 按请求执行：

```bash
npx tsc --noEmit && npm run lint && npm test && npm run build
```

最终文档修改后完整重跑，全部退出 0：

| 检查 | 最终结果 |
| --- | --- |
| TypeScript `tsc --noEmit` | 通过 |
| ESLint `npm run lint` | 通过 |
| Vitest 全量 `npm test` | **328 文件、2439 项通过，31.20 秒**；含 SDK 联测与 `noHardcodedColors.test.ts` |
| `npm run build`（`tsc -b && vite build`） | 通过；Vite **706ms**，最大 chunk `vendor-antd` 为 1242.62kB，低于项目 1500kB 阈值 |

最终日志为 `/private/tmp/ainovel-slice6-frontend-tests-final.log` 与 `/private/tmp/ainovel-slice6-frontend-build-final.log`。

## 独立复核与验证边界

Trellis check 子代理完成独立复核。修复了同一 Shell 代码块连续 `cd` 的目录问题（改独立子 shell），以及普通 script 示例的顶层 await（改 async IIFE）；README 的示例按作品作用域读取章节。没有修改 Slice 1～5 的生产核心；未发现其他阻断问题。已跟踪 diff 与本轮新增文件分别检查空白；普通脚本示例和 Shell 片段语法通过。

本轮按指定范围运行后端专项，未运行后端全部测试。GitHub 下载使用离线 Fake Fetcher，AI 使用专项已有 FakeLLM，未访问真实 GitHub 发布地址或真实模型。示例仓库明确为待替换占位地址。

额外真实浏览器走查尝试启动临时测试宿主时，环境拒绝本地监听：`listen EPERM 127.0.0.1:18766`。因此没有完成浏览器／真机视觉与交互验收；协议与安装测试不作为其替代通过记录。Modern Web Guidance 离线检索亦因无缓存返回 `ENOTCACHED`，主题与安全契约按本地项目规范及实际宿主代码核验。
