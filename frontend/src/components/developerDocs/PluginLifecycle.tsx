/** 说明插件默认状态、启停操作、任务取消、多实例同步与数据保留契约。 */
export default function PluginLifecycle() {
  return (
    <section id="plugin-lifecycle" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-lifecycle-title">
      <p className="developer-section-number">08 / 生命周期</p>
      <h2 id="developer-plugin-lifecycle-title">启停行为与数据保留</h2>
      <p>
        插件状态持久化在 <code>feature_plugin_states</code> 表（<code>backend/app/models/feature_plugins.py</code>），包含 <code>enabled</code>、正整数 <code>revision</code>、<code>updated_at</code> 与 <code>last_operation_id</code>。
      </p>
      <ul className="developer-bullets">
        <li><strong>默认停用：</strong>新登记的插件在数据库中尚无记录时，对外表现为 <code>enabled: false</code>、<code>revision: 0</code>。</li>
        <li><strong>管理接口与乐观锁：</strong><code>GET /api/v1/admin/plugins</code>（需 <code>plugins.read</code>）按登记顺序返回状态列表；<code>{'PATCH /api/v1/admin/plugins/{plugin_id}'}</code>（需 <code>plugins.update</code>）提交 <code>{'{revision, enabled}'}</code>，版本不匹配返回 <code>409</code>（<code>code: &quot;stale_revision&quot;</code>）。接口响应带 <code>Cache-Control: no-store</code>，状态变化同事务写入 <code>feature_plugin.enable</code> / <code>feature_plugin.disable</code> 审计日志。</li>
        <li><strong>停用即关入口、保留数据：</strong>停用操作不会删除数据库表、业务记录或媒体文件；在重新启用后，原有剧集、设定、素材等数据全部立即可用。</li>
        <li><strong>停用时取消进行中任务：</strong><code>backend/app/plugins/state.py</code> 在停用同一事务内扫描该插件所有处于 <code>queued</code> / <code>running</code> / <code>paused</code> 状态的任务并登记取消，随后唤醒工作进程沿原取消路径收尾并释放资源（<code>on_abort</code> 需对暂停轮次重复调用保持幂等安全）。</li>
        <li><strong>多实例一致与不假定常开：</strong>多个应用实例共享同一数据库时，任一实例提交开关后，其他实例的下一次请求或任务领取都会直接读取最新持久状态；插件内部任何服务与界面均不得假设自己一直处于启用状态。</li>
      </ul>
      <aside className="developer-callout">
        <h3>跨插件隔离原则</h3>
        <p>
          停用任一功能插件后，核心小说创作、开放 API、MCP 插件以及其他已启用插件的行为必须与未安装该插件时完全一致。
        </p>
      </aside>
    </section>
  )
}
