import { Link } from 'react-router-dom'

/** 阐述内置功能插件的定位、系统边界以及与 MCP 插件的区别。 */
export default function PluginOverview() {
  return (
    <section id="plugin-overview" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-overview-title">
      <p className="developer-section-number">01 / 概念与边界</p>
      <h2 id="developer-plugin-overview-title">功能插件是什么</h2>
      <p>
        本指南先介绍<strong>随应用版本内置的可选功能模块</strong>（同时包含后端接口／任务／数据模型与前端懒加载页面）。
        它用于承接独立、成体系的创作能力（例如「短剧」模块），避免核心小说流程持续膨胀。
        通过 GitHub 运行时安装的纯前端扩展，请参阅后文的<a href="#plugin-community">社区插件开发与 GitHub 源发布指南</a>。
      </p>
      <ul className="developer-bullets">
        <li><strong>内置模块随版本交付：</strong>内置代码直接放在仓库内并随镜像一起构建发布；社区静态包则通过独立的沙箱安装体系加载。</li>
        <li><strong>全站开关控制：</strong>新插件默认停用，由拥有 <code>plugins.read</code> / <code>plugins.update</code> 权限的管理员在 <Link to="/admin/plugins">功能插件</Link> 页启用或停用；不做按角色或按作品单独开启。</li>
        <li><strong>独立扩展而不改核心：</strong>插件通过清单向框架声明路由、任务处理器、上传限制、备份规则和智能体工具；核心路由表、导航配置和通用任务响应不写针对具体插件的分支。</li>
      </ul>

      <h3>功能插件与 MCP 插件的区别</h3>
      <p>平台中同时存在「功能插件」与「<Link to="/mcp-plugins">MCP 插件</Link>」，两者定位与管理方式完全不同：</p>
      <div className="developer-table-scroll" tabIndex={0} role="region" aria-label="功能插件与 MCP 插件对比，可横向滚动">
        <table className="developer-plugin-table">
          <thead>
            <tr>
              <th scope="col">维度</th>
              <th scope="col">功能插件（Feature Plugin）</th>
              <th scope="col">MCP 插件（MCP Plugin）</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>本质与形态</strong></td>
              <td>随代码仓库内置的完整业务模块，含后端 API、数据库表、后台任务与前端页面。</td>
              <td>作者或部署者接入的外部工具服务（远程 Streamable HTTP / SSE 或预装 stdio 工具）。</td>
            </tr>
            <tr>
              <td><strong>管理与开关</strong></td>
              <td>管理员在 <code>/admin/plugins</code> 全站统一启用或停用，默认停用。</td>
              <td>全站由系统设置 <code>mcp_enabled</code> 控总闸，具体工具由作者自己在「MCP 插件」页配置并在智能体会话中选用。</td>
            </tr>
            <tr>
              <td><strong>安全与代码来源</strong></td>
              <td>仅包含本仓库审阅通过的内置 Python / TypeScript 代码，不加载外部脚本。</td>
              <td>调用外部 MCP 服务协议并经项目智能体工具确认流控制。</td>
            </tr>
            <tr>
              <td><strong>数据与备份</strong></td>
              <td>可拥有独立数据库表、媒体存储对象与单书备份规则（<code>TableRule</code>）。</td>
              <td>仅保存连接配置与脱敏请求头，不扩展作品领域表结构。</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  )
}
