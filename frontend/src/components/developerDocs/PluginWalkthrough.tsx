import CodeBlock from './CodeBlock'
import {
  DRAMA_WALKTHROUGH_FILES,
  QUICKSTART_BACKEND_API_CODE,
  QUICKSTART_BACKEND_BUILTINS_CODE,
  QUICKSTART_BACKEND_MANIFEST_CODE,
  QUICKSTART_FRONTEND_CATALOG_CODE,
  QUICKSTART_FRONTEND_INDEX_CODE,
  QUICKSTART_FRONTEND_PAGE_CODE,
  VERIFY_COMMANDS,
} from './pluginContent'

/** 提供可直接照做的最小插件教程，并以短剧插件作为完整工程走读。 */
export default function PluginWalkthrough() {
  return (
    <>
      <section id="plugin-quickstart" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-quickstart-title">
        <p className="developer-section-number">09 / 最小示例</p>
        <h2 id="developer-plugin-quickstart-title">最小示例</h2>
        <p>
          下面从零新建一个标识为 <code>hello</code> 的最小插件：只包含 1 个带作品读权限校验的 <code>GET</code> 接口和 1 个作品内懒加载页面。按顺序完成以下 5 步即可在管理后台看到并启用它。
        </p>

        <ol className="developer-steps">
          <li>
            <h3>创建后端插件目录与路由（<code>backend/app/plugins/hello/</code>）</h3>
            <p>
              新建空文件 <code>backend/app/plugins/hello/__init__.py</code>，并新建 <code>backend/app/plugins/hello/api.py</code>。
              路由前缀必须为 <code>/plugins/hello</code>，且显式调用 <code>project_access.require_project</code> 做作品鉴权。
            </p>
            <CodeBlock label="Python · backend/app/plugins/hello/api.py" code={QUICKSTART_BACKEND_API_CODE} />
          </li>

          <li>
            <h3>声明后端清单并登记到 <code>REGISTERED</code></h3>
            <p>
              新建 <code>backend/app/plugins/hello/manifest.py</code> 导出 <code>MANIFEST</code>，然后在 <code>backend/app/plugins/builtins.py</code> 把它加入 <code>REGISTERED</code>。
            </p>
            <CodeBlock label="Python · backend/app/plugins/hello/manifest.py" code={QUICKSTART_BACKEND_MANIFEST_CODE} />
            <CodeBlock label="Python · backend/app/plugins/builtins.py" code={QUICKSTART_BACKEND_BUILTINS_CODE} />
          </li>

          <li>
            <h3>创建前端页面与插件清单（<code>frontend/src/plugins/hello/</code>）</h3>
            <p>
              新建 <code>frontend/src/plugins/hello/HelloPage.tsx</code>，使用统一请求客户端 <code>api.get</code> 与 <code>useLoader</code>；
              再新建 <code>frontend/src/plugins/hello/index.tsx</code> 声明页面路由和作品导航入口（路径首段必须为 <code>hello</code>）。
            </p>
            <CodeBlock label="TSX · frontend/src/plugins/hello/HelloPage.tsx" code={QUICKSTART_FRONTEND_PAGE_CODE} />
            <CodeBlock label="TSX · frontend/src/plugins/hello/index.tsx" code={QUICKSTART_FRONTEND_INDEX_CODE} />
          </li>

          <li>
            <h3>登记到前端 <code>PLUGINS</code></h3>
            <p>打开 <code>frontend/src/plugins/catalog.ts</code>，导入并加入 <code>helloPlugin</code>：</p>
            <CodeBlock label="TypeScript · frontend/src/plugins/catalog.ts" code={QUICKSTART_FRONTEND_CATALOG_CODE} />
          </li>

          <li>
            <h3>验证启停门禁、页面访问与自动化检查</h3>
            <p>
              启动前后端开发服务后，按以下顺序核对：
            </p>
            <ul className="developer-bullets">
              <li><strong>默认停用：</strong>直接调用 <code>GET /api/v1/plugins/hello/projects/1/ping</code> 返回 <code>403</code>（<code>code: &quot;plugin_disabled&quot;</code>）；打开任意作品，侧栏不显示「示例插件」；直接访问 <code>/projects/1/features/hello</code> 显示「该功能插件未启用，请联系管理员。」。</li>
              <li><strong>后台启用：</strong>使用管理员账号进入 <code>/admin/plugins</code>，列表中可见「示例插件（版本 0.1.0）」；开启开关后，<code>GET /api/v1/auth/config</code> 的 <code>enabled_plugins</code> 出现 <code>&quot;hello&quot;</code>。</li>
              <li><strong>页面可用：</strong>进入作品后在侧栏「作品」分组点击「示例插件」（路径 <code>/projects/:pid/features/hello</code>），页面显示「示例插件已启用（作品 #…）」。</li>
              <li><strong>停用恢复：</strong>回到 <code>/admin/plugins</code> 停用它，侧栏入口隐藏，接口重新返回 <code>403</code>。</li>
            </ul>
            <CodeBlock label="Shell · 验证测试与构建命令" code={VERIFY_COMMANDS} />
          </li>
        </ol>
      </section>

      <section id="plugin-example-drama" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-drama-title">
        <p className="developer-section-number">10 / 完整示例</p>
        <h2 id="developer-plugin-drama-title">完整示例：短剧插件</h2>
        <p>
          短剧插件（<code>id = &quot;drama&quot;</code>）使用了框架的全部扩展能力：多组 HTTP 路由、6 个后台任务处理器、18 张单书导出表与 5 张排除表、图片/视频上传体积限制、媒体存储生命周期管理、7 个项目智能体白名单工具，以及包含懒加载无限画布的前端多页面工作台。
        </p>

        <div className="developer-table-scroll" tabIndex={0} role="region" aria-label="短剧插件关键文件走读表，可横向滚动">
          <table className="developer-plugin-table">
            <thead>
              <tr>
                <th scope="col">层次</th>
                <th scope="col">文件路径</th>
                <th scope="col">职责与参考写法</th>
              </tr>
            </thead>
            <tbody>
              {DRAMA_WALKTHROUGH_FILES.map((item) => (
                <tr key={item.path}>
                  <td><strong>{item.layer}</strong></td>
                  <td><code>{item.path}</code></td>
                  <td>{item.role}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <ul className="developer-bullets">
          <li><strong>增量扩展而不污染核心：</strong>短剧工作台、视频生成、本地 FFmpeg 成片与画布全部位于 <code>backend/app/plugins/drama/</code> 与 <code>frontend/src/plugins/drama/</code>；剧/集定位统一经 <code>scope_out</code> 写入 <code>TaskOut.plugin_scope</code>。</li>
          <li><strong>媒体与画布边界：</strong>资产图、分镜视频与成片通过 <code>app.media.service.store</code> 保存并绑定 <code>plugin_id=&quot;drama&quot;</code>，单书备份排除大体积媒体文件及运行态结果，导出前通过 <code>backup_notice</code> 明确告知用户；重型依赖 <code>@xyflow/react</code> 仅由懒加载的 <code>CanvasPage.tsx</code> 引入，停用时主包不受影响。</li>
        </ul>
      </section>
    </>
  )
}
