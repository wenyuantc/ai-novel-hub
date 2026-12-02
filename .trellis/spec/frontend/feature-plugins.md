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

## 场景：社区插件沙箱、导航与 Host SDK（Slice 4）

### 1. 范围与触发

社区插件为 L2 静态页面，运行时从公开配置取得，不加入内置 `PLUGINS`。通用容器 `src/plugins/CommunityPluginFrame.tsx` 负责加载与逐次写确认，`communityHostSdk.ts` 负责握手、权限预检、作品绑定与 RPC 调度，HTTP 统一经 `src/api/communityPlugins.ts`。后端契约见[功能插件规范](../backend/feature-plugins.md)。

### 2. 路由与公开状态

- `GET /api/v1/auth/config` 的 `community_plugins` 为 `{id,name,description,version,pages,permissions,has_settings}[]`；`pages` 含 `global/project` 数组，每页 `{path,entry,nav?}`。`useAuthStore.communityPlugins` 初始为空，缺字段兼容空数组，与 `pluginConfigReady` 一起控制加载态；沿用可见时 30 秒及切回前台刷新。
- 全局路由 `/features/ext/:pluginId/*`，作品路由 `/projects/:pid/features/ext/:pluginId/*`，均懒加载容器。`withPluginNav` 将公开 `pages` 加 `features/ext/` 前缀合并到桌面／移动端；页路径已含插件 ID。例：`community_sample/project` → `/projects/42/features/ext/community_sample/project`，不能再次拼 ID。
- 仅允许当前作用域在清单中精确声明的页面。`launch` 请求 `{page_path,project_id?}`，返回短期 `launch_url`、权限、版本、外连域名、设置标记及作品能力；全局作品能力为 `null`。停用／卸载显示「插件未启用或不存在」；版本或权限变化后重读配置。

### 3. 协议与安全契约

`iframe` 固定 `sandbox="allow-scripts allow-forms allow-downloads"`，禁止 `allow-same-origin`，并设置 `referrerPolicy="no-referrer"`。插件仅加载 Bundle 相对资源，不持有 Cookie、JWT、供应商凭据，也不直接请求内部业务 API。默认 CSP `connect-src 'none'`；管理界面显示清单外连白名单的具体域名。

消息形状以 `communityHostSdk.ts` 为准：

| 方向／通道 | 消息 |
| --- | --- |
| 插件 → 父窗口，握手 | `{type:'ainovel:ready'}` |
| 宿主 → iframe 窗口，转交 `ports[0]` | `{type:'ainovel:init',context}` |
| 宿主 → 专属端口，切换主题 | `{type:'ainovel:theme',theme}` |
| 插件 → 专属端口，调用 | `{type:'ainovel:rpc',id,method,params}` |
| 宿主 → 专属端口，成功 | `{type:'ainovel:rpc_result',id,ok:true,result}` |
| 宿主 → 专属端口，失败 | `{type:'ainovel:rpc_result',id,ok:false,error:{code,message}}` |

宿主只接收 `event.source === iframe.contentWindow` 的 ready，创建一次 `MessageChannel`；插件只接受 `event.source === window.parent`、协议版本 1 的 init 及随附端口。匿名源只能用 `'*'` 完成端口转交，信任锚点是已持有窗口及私有端口，不能用 `event.origin === 'null'` 代替窗口身份检查。握手后 RPC 与主题通知只走端口。

`context` 精确为 `{protocolVersion:1,pluginId,version,scope,projectId,pagePath,permissions,capabilities,theme}`；`scope='global'|'project'`，全局 `projectId=null`，作品能力 `{can_read,can_edit_content,can_use_ai}`。公开设置通过 `settings.get` 按需获取，不在 init 中附带。`theme={mode:'light'|'dark',token}`，token 提供 `colorPrimary/colorBgContainer/colorBgLayout/colorText/colorTextSecondary/colorBorder/colorError/colorWarning/colorSuccess/borderRadius/fontSize/fontFamily`；示例 CSS 使用这些 token，并在 `ainovel:theme` 到达时更新，不能写死浅色块。

RPC 方法与权限：

| method | params 与权限 |
| --- | --- |
| `context.get` | `{}`；无需额外权限，返回当前上下文 |
| `settings.get` | `{}`；`settings:read`，返回 `{plugin_id,revision,values}` 中公开字段 |
| `kv.list/get/set/delete` | `{scope?,key?,value?}`；读为 `kv:read`，写删为 `kv:write`；默认作品页用 project，全局页用 user；set 必须提供 value，允许 null |
| `host.read` | `{action,params?}`；`project.get` → `project:read`；`chapters.list/get` → `chapters:read`；`characters/world/outlines/organizations/relationships.list` → 对应 `*:read` |
| `host.write` | `{action,params?}`；`chapters/characters/world.create/update` → 对应 `*:write`；每次都由宿主确认 |
| `ai.complete` | `{messages,ai_config_id?,temperature?,max_tokens?}`；`ai:invoke`；作品内还需 `can_use_ai`，服务端最终校验 |

`id` 是字符串或安全整数；params 必须是纯 JSON 对象，拒绝循环、Map、非有限数字及超过 64 层嵌套。领域读写只用于作品页，项目 ID 由宿主注入，拒绝顶层或内层携带其他 `project_id/projectId`；user KV 仍绑定当前账号。读取／更新章节用 `params.chapter_id`，更新角色／世界观用 `params.id`。章节写例：

```js
// sdk 为参考样例的 window.aiNovel；动作不是 RPC method。
await sdk.rpc('host.write', {
  action: 'chapters.update',
  params: { chapter_id: chapter.id, expected_content_revision: chapter.content_revision, content: draft },
})
```

