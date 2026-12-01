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
      <h3>设置持久化、冲突与运行时生效</h3>
      <p>
        插件设置保存在独立的 <code>feature_plugin_settings</code> 表（迁移 <code>0091</code>），只保存相对代码默认值的覆盖项，
        使用独立于启停开关的 <code>revision</code>、<code>updated_at</code> 与 <code>last_operation_id</code>。
        新增设置项自动采用代码默认值，恢复默认会移除对应覆盖项；没有实际变化的保存不推进版本，也不新增审计。
      </p>
      <ul className="developer-bullets">
        <li><strong>预配置与保留：</strong>插件停用时管理员仍可查看、修改设置，停用和重新启用均保留已保存的覆盖项。设置属于全站配置，随整库快照保存，不随单书备份迁移。</li>
        <li><strong>即时读取：</strong>后端业务在当前数据库会话读取有效配置，共享数据库的其他实例下一次请求即可生效，无需重启。前端通过运行时接口获取公开字段，后台保存后失效本会话缓存，切回前台时也会刷新。</li>
        <li><strong>保存冲突：</strong>设置更新携带当前设置修订号；<code>409 stale_revision</code> 或网络导致保存结果不确定时保留草稿、暂停保存，先刷新核实再操作，不自动重放写请求。</li>
        <li><strong>身份隔离：</strong>离开设置页、切换账号或撤销权限使旧响应失效；只读管理员不能编辑，撤销写权限后清理旧草稿，避免迟到保存结果覆盖当前视图。</li>
        <li><strong>降低容量：</strong>短剧现有超限剧集、分镜、画布和历史仍可查看、编辑与删除，仅限制继续新增；单书导入按安全封顶校验，避免目标实例较低的日常配额阻挡合法迁移。</li>
        <li><strong>安全降级：</strong>从 <code>0091</code> 回退前须备份；存在设置行或 <code>feature_plugin.settings_update</code> 审计时，迁移会拒绝丢失这些数据的降级。</li>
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
