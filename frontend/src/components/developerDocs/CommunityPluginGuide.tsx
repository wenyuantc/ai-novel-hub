import { Link } from 'react-router-dom'
import CodeBlock from './CodeBlock'
import {
  COMMUNITY_MANIFEST_EXAMPLE, COMMUNITY_MANIFEST_FIELDS, COMMUNITY_READ_ACTIONS,
  COMMUNITY_REGISTRY_EXAMPLE, COMMUNITY_RPC_METHODS, COMMUNITY_SDK_EXAMPLE,
  COMMUNITY_VERIFY_COMMANDS, COMMUNITY_WIRE_EXAMPLE, COMMUNITY_WRITE_ACTIONS,
} from './communityPluginContent'

function RpcTable({ label, rows }: {
  label: string
  rows: Readonly<Record<string, { permission: string; params: string; result: string }>>
}) {
  return (
    <div className="developer-table-scroll" tabIndex={0} role="region" aria-label={`${label}，可横向滚动`}>
      <table className="developer-plugin-table">
        <thead><tr><th scope="col">方法或动作</th><th scope="col">清单权限</th><th scope="col">参数</th><th scope="col">结果与边界</th></tr></thead>
        <tbody>{Object.entries(rows).map(([name, row]) => (
          <tr key={name}><td><code>{name}</code></td><td><code>{row.permission}</code></td><td><code>{row.params}</code></td><td>{row.result}</td></tr>
        ))}</tbody>
      </table>
    </div>
  )
}

