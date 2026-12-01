import CodeBlock from './CodeBlock'
import { EXTENSION_POINTS, PLUGIN_SETTINGS_CLIENT_EXAMPLE, PLUGIN_SETTINGS_SCHEMA_EXAMPLE, SCOPE_OUT_EXAMPLE, UPLOAD_LIMIT_EXAMPLE } from './pluginContent'

/** 详细说明接口、上传限流、后台任务、智能体工具、前端页面与数据备份/媒体接入点。 */
export default function PluginExtensionPoints() {
  return (
    <>
      <section id="plugin-api" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-api-title">
        <p className="developer-section-number">04 / 接口与限流</p>
        <h2 id="developer-plugin-api-title">后端接口与上传限制</h2>
        <p>插件能够扩展的全部系统接入点及对应守卫如下：</p>
        <div className="developer-table-scroll" tabIndex={0} role="region" aria-label="插件接入点总览表，可横向滚动">
          <table className="developer-plugin-table">
            <thead>
              <tr>
                <th scope="col">能力</th>
                <th scope="col">声明方式</th>
                <th scope="col">所在位置</th>
                <th scope="col">框架门禁与责任边界</th>
              </tr>
            </thead>
            <tbody>
              {EXTENSION_POINTS.map((row) => (
                <tr key={row.capability}>
                  <td><strong>{row.capability}</strong></td>
                  <td><code>{row.contract}</code></td>
                  <td><code>{row.location}</code></td>
                  <td>{row.gate}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <h3>路由挂载与启用态门禁</h3>
        <ul className="developer-bullets">
          <li>路由统一使用 FastAPI 的 <code>APIRouter(prefix=&quot;/plugins/&lt;id&gt;&quot;)</code> 声明；只支持标准 <code>APIRoute</code>，不支持绕过 FastAPI 依赖注入的纯 Starlette 路由。</li>
          <li><code>backend/app/main.py</code> 在挂载时统一加上 <code>prefix=&quot;/api/v1&quot;</code> 与 <code>dependencies=[Depends(require_plugin(manifest.id))]</code>（因此外部完整地址为 <code>/api/v1/plugins/&lt;id&gt;/...</code>）。</li>
          <li>插件停用时，框架直接返回 HTTP <code>403</code> 与 <code>{'{"code": "plugin_disabled", "plugin": "<id>", "detail": "功能插件未启用"}'}</code>。</li>
          <li><code>require_plugin</code> 只检查全站开关；登录态（<code>CurrentUser</code> / <code>EditorUser</code>）、作品读取或编辑能力（<code>project_access.require_project</code>）以及资源归属校验仍由插件接口自己负责。</li>
        </ul>

        <h3>解析前上传体积限制（<code>upload_limits</code>）</h3>
        <p>
          对于包含文件上传的接口，不能仅在路由里读取后判断大小（Starlette 解析 multipart 时会先写入临时文件）。
          在清单的 <code>upload_limits</code> 中声明四元组 <code>(method, path_template, max_bytes, detail)</code>，框架会在 <code>backend/app/core/upload_limit.py</code> 的 <code>UploadLimitMiddleware</code> 合并规则并在解析请求体前拦截超限请求，直接返回 HTTP <code>400</code> 与中文 <code>detail</code>。
        </p>
        <p>
          路径模板必须以 <code>/plugins/&lt;id&gt;/</code> 开头，只允许普通路径段与 <code>{'{param_name}'}</code>（小写字母/数字/下划线）单段占位符，不允许正则分支。
        </p>
        <CodeBlock label="Python · 声明上传体积上限" code={UPLOAD_LIMIT_EXAMPLE} />

        <h3>声明插件设置（<code>settings_schema</code>）</h3>
        <p>
          在 <code>PluginManifest.settings_schema</code> 提供 <code>PluginSettingsSchema</code>，由 <code>groups</code> 定义分组、<code>fields</code> 定义字段，
          可选 <code>validator</code> 校验字段间关系。字段包含 <code>key</code>、<code>group</code>、<code>label</code>、<code>description</code>、<code>value_type</code> 与 <code>default</code>。
          框架启动时会检查键名、分组归属、默认值及约束是否合法。
        </p>
        <ul className="developer-bullets">
          <li><code>integer</code> 声明 <code>min_value</code> / <code>max_value</code>，可用 <code>unit</code> 标注单位；<code>boolean</code> 使用布尔默认值。</li>
          <li><code>string</code> 可声明 <code>max_length</code>；<code>select</code> 必须提供由 <code>PluginSettingOption(value, label)</code> 组成的 <code>options</code>，默认值须在选项中。</li>
          <li><code>public=True</code> 允许向已登录用户下发该字段；设为 <code>False</code> 的字段只供管理端及后端内部读取。插件设置用于业务参数，不应保存密码或接口密钥。</li>
          <li>后端业务通过 <code>await get_values(db, plugin_id)</code> 获取合并代码默认值后的配置；静态请求护栏和离线备份使用安全封顶，运行时业务判断使用当前配置。</li>
        </ul>
        <CodeBlock label="Python · 声明设置并读取生效值" code={PLUGIN_SETTINGS_SCHEMA_EXAMPLE} />

        <h3>框架开放的设置接口</h3>
        <ul className="developer-bullets">
          <li><code>{'GET /api/v1/admin/plugins/{plugin_id}/settings'}</code> 需 <code>plugins.read</code>，返回 <code>plugin_id</code>、<code>plugin_name</code>、<code>plugin_version</code>、<code>revision</code>、<code>updated_at</code>、<code>groups</code> 与 <code>items</code>；每项含 <code>value</code>、<code>default_value</code>、<code>overridden</code> 及完整字段约束。</li>
          <li><code>{'PATCH /api/v1/admin/plugins/{plugin_id}/settings'}</code> 需 <code>plugins.update</code>，请求体为 <code>{'{revision, changes: {key: value}}'}</code>，<code>null</code> 表示恢复代码默认值；同事务校验版本、字段和跨字段约束并记录 <code>feature_plugin.settings_update</code> 审计。</li>
          <li><code>{'GET /api/v1/plugins/{plugin_id}/settings'}</code> 需已登录且插件已启用，返回 <code>{'{plugin_id, revision, values}'}</code>，只包含 <code>public=True</code> 的字段；插件停用返回 <code>403 plugin_disabled</code>，不存在返回 <code>404</code>。</li>
          <li>设置响应统一使用 <code>Cache-Control: no-store</code>；插件不得自行注册 <code>{'/plugins/{id}/settings'}</code> 与框架接口冲突。未声明设置的插件管理设置接口返回 <code>404 plugin_settings_not_supported</code>，运行时读取在插件已启用时返回空 <code>values</code>。</li>
        </ul>
      </section>

      <section id="plugin-tasks" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-tasks-title">
        <p className="developer-section-number">05 / 任务与智能体</p>
        <h2 id="developer-plugin-tasks-title">后台任务与智能体工具</h2>
        <h3>后台任务处理器（<code>TaskHandler</code>）</h3>
        <p>
          后台任务在 <code>backend/app/services/task_engine/registry.py</code> 定义 <code>TaskHandler</code> 协议。
          插件在清单 <code>task_handlers</code> 登记处理器，任务类型必须形如 <code>&lt;id&gt;.&lt;action&gt;</code>（总长不超过 32 字符）。
        </p>
        <ul className="developer-bullets">
          <li><strong>必选方法：</strong><code>validate_and_claim</code>、<code>build_job</code>、<code>run</code>、<code>progress</code>、<code>on_abort</code>。</li>
          <li><strong>四重启用检查：</strong><code>backend/app/services/task_service.py</code> 在任务新建受理与重试（<code>create_task</code>）、待审核继续（<code>resume_task</code>）处调用 <code>require_kind_enabled</code>；<code>backend/app/services/task_engine/engine.py</code> 在工作协程领取排队任务前再次核对数据库中的启用状态，发现已停用则直接登记取消而不启动执行。</li>
          <li><strong>作用域投影（<code>scope_out</code>）：</strong>处理器可实现 <code>scope_out(task) -&gt; dict[str, int] | None</code>，由 <code>PluginRegistry.task_scope</code> 校验（1–16 项、键匹配 <code>{'[a-z][a-z0-9_]{0,62}_id'}</code>、值为有界正整数）后填充通用字段 <code>TaskOut.plugin_scope</code>，避免核心模型耦合插件专有字段。</li>
          <li><strong>进阶任务能力：</strong>涉及协作者与 AI 模型绑定时使用 <code>admission_preflight_aware = True</code>、<code>execution_identity_aware = True</code>、<code>collaboration_execution_ready = True</code> 与 <code>atomic_finalization = True</code>；不调用 AI 模型的本地导出/合成任务可使用 <code>non_ai_admission = True</code>；占位记录与失败清理可用 <code>bind_queued</code> / <code>finalize_failure</code>。</li>
        </ul>
        <CodeBlock label="Python · 通过 scope_out 投影公开任务作用域" code={SCOPE_OUT_EXAMPLE} />

        <h3>项目智能体工具（<code>agent_tools</code>）</h3>
        <p>
          插件可通过 <code>PluginManifest.agent_tools</code> 向项目智能体提供白名单 <code>Tool</code> 实例。
          每个工具的 <code>name</code> 必须以 <code>&lt;id&gt;_</code> 开头且在全应用内唯一。
          <code>backend/app/services/agent/tools/__init__.py</code> 的 <code>list_tools_for_db</code> 与 <code>get_tool_for_db</code> 仅在插件启用时暴露这些工具，停用后彻底隐藏并拒绝解析。
          工具自身的预览与执行回调仍须校验当前插件启用态与 <code>ctx.project_id</code> 归属，防止跨作品越权。
        </p>
      </section>

      <section id="plugin-frontend" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-frontend-title">
        <p className="developer-section-number">06 / 前端接入</p>
        <h2 id="developer-plugin-frontend-title">页面、导航与状态同步</h2>
        <ul className="developer-bullets">
          <li>
            <strong>作用域与路由地址：</strong><code>project</code> 页面挂载于 <code>/projects/:pid/features/&lt;path&gt;</code>，
            <code>global</code> 页面挂载于 <code>/features/&lt;path&gt;</code>。<code>features/</code> 前缀保证插件标识即使与核心路径同名（如 <code>overview</code>）也不会冲突。
          </li>
          <li>
            <strong>按需加载与启用守卫：</strong><code>frontend/src/plugins/registry.tsx</code> 使用 <code>React.lazy(load)</code> 包装在 <code>RequirePlugin</code> 内。
            首次配置尚未就绪时显示读取中提示；插件停用时直接展示「该功能插件未启用，请联系管理员。」且<strong>不会触发页面 chunk 下载</strong>。
          </li>
          <li>
            <strong>导航合并：</strong><code>StudioNavigation.tsx</code> 通过 <code>withPluginNav</code> 按 <code>enabledPlugins</code> 过滤并合并导航项（桌面端与移动端共用同一结果）。
            若 <code>nav.group</code> 匹配已有分组（如「作品」），将追加到该分组；否则创建新分组（如短剧的「改编」）。
          </li>
          <li>
            <strong>任务中心元数据：</strong><code>frontend/src/api/tasks.ts</code> 通过 <code>pluginTaskInfo(kind)</code> 读取插件声明的 <code>tasks</code> 映射，用于展示中文任务名及判定协作者是否可订阅该任务类型的 SSE 流（<code>collaboratorStream</code>）。
          </li>
          <li>
            <strong>配置刷新与状态失效：</strong>公开接口 <code>GET /api/v1/auth/config</code> 下发 <code>enabled_plugins</code>（<code>no-store</code>）；前端 <code>useAuthStore</code> 经 <code>PublicConfigController</code> 在页面可见时每 30 秒同步、切回前台立即同步；<code>frontend/src/api/client.ts</code> 收到 <code>403</code> 且 <code>code === &#39;plugin_disabled&#39;</code> 时也会主动刷新配置；账号切换或登出时会清空旧状态。
          </li>
        </ul>
        <h3>后台独立设置页与自定义覆写</h3>
        <p>
          管理列表通过 <code>has_settings</code> 决定是否展示开关下方的「设置」按钮，进入 <code>/admin/plugins/:pluginId/settings</code>。
          默认表单按后端 <code>groups</code> 分组，渲染四类字段，显示代码默认值、有效值与覆盖来源，支持单条或全部恢复默认、保存、放弃修改和操作日志入口。
          仅有 <code>plugins.read</code> 的管理员可完整查看，编辑和保存另需 <code>plugins.update</code>；插件停用时仍可预先配置。
        </p>
        <p>
          需要专门布局时，在前端清单提供 <code>settingsComponent</code> 懒加载函数，页面会优先渲染该组件。
          默认导出组件接收 <code>PluginSettingsViewProps</code>：<code>pluginId</code>、<code>writable</code>、<code>data</code>、<code>state</code>、<code>controller</code>。
          使用控制器的 <code>edit</code>、<code>restore</code>、<code>restoreAll</code>、<code>refresh</code>、<code>reload</code>、<code>discard</code> 与 <code>save</code> 管理草稿，遵守只读和保存暂停状态。
          保存成功由公共控制器调用 <code>invalidatePluginSettingsCache(pluginId)</code>，使当前会话运行界面重新读取设置。
        </p>
        <h3>运行时设置读取</h3>
        <p>
          <code>frontend/src/plugins/settings.ts</code> 提供 <code>fetchPluginSettings</code>、<code>usePluginSettings</code> 和 <code>invalidatePluginSettingsCache</code>。
          插件提供稳定的代码默认值对象，读取未完成或失败时立即回退默认值，不阻塞页面；切回前台静默刷新。
          缓存按 <code>currentRequestGeneration()</code> 隔离，切账号、退出或失效后旧请求不得回填新会话。
        </p>
        <CodeBlock label="TypeScript · 消费设置与可选的后台组件" code={PLUGIN_SETTINGS_CLIENT_EXAMPLE} />
      </section>

      <section id="plugin-data" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-data-title">
        <p className="developer-section-number">07 / 数据与存储</p>
        <h2 id="developer-plugin-data-title">数据表、备份与媒体存储</h2>
        <h3>数据库表与 Alembic 迁移</h3>
        <p>
          插件表名统一以 <code>&lt;id&gt;_</code> 为前缀，迁移文件放在 <code>backend/alembic/versions</code> 线性迁移链中，随核心版本一起升级。
          指向核心表（如 <code>projects</code>、<code>chapters</code>、<code>characters</code>）的外键须明确 <code>ondelete</code> 策略（级联清理或 <code>SET NULL</code> 解除关联），确保作品进入回收站、恢复和彻底删除流程时表现一致。
        </p>

        <h3>作品备份规则强制登记</h3>
        <p>
          <code>backend/tests/test_project_transfer.py</code> 会通过 SQLAlchemy 元数据反射检查所有直接或间接外键指向 <code>projects</code> 的表：
        </p>
        <ul className="developer-bullets">
          <li>与作品相关的可迁移业务表，必须在清单 <code>transfer_rules</code> 中按外键依赖顺序登记 <code>TableRule</code>，并声明全部外键列与 JSON 列的重映射或排除方式。</li>
          <li>运行时状态、个人配置或依赖原实例媒体存储而不适合单书导出的表，必须在 <code>not_exported</code> 写出表名及非空中文原因。</li>
          <li>可选实现 <code>transfer_snapshot</code>（导出前后一致性检查）、<code>transfer_validator</code>（导入结构与跨行引用校验）和 <code>transfer_notice</code>（导出弹窗向用户展示排除项提示）。</li>
        </ul>

        <h3>媒体存储接入</h3>
        <p>
          图片、音频、视频及缩略图等大文件不要直接写入零散目录或数据库大字段，而应调用 <code>backend/app/media/service.py</code> 的 <code>store</code>（作品媒体传入 <code>scope=&quot;project&quot;</code>、<code>project_id</code> 与 <code>plugin_id=&quot;&lt;id&gt;&quot;</code>）。
          业务表只保存媒体对象 UUID。读取接口 <code>{'GET /api/v1/media/{object_id}'}</code> 会自动检查作品权限及对应 <code>plugin_id</code> 的启用状态；删除插件父级记录前须先校验无活动任务并调用 <code>backend/app/media/cleanup.py</code> 的 <code>mark_deleted</code> 标记清理。
        </p>
      </section>
    </>
  )
}