宿主将写请求排队，确认框展示插件、动作、作品、目标 ID／标题、拟写字段与有界正文预览／字数，默认聚焦取消。仅确认后调用 `/host/write`，拒绝回 `user_rejected`。弹窗和实际 HTTP 各用快照，避免确认期间请求被修改。AI 可由宿主栏选择本人已配置文本模型，或参数指定 `ai_config_id`；消息 1–20 条、总字符不超过 48000、temperature 0–2、max_tokens 1–8192，服务端另检查模型上下文与配额。

账号／请求代次、插件版本权限变化或离页时关闭端口、中止在途 HTTP、销毁确认框，旧结果不能写入新会话。收到 403 `plugin_disabled` 后断开并刷新公开配置；主题推送更新上下文，后续 `context.get` 也应返回新主题。

### 4. 校验与错误矩阵

| 条件 | 结果 |
| --- | --- |
| 错误窗口的 ready、重复握手或重复活动请求 ID | 忽略，不创建额外通道或重复写入 |
| 未知方法／非法参数 | `method_not_found`／`invalid_params` |
| 缺清单权限、全局调用作品读写或指定其他作品 | `plugin_permission_denied`，不请求后端 |
| 用户取消写确认 | `user_rejected`，不写入 |
| 章节旧修订号 | 后端 409，插件应重新读取后由用户重新确认 |
| 宿主失败 | 有业务 code 则透传，否则 `host_request_failed`，不暴露内部异常 |
| 停用、离页、切账号 | 端口／请求关闭；插件客户端须让超时请求可恢复，不无限等待 |

### 5. 正常、基本与异常示例

正常：读取章节 → 编辑草稿 → 携当前 `content_revision` 发 `host.write` → 用户确认 → 返回更新结果。基本：全局页只使用 user KV／AI／公开设置。异常：作品插件伪造另一本书 ID，即使拥有 `chapters:write` 也应在前后端分别拒绝。

### 6. 必需验证

`communityHostSdk.test.ts` 覆盖专属端口、读写权限、确认拒绝、JSON 校验、作品绑定、AI 参数、主题与代次失效；`registry.test.ts` 覆盖两作用域导航及图标；`communityPluginSample.test.ts` 读取真实客户端 SDK 并与生产 Host Bridge 联测。`noHardcodedColors.test.ts`、tsc、lint、前端全量 vitest 与 build 必须通过。

### 7. 易错与正确方式

错误：把 `chapters.update` 当 method，直接 fetch 内部 API，或打开 `allow-same-origin`。正确：`method='host.write'`、`params.action='chapters.update'`，经专属端口和宿主逐次确认，再由后端独立授权与保存旧稿。

## 社区插件与 GitHub 市场管理（Slice 5）

- `/admin/plugins` 默认「内置插件」，另有「社区插件」「GitHub 源与市场」。子组件位于 `components/adminPlugins/`，`communityAdminController` 与 `useCommunityAdmin` 管理请求代次、写入忙碌态与刷新。查看需 `plugins.read`，写入需 `plugins.update`；只读管理员可以查看插件设置。
- 已安装社区插件展示名称、版本、Repo／Ref、权限、外连域名警示、启停、更新、设置与卸载。直装输入 GitHub `owner/repo` 或仓库 HTTPS URL，另填 Ref 与可选 Token；「安装后启用」默认关闭。更新可按源或指定 Ref。卸载确认的「彻底清除 KV 与设置」默认不勾选。
- GitHub 源支持新增／编辑／删除、启停、手动同步，市场支持关键词／标签筛选、安装状态、权限清单确认与安装／更新。Token 永不回显，只提供保持／替换／清空，省略表示保持，`null` 或空串清空。源删除后已安装插件保留。
- 已有记录的写请求携当前 `revision`；409 后重读并提示，结果不明的网络失败暂停继续写入，先刷新核实。切账号、离页或权限变化后，迟到响应和通知均丢弃。布局使用主题 token 与 `minWidth:0`／换行，375px 不应出现页面横向溢出；源码适配不代表已做浏览器验证。
- 社区设置页沿用 `/admin/plugins/:pluginId/settings` 的后端 Schema 渲染，未登记内置 `settingsComponent` 时自然回退；保留原内置插件控制器与测试。回归见 `communityAdmin.test.ts`、`communityAdminUI.test.ts`、`AdminPluginsPage.test.ts`、`AdminPluginSettingsPage.test.ts`。

## 开发者指南与参考样例（Slice 6）

公开 `/developers` 同时介绍开放 API、内置插件接入与社区插件／GitHub 源发布。`components/developerDocs/` 的文档数据沿用类型约束与分组锚点；`pluginContent.ts` 的 `BACKEND_MANIFEST_FIELDS`、`REFERENCED_PATHS`、`DRAMA_WALKTHROUGH_FILES` 标记和两个 `satisfies Record<keyof ..., ManifestFieldDoc>` 不能删除或弱化。新增仓库路径必须存在并纳入一致性门禁。

社区作者从 `docs/examples/community-plugin-sample/` 复制真实样例，发布清单、入口、SDK、app.js；ZIP 根或单层顶目录包含清单，独立仓库根可直接安装。本仓库中的多层 docs 目录本身不能作为单仓库安装目标。索引的 Repo／Ref／资产名需替换为作者实际发布值，可附归档 SHA-256。示例与文档必须跟随宿主协议维护，不再发明第二套事件名或扁平 init。
