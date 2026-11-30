import CodeBlock from './CodeBlock'
import {
  BACKEND_MANIFEST_FIELDS,
  FRONTEND_FEATURE_PLUGIN_FIELDS,
  FRONTEND_PLUGIN_PAGE_FIELDS,
  PLUGIN_DIRECTORY_LAYOUT,
  type ManifestFieldDoc,
} from './pluginContent'

function FieldTable({
  label,
  rows,
}: {
  label: string
  rows: Readonly<Record<string, ManifestFieldDoc>>
}) {
  return (
    <div className="developer-table-scroll" tabIndex={0} role="region" aria-label={`${label}，可横向滚动`}>
      <table className="developer-plugin-table">
        <thead>
          <tr>
            <th scope="col">字段</th>
            <th scope="col">类型</th>
            <th scope="col">要求</th>
            <th scope="col">说明</th>
          </tr>
        </thead>
        <tbody>
          {Object.entries(rows).map(([field, doc]) => (
            <tr key={field}>
              <td><code>{field}</code></td>
              <td><code>{doc.type}</code></td>
              <td>{doc.required}</td>
              <td>{doc.description}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** 展示推荐目录布局、登记入口以及前后端清单的逐字段契约。 */
export default function PluginAnatomy() {
  return (
    <>
      <section id="plugin-anatomy" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-anatomy-title">
        <p className="developer-section-number">02 / 结构与登记</p>
        <h2 id="developer-plugin-anatomy-title">目录结构与登记</h2>
        <p>每个功能插件在后端和前端各自维护一个独立子目录，并通过两处静态登记表接入平台：</p>
        <ul className="developer-bullets">
          <li><strong>后端登记点：</strong><code>backend/app/plugins/builtins.py</code> 中的 <code>REGISTERED</code> 元组；应用启动时经 <code>backend/app/plugins/registry.py</code> 构造只读 <code>PluginRegistry</code> 并校验全部约束。</li>
          <li><strong>前端登记点：</strong><code>frontend/src/plugins/catalog.ts</code> 中的 <code>PLUGINS</code> 数组；路由表（<code>frontend/src/router.tsx</code>）和导航（<code>frontend/src/components/StudioNavigation.tsx</code>）从中读取页面和入口。</li>
        </ul>
        <CodeBlock label="Text · 插件目录布局" code={PLUGIN_DIRECTORY_LAYOUT} />
        <p className="developer-note">
          核心禁止依赖单个插件内部实现：空登记表（<code>REGISTERED = ()</code>、<code>PLUGINS = []</code>）是受支持的运行态，所有核心测试均应在该状态下保持通过。
        </p>
      </section>

      <section id="plugin-manifest" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-manifest-title">
        <p className="developer-section-number">03 / 清单契约</p>
        <h2 id="developer-plugin-manifest-title">清单字段契约</h2>
        <p>
          插件标识 <code>id</code> 必须同时满足正则 <code>{'^[a-z][a-z0-9_]{1,31}$'}</code>、全应用唯一且不与核心任务命名空间冲突。
          接口前缀（<code>/plugins/&lt;id&gt;</code>）、任务类型前缀（<code>&lt;id&gt;.</code>）、智能体工具前缀（<code>&lt;id&gt;_</code>）、页面路径首段（<code>&lt;id&gt;/...</code>）与数据库表前缀（<code>&lt;id&gt;_*</code>）必须一致使用该标识。
        </p>

        <h3>后端：PluginManifest（<code>backend/app/plugins/manifest.py</code>）</h3>
        <FieldTable label="后端 PluginManifest 字段表" rows={BACKEND_MANIFEST_FIELDS} />

        <h3>前端：FeaturePlugin（<code>frontend/src/plugins/types.ts</code>）</h3>
        <FieldTable label="前端 FeaturePlugin 字段表" rows={FRONTEND_FEATURE_PLUGIN_FIELDS} />

        <h3>前端：PluginPage（<code>frontend/src/plugins/types.ts</code>）</h3>
        <FieldTable label="前端 PluginPage 字段表" rows={FRONTEND_PLUGIN_PAGE_FIELDS} />
      </section>
    </>
  )
}
