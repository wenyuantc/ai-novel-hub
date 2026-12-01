# 功能插件的页面、导航与管理

## 接入页面

前端在 `src/plugins/catalog.ts` 的 `PLUGINS` 登记内置模块。插件标识与后端清单一致，插件声明自己的路由和导航项，并说明它们属于作品内还是全局。路由挂载时统一添加启用检查，页面按需加载。桌面和移动端使用相同的导航结果；空登记表生成的作者导航与核心路由应与原来一致。

每个页面的清单 `path` 使用相对路径，第一段必须等于插件标识。注册表统一添加 `features/`。以插件 `sample` 的页面 `sample/editor` 为例：

| 清单作用域 | 完整页面地址 |
| --- | --- |
| `global` | `/features/sample/editor` |
| `project` | `/projects/:pid/features/sample/editor` |

路由和导航链接必须使用相同的前缀，插件在清单中只写一次自己的标识。

可用参数段声明作品深层页面。短剧使用 `drama/:sid/episodes/:eid`，进入时核对剧的 `project_id` 及集的 `series_id`。插件清单的 `tasks[kind]` 提供任务中心的中文标签和 `collaboratorStream` 标志；后端在每次订阅与发布时验证协作者授权。插件写请求沿用编辑者身份头，已打开的页面在账号切换后须丢弃过期响应。

## 页面状态

公开配置 `GET /api/v1/auth/config` 返回 `enabled_plugins`。初始列表以及旧服务缺少该字段时的值均为空数组。判断入口时同时要求前端已登记、服务端已启用。

| 当前情况 | 直接打开插件页面 | 导航 |
| --- | --- | --- |
| 首次读取公开配置尚未完成 | 显示加载状态 | 暂时隐藏插件入口 |
| 已取得配置，插件停用 | 显示「未启用」提示 | 隐藏该插件入口 |
| 已取得配置，插件启用 | 渲染插件页面 | 显示对应作用域的入口 |

复用公开配置刷新，页面可见时每 30 秒同步，切回前台立即刷新。API 返回 403 且带 `plugin_disabled` 时重新读取配置，防止操作过程中已停用的入口继续显示。账号切换或会话失效后清理旧状态，在途旧响应不得覆盖新会话。

## 管理开关与插件设置

管理入口为 `/admin/plugins`。仅具有 `plugins.read` 权限的账号能进入，具有 `plugins.update` 权限才可切换开关或保存插件设置。列表展示名称、简介、版本、状态和最近变更时间，没有登记插件时展示空状态；对 `has_settings === true` 的插件在卡片右侧启停开关下方展示「设置」按钮（只读管理员同样可进入查看）。

停用须在确认框说明受影响的入口、尚未结束的任务及已保存数据。每次提交携带页面显示的修订号。成功后更新本会话配置；409 时提示其他管理员已修改，并重读列表。网络错误导致结果不明时，用户应先刷新核实，再决定是否操作。离页、账号切换或权限变化后，过期响应不得触发成功提示或反写开关。

### 插件设置子页与运行时配置

- 路由为 `/admin/plugins/:pluginId/settings`（需 `plugins.read`，懒加载 `AdminPluginSettingsPage`），`AppLayout` 面包屑显示「管理后台 > 功能插件 > 插件设置」并保持侧栏「功能插件」高亮。
- 默认由后端返回的 `groups` / `items` Schema 自动渲染（支持 `integer`/`boolean`/`string`/`select`、来源标签「代码默认 / 已自定义」、当前有效值与默认值对照、单条恢复默认、全部恢复默认、底部保存栏与 `audit.read` 日志跳转）。前端 `FeaturePlugin.settingsComponent` 预留可选懒加载组件覆写口，注册后优先接管表单区域。
- 控制器 `PluginSettingsController` 保持 409 冲突与网络不确定时的草稿保留与保存暂停，离页/切账号/撤权丢弃迟到响应；保存成功后调用 `invalidatePluginSettingsCache(pluginId)` 失效当前会话运行时缓存。
- 前端插件业务通过 `src/plugins/settings.ts` 的 `usePluginSettings(pluginId, defaults)` / `fetchPluginSettings` 消费 `GET /api/v1/plugins/{id}/settings`：立即可用默认值兜底不阻塞渲染，按 `currentRequestGeneration()` 隔离账号切换，并在页面切回前台（`visibilitychange`）静默刷新。

## 回归验证

用测试插件覆盖启停后的入口与直接访问，分别验证作品内、全局和空登记表。管理页与设置页覆盖只读权限、停用确认、分组渲染与四类控件、单条/全部恢复默认、并发冲突（409）保留草稿、自定义 `settingsComponent` 覆写、离页/切账号隔离、运行时缓存失效及空列表/404。浏览器走查使用两个会话验证启停与设置传播，并检查 375px 宽度以及浅色、深色主题。
