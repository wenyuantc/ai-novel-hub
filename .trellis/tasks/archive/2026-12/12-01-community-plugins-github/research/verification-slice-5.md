# Slice 5 验证记录

日期：2026-12-02。

## 交付范围

- `/admin/plugins` 新增默认内置插件、社区插件、GitHub 源与市场三个页签，保留现有内置插件行为和原测试。
- 新增独立安装、更新、源编辑、卸载弹窗；Token 保持/替换/清空不回显，安装后启用与卸载清空数据均默认不勾选。
- 社区插件资料、中文权限、外连域名警示、启停确认、设置、源 CRUD/同步、目录搜索/标签筛选、安装与绑定源更新。
- `currentRequestGeneration()`、`useAuthorizationScope('plugins.update')`、授权监听和 AbortSignal 隔离旧响应；409 重读不重发，网络不确定态暂停写入，权威读取 401/403 撤下旧资料，写入 403 撤下含 Token 的弹窗。
- 设置页无需改实现：通过新增测试确认非内置插件采用后端 Schema，支持只读浏览和通用接口保存。
- README 同步本切片入口与操作说明。

## 已执行检查

均在 `frontend/` 下执行，最终退出码均为 0：

```sh
npx tsc --noEmit
npx tsc --noEmit -p tsconfig.app.json
npm run lint
npx vitest run src/pages/AdminPluginsPage.test.ts src/pages/AdminPluginSettingsPage.test.ts src/components/adminPlugins/ src/theme/noHardcodedColors.test.ts
```

顶层 tsconfig 只有项目引用，因此补充同一 tsc 的 `-p tsconfig.app.json` 检查实际前端 strict 类型。

定向 Vitest：5 个文件、74 个测试全部通过，包含原有内置插件管理与设置测试、新增社区管理控制器/界面测试，以及覆盖新增源码的颜色扫描。

## 验证边界

- 375px 采用可换行操作、长文本断行、`useModalWidth` 和受限宽度布局；本轮仅源码审查，未执行真实浏览器或设备验收。
- UI 测试使用项目现有 node 环境、SSR 与控件事件捕获，不代表浏览器端到端验证；GitHub 网络调用采用 mock，不代表真实私有仓库联调。
- 未执行后端检查、构建、全量 Vitest，未触及 Slice 6 示例插件和 `/developers` 文档，未执行 Git 提交。