/** 社区静态包的真实清单、发布方式与沙箱 Host SDK 契约。 */
export default function CommunityPluginGuide() {
  return (
    <>
      <section id="plugin-community" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-community-title">
        <p className="developer-section-number">12 / 社区插件</p>
        <h2 id="developer-plugin-community-title">社区插件开发与 GitHub 源发布指南</h2>
        <p>
          社区插件是一份<strong>运行在 L2 沙箱中的 HTML / CSS / JavaScript 静态包</strong>。管理员从 GitHub 安装并全站启用后，作者即可打开对应页面；无需重启服务或重新编译前端。
          需要数据库表、FastAPI 路由或后台任务的模块，仍按上文的内置功能插件流程开发。
        </p>
        <p>
          从仓库的 <code>docs/examples/community-plugin-sample/</code> 复制完整参考示例：<code>plugin.json</code>、<code>index.html</code>、<code>ainovel-sdk.js</code>、<code>app.js</code>、<code>registry.json</code> 与 <code>README.md</code>。
          示例演示作品与章节读取、用户或作品笔记 KV、公开设置、带宿主确认的正文更新与 AI 文本生成。
        </p>
        <ul className="developer-bullets">
          <li>全局页面由 <code>/features/ext/:pluginId/*</code> 打开，作品页面由 <code>/projects/:pid/features/ext/:pluginId/*</code> 打开；清单路径首段的插件 ID 只写一次。</li>
          <li>导航通过 <code>GET /api/v1/auth/config</code> 的 <code>community_plugins</code> 动态发现，可见时每 30 秒及切回前台刷新。只有打开插件页面才加载静态资源。</li>
          <li>示例页面分别位于 <code>/features/ext/community_sample/global</code> 和 <code>/projects/:pid/features/ext/community_sample/project</code>。全局页面只使用用户 KV、设置与 AI，不访问作品领域。</li>
        </ul>
      </section>

      <section id="plugin-community-manifest" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-community-manifest-title">
        <p className="developer-section-number">13 / 静态包清单</p>
        <h2 id="developer-plugin-community-manifest-title">编写 plugin.json</h2>
        <p>以下示例可通过当前清单解析器。名称、版本、页面路径与索引条目应同步更新；所有远端资源和依赖请构建进包内。</p>
        <CodeBlock label="JSON · 社区插件清单" code={COMMUNITY_MANIFEST_EXAMPLE} />
        <div className="developer-table-scroll" tabIndex={0} role="region" aria-label="社区 plugin.json 字段表，可横向滚动">
          <table className="developer-plugin-table">
            <thead><tr><th scope="col">字段</th><th scope="col">类型</th><th scope="col">要求</th><th scope="col">约束</th></tr></thead>
            <tbody>{Object.entries(COMMUNITY_MANIFEST_FIELDS).map(([key, field]) => (
              <tr key={key}><td><code>{key}</code></td><td><code>{field.type}</code></td><td>{field.required}</td><td>{field.description}</td></tr>
            ))}</tbody>
          </table>
        </div>
        <p>
          <code>pages</code> 每个作用域最多 100 页；<code>nav.icon</code> 支持 <code>appstore / chart / book / bulb / tool / edit / cluster / compass / file / robot</code>，省略时默认 <code>appstore</code>，清单中的未知图标会被拒绝。
          设置由管理员在 <code>/admin/plugins/:pluginId/settings</code> 修改，插件经 <code>settings.get</code> 读取公开值；<code>public: false</code> 不下发，设置也不能用于保存插件可获取的模型密钥。
        </p>
      </section>

      <section id="plugin-community-publish" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-community-publish-title">
        <p className="developer-section-number">14 / GitHub 发布</p>
        <h2 id="developer-plugin-community-publish-title">打包 Release 与维护 registry.json</h2>
        <ol className="developer-bullets">
          <li>将参考示例复制到<strong>独立 GitHub 仓库根目录</strong>，替换 <code>your-account/ainovel-community-sample</code>、作者和主页。示例仓库地址是占位值，没有发布到该地址。</li>
          <li>压缩包根目录或单层顶目录必须含 <code>plugin.json</code> 与入口 HTML。仓库归档也只接受这一层包装；不能直接安装 aiNovel 整仓，也不能把清单藏在多层 <code>docs/examples/</code> 或 <code>dist/</code> 中。</li>
          <li>在示例目录运行 <code>zip community-sample-1.0.0.zip plugin.json index.html ainovel-sdk.js app.js</code>，创建 <code>v1.0.0</code> Release 并上传这个 ZIP。构建依赖应提前打包，不依赖浏览器加载 CDN。</li>
          <li>如需市场源，在源仓库提交下方索引；将 <code>repo</code> 改为实际插件仓库，<code>ref</code> 指定发布 Tag，<code>asset_name</code> 精确匹配 Release 的 ZIP 文件名。更新时同时维护清单与索引版本。</li>
        </ol>
        <CodeBlock label="JSON · GitHub 市场源索引" code={COMMUNITY_REGISTRY_EXAMPLE} />
        <p>
          索引顶层固定 <code>schema_version: 1</code>，包含非空 <code>name</code> 和最多 200 项 <code>plugins</code>。
          每项必填 <code>id/name/version/repo</code>，可选 <code>description/author/ref/asset_name/sha256/permissions/tags</code>；插件 ID、权限、标签不得重复。
          <code>sha256</code> 省略或为 <code>null</code> 表示不固定校验和；发布后可用 <code>shasum -a 256 community-sample-1.0.0.zip</code> 生成包体的真实 64 位十六进制摘要，再写入索引。
        </p>
        <h3>管理员安装与更新</h3>
        <ul className="developer-bullets">
          <li>打开 <Link to="/admin/plugins">功能插件</Link> 的「社区插件」页签，选择「从 GitHub 仓库安装」，输入 <code>owner/repo</code> 或 <code>https://github.com/owner/repo</code>，可选填 Tag 或分支。需要指定 Release 时填仓库和对应 Tag。</li>
          <li>未指定版本时优先最新 Release 的 ZIP；指定 Tag 时优先对应 Release。没有匹配产物时回退仓库源码归档，所以归档本身也必须符合清单目录约束。</li>
          <li>「GitHub 源与市场」页签可新增源：仓库、分支（默认 <code>main</code>）、索引路径（默认 <code>registry.json</code>），保存后主动同步，再从目录安装或更新插件。私有仓库可填写 GitHub Token。</li>
          <li>只有 <code>plugins.update</code> 可安装、同步、修改源、更新、启停、设置或卸载；<code>plugins.read</code> 仅查看。启用后全站生效，作者不能单独按作品启停。管理写入携带当前 <code>revision</code>，409 时刷新核对。</li>
          <li>卸载默认保留 KV 和动态设置，重装同 ID 可恢复；「同时彻底清除该插件的全部 KV 数据与设置」默认不勾选。删除市场源会保留已安装插件。</li>
        </ul>
      </section>

      <section id="plugin-community-sdk" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-community-sdk-title">
        <p className="developer-section-number">15 / Host SDK</p>
        <h2 id="developer-plugin-community-sdk-title">MessageChannel RPC 方法与权限</h2>
        <p>
          参考 SDK 是零依赖普通脚本，导出 <code>window.aiNovel</code>：等待 <code>aiNovel.ready</code> 后调用 <code>aiNovel.rpc(method, params)</code>。
          初始化消息将上下文放在 <code>context</code> 字段中，<code>protocolVersion</code> 固定为 1；<code>settings</code> 不在初始化上下文内，按需调用 <code>settings.get</code>。
        </p>
        <CodeBlock label="JavaScript · 消息协议形状" code={COMMUNITY_WIRE_EXAMPLE} />
        <p>
          请求 <code>id</code> 为字符串或安全整数，同一通道在途 ID 不重复；<code>params</code> 必须为纯 JSON 对象，不能传函数、Map、循环对象或非有限数字。
          RPC 方法是 <code>host.read</code> 或 <code>host.write</code>，章节动作放在 <code>params.action</code>，业务字段放在下一层 <code>params.params</code>；不能把 <code>chapters.list</code> 当作 RPC 方法。
        </p>
        <RpcTable label="Host SDK RPC 方法" rows={COMMUNITY_RPC_METHODS} />
        <h3>host.read 的 action</h3>
        <RpcTable label="Host 读取动作与权限" rows={COMMUNITY_READ_ACTIONS} />
        <h3>host.write 的 action</h3>
        <RpcTable label="Host 写入动作与权限" rows={COMMUNITY_WRITE_ACTIONS} />
        <p>
          正文更新必须提交刚读取的 <code>content_revision</code> 为 <code>expected_content_revision</code>。标题修改还须满足 <code>ManualChapterUpdate</code> 的 <code>expected_title / expected_scene_id / expected_content_revision</code> 基线；
          设定更新沿用 <code>CharacterUpdate</code>、<code>WorldSettingUpdate</code> 的修订与字段校验。冲突时保留草稿并重新读取，不自动覆盖。
        </p>
        <h3>作用域、能力与限额</h3>
        <ul className="developer-bullets">
          <li><code>host.read</code> 还要求当前作品 <code>content.read</code>；<code>host.write</code> 还要求 <code>content.edit</code>。宿主先展示操作、目标和变更摘要，作者确认后才发写请求；后端再次校验权限和修订。</li>
          <li>上下文 <code>capabilities</code> 仅含 <code>can_read / can_edit_content / can_use_ai</code>，供界面禁用相应操作，服务端仍为最终权限边界。全局页 <code>projectId</code> 和 <code>capabilities</code> 为 <code>null</code>。</li>
          <li>宿主固定使用当前作品 ID。插件传入不同的 <code>project_id</code> 或 <code>projectId</code> 会被拒绝；全局页不得指定作品。列表结果直接为数组，不是开放接口的分页包装。</li>
          <li>KV 默认在作品页使用 <code>scope: "project"</code>、全局页使用 <code>scope: "user"</code>；可在作品页显式使用用户 KV。作品 KV 读写分别要求 <code>content.read/content.edit</code>，用户 KV 绑定当前登录者。键名匹配 <code>{'^[A-Za-z0-9_.:-]{1,128}$'}</code>，单值最多 64 KiB，每插件每作用域最多 200 键 / 2 MiB。作品 KV 纳入单书备份，用户 KV 不随作品导出。</li>
          <li>AI 消息 1～20 条，总字符数最多 48000，角色为 <code>system/user/assistant</code>；<code>temperature</code> 范围 0～2，<code>max_tokens</code> 范围 1～8192。作品页还需 <code>ai.use</code>，全局页使用当前用户文本模型。可传自己的 <code>ai_config_id</code>，省略则使用宿主栏选择或默认模型；用量以 <code>community_plugin.ai</code> 记账并受配额、预算限制，凭据不交给插件。</li>
        </ul>
        <CodeBlock label="JavaScript · 参考 SDK 调用" code={COMMUNITY_SDK_EXAMPLE} />
        <p>
          <code>aiNovel.onTheme(callback)</code> 立即提供当前主题并订阅更新，返回解除函数；<code>aiNovel.dispose()</code> 关闭端口并拒绝尚未完成的调用。
          <code>theme.mode</code> 为 <code>light/dark</code>，token 包括 <code>colorPrimary / colorBgContainer / colorBgLayout / colorText / colorTextSecondary / colorBorder / colorError / colorWarning / colorSuccess / borderRadius / fontSize / fontFamily</code>。
          使用 token 更新 CSS 变量和 <code>color-scheme</code>，颜色不要写死。切账号、离页或插件被停用后宿主会中断会话，应重新进入页面建立通道。
        </p>
        <p>
          失败响应固定为 <code>{'{type: "ainovel:rpc_result", id, ok: false, error: {code, message}}'}</code>。
          常见 code：<code>invalid_params</code>、<code>method_not_found</code>、<code>plugin_permission_denied</code>、<code>user_rejected</code>、<code>host_request_failed</code>、<code>plugin_disabled</code>；其他后端业务错误保留其 code。向用户展示 message，拒绝写入应作为正常取消处理。
          参考 SDK 在握手 10 秒或单次 RPC 180 秒后超时；<code>request_timeout</code> 不代表写入失败，必须先读取宿主状态再决定是否重试，不能自动重复写入。
        </p>
      </section>

      <section id="plugin-community-safety" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-community-safety-title">
        <p className="developer-section-number">16 / 安全与验证</p>
        <h2 id="developer-plugin-community-safety-title">社区插件的安全红线与回归门禁</h2>
        <ul className="developer-bullets">
          <li>沙箱固定 <code>{'<iframe sandbox="allow-scripts allow-forms allow-downloads">'}</code>，严禁添加 <code>allow-same-origin</code>。插件运行在不透明的 <code>null</code> 源中，不读取父窗口 DOM、Cookie、JWT 或主站 localStorage，也不直接调用主站 API。</li>
          <li>插件必须校验初始化消息来自 <code>parent</code>，宿主必须校验 ready 来自当前 iframe 窗口。因沙箱源为 null，握手使用 <code>targetOrigin: "*"</code>，信任凭据是窗口身份与转移的专属端口；不能仅按 origin 信任窗口，也不能通过公共 window 消息处理 RPC。</li>
          <li>静态资源由 <code>/api/v1/community-plugins/bundle/{'{token}'}/...</code> 短期 HMAC 签名地址加载，令牌有效 30 分钟；停用、卸载或更新版本后实时校验失效。匿名静态包单独允许 <code>Access-Control-Allow-Origin: *</code> 且不允许 credentials，不能把这一策略扩展到登录 API。</li>
          <li>CSP 默认 <code>connect-src 'none'</code>，并包含 <code>frame-ancestors 'self'</code>、<code>object-src 'none'</code>、<code>base-uri 'none'</code> 与 <code>form-action 'none'</code>。外连白名单只用于明确需要联网的插件；管理员会看到域名提示，发布者应说明出站数据用途，不自动上传正文。</li>
          <li>安装仅访问 GitHub 官方白名单：<code>github.com / api.github.com / raw.githubusercontent.com / codeload.github.com / objects.githubusercontent.com / release-assets.githubusercontent.com</code>。每跳重定向检查 SSRF，跨主机移除 Authorization。Token 仅由管理员配置并由服务端 Fernet 加密；插件包、索引、错误和日志不得含真实 Token。</li>
          <li>ZIP 最多 20 MiB，解压累计最多 50 MiB、500 个条目；拒绝绝对路径、路径穿越、反斜杠、符号链接等。产物原子发布到共享 <code>MEDIA_DIR/community_plugins/</code>，多实例需共享数据库和目录。</li>
          <li>L2 插件不能执行 Python、注册 TaskHandler、挂载 FastAPI 路由、修改 Alembic 迁移或使用 L3 远端后端；不能绕过宿主写确认，不能索取作者模型密钥。</li>
        </ul>
        <CodeBlock label="Shell · 社区插件质量门禁" code={COMMUNITY_VERIFY_COMMANDS} />
        <p className="developer-note">
          <code>backend/tests/test_plugin_docs_consistency.py</code> 校验清单字段、可解析 JSON 示例、SDK 方法与权限表、引用路径和原短剧走读；
          <code>backend/tests/test_community_plugin_sample.py</code> 对真实示例打包并执行安装、启用、launch 与 bundle 加载，防止参考示例脱离生产契约。
        </p>
      </section>
    </>
  )
}
