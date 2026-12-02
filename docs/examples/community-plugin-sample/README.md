# 社区插件参考示例

这是可直接打包的 L2 纯前端插件。`plugin.json` 声明全局页和作品页，共用 `index.html`，无构建步骤、无外部依赖。页面演示读取作品和章节、用户/作品隔离的 KV、公开动态设置、需宿主确认的章节修改以及宿主 AI 代调用。

## 发布到自己的 GitHub 仓库

1. 将本目录的文件复制到独立仓库根目录。将 `plugin.json.homepage` 和 `registry.json.plugins[0].repo` 中的 `your-account/ainovel-community-sample` 换成自己的 GitHub 仓库。该地址只是格式合法的占位符，示例本身未在该地址发布。
2. 首次开发可保留 `community_sample`；发布自己的插件时应同时修改清单、两条页面路径和索引中的 `id`，避免与其他安装包冲突。版本、权限、索引条目的 `version/ref/asset_name` 应与实际发布保持一致。
3. 从插件目录运行下面的命令，生成 ZIP 后上传到 GitHub Release `v1.0.0`，资产名应与索引一致：

   ```bash
   zip community-sample-1.0.0.zip plugin.json index.html ainovel-sdk.js app.js README.md registry.json
   shasum -a 256 community-sample-1.0.0.zip
   ```

   可将输出的 64 位十六进制哈希写入市场索引的可选 `sha256` 字段。哈希属于下载的整个 ZIP，修改 ZIP 后必须重新计算。不要将真实 Token、模型密钥或其他秘密放入包内。

ZIP 必须在根目录或单层顶目录包含 `plugin.json` 和入口页；不能直接打包整个 aiNovel 仓库后期望安装器发现深层的 `docs/examples/`。同样，仓库源码归档安装需要把插件放在独立仓库根目录；先构建的项目应上传合规布局的 Release ZIP。压缩包不超过 20MB、解压不超过 50MB、条目不超过 500，禁止符号链接与危险路径。

## 安装到 aiNovel

- **仓库直装**：具有 `plugins.update` 的管理员进入「管理后台 → 功能插件 → 社区插件 → 从 GitHub 仓库安装」，填写实际 `owner/repo` 或 `https://github.com/owner/repo`，可选填写 `v1.0.0`。宿主优先获取 Release ZIP，否则回退到仓库归档。界面接收仓库身份及独立 Ref 字段，不直接粘贴 Release 下载 URL，也没有本地 ZIP 上传入口。
- **源索引安装**：把修改后的 `registry.json` 放到 GitHub 源仓库（可与插件仓库相同），进入「GitHub 源与市场」新增源，填写仓库、分支和索引路径，保存后同步，在市场目录安装本插件。发布时 `ref` 对应 Release Tag，`asset_name` 对应 ZIP 资产名。
- 安装默认停用，可在安装时选择立即启用，或安装后打开启停开关。启用后，作者在全局与作品导航的「社区扩展」分组中进入「插件示例」。其他会话下次配置刷新后可见（页面可见时每 30 秒刷新，切回前台立即刷新）。
- 插件参数在「插件设置」中修改；本例的 `target_words` 是公开字段，只演示读取，不会自动修改章节。

## 演示操作

作品页点击「读取作品与章节」，选择一章后修改正文，再点「请求更新章节」。宿主会显示修改摘要，拒绝返回 `user_rejected`，确认才写入；请求携带 `expected_content_revision`，旧修订号会冲突，应重新读取后人工合并。更新正文前宿主自动保留历史版本。作品查看者不能修改正文或作品 KV。

便笺通过 `kv.set/get` 存为 `{text: ...}`。全局页仅使用当前用户范围；作品页可切换作品/用户范围。作品 KV 会进入单书备份，用户 KV 绑定当前登录账号。KV 单值不超过 64KB，每插件每个作用域目标不超过 200 键/2MB。首次读取不存在的便笺会返回宿主错误，先保存即可。

AI 只发送提示词框中的文本，仅在点击「生成建议」时调用；不会自动发送读取到的章节。使用宿主栏选择的文本模型或用户默认配置，并受作品 `ai.use`、平台配额与预算控制，计入 `community_plugin.ai` 用量。AI 输出只展示，写入正文仍需显式操作及宿主确认。

## SDK 与主题

先加载 `ainovel-sdk.js`，再加载 `app.js`。SDK 在 `window.aiNovel` 提供：

```javascript
void (async () => {
  const context = await aiNovel.ready
  if (context.scope === 'project') {
    const chapters = await aiNovel.rpc('host.read', { action: 'chapters.list' })
  }
  const stop = aiNovel.onTheme(({ mode, token }) => {
    document.documentElement.style.colorScheme = mode
    document.body.style.color = token.colorText
    document.body.style.background = token.colorBgContainer
  })
  // 不再使用时：stop(); aiNovel.dispose()
})()
```

握手为插件向父窗口发送 `{type:'ainovel:ready'}`，宿主返回 `{type:'ainovel:init',context}` 并转交 `MessagePort`，`context.protocolVersion` 为 `1`。SDK 校验父窗口身份；后续 `{type:'ainovel:rpc',id,method,params}`、`ainovel:rpc_result` 和 `{type:'ainovel:theme',theme}` 均走专属端口。成功响应使用 `result`，失败响应使用 `{error:{code,message}}`，SDK 将其转为带 `code` 的 Error。公开设置不在初始化上下文中，使用 `rpc('settings.get')` 按需读取。`context` 包含 `pluginId/version/scope/projectId/pagePath/permissions/capabilities/theme`；`context.get` 可获取宿主当前上下文。

SDK 连接等待 10 秒、单次请求等待 180 秒；超时不证明写入失败，必须先重新读取状态，禁止自动重试写操作。宿主离页、切账号或插件停用后会断开通道；重新进入插件可建立新连接。客户端离页时自动关闭端口并拒绝在途请求。

主题使用宿主实际下发的 AntD token（`colorText/colorTextSecondary/colorBgLayout/colorBgContainer/colorBorder/colorPrimary/colorError`、字号、字体及圆角）。本例同时响应初始主题与端口主题更新，不硬编码颜色。宿主 iframe 禁止 `allow-same-origin`，插件不能读取父页面 DOM、Cookie/JWT 或主站存储；`csp_connect_src: []` 禁止直接联网，数据和 AI 必须使用 Host RPC。不要通过放宽沙箱、读取密钥或直接请求主站 API 绕过这些边界。L3 远程后端暂未开放，`remote` 必须为 `null`。

框架协议以 `frontend/src/plugins/communityHostSdk.ts` 为准；`backend/tests/test_community_plugin_sample.py` 会将本目录真实文件打包，并验证源/仓库安装、启用、两类页面 launch 及匿名 Bundle 加载；`frontend/src/plugins/communityPluginSample.test.ts` 使用真实客户端和宿主 MessageChannel 检查协议一致性。
