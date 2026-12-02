import { RELEASE_CHECKLIST } from './pluginContent'
import CommunityPluginGuide from './CommunityPluginGuide'

/** 上线或合并前用于逐项核对的检查清单。 */
export default function PluginChecklist() {
  return (
    <>
    <section id="plugin-checklist" className="developer-section" tabIndex={-1} aria-labelledby="developer-plugin-checklist-title">
      <p className="developer-section-number">11 / 交付检查</p>
      <h2 id="developer-plugin-checklist-title">发布前检查清单</h2>
      <p>提交或合入新的内置功能插件前，请逐项核对以下门禁，确保未破坏核心小说功能、备份一致性或包体积约束：</p>

      {RELEASE_CHECKLIST.map((group) => (
        <div className="developer-endpoint-group" key={group.title}>
          <h3>{group.title}</h3>
          <ul className="developer-bullets">
            {group.items.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ))}

      <p className="developer-note">
        本指南的清单字段与引用路径均由 <code>frontend/src/components/developerDocs/pluginContent.ts</code> 的 TypeScript 类型约束与 <code>backend/tests/test_plugin_docs_consistency.py</code> 自动校验；框架后续新增清单字段或接入点时，必须同步更新本页。
      </p>
    </section>
    <CommunityPluginGuide />
    </>
  )
}
