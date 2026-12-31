import {
  DownloadOutlined,
  LikeFilled,
  LikeOutlined,
} from '@ant-design/icons'
import { Button } from 'antd'
import type { ReactNode } from 'react'
import type { WorkshopItem } from '../../api/types'
import { formatTime, parseServerTime } from '../../utils/time'
import {
  WORKSHOP_CATEGORIES,
  WORKSHOP_KIND_FAMILY,
  WORKSHOP_KINDS,
  WORKSHOP_NODE_TYPE_LABELS,
  deriveWorkshopSummary,
} from '../../utils/workshop'
import { WORKSHOP_KIND_ICONS } from './workshopMeta'
import './workshop.css'

function shortDate(value: string): string {
  const parsed = parseServerTime(value)
  if (!parsed) return ''
  return parsed.format('MM-DD')
}

function SpecimenStrip({ item }: { item: WorkshopItem }) {
  const summary = deriveWorkshopSummary(item)

  if (item.kind === 'style') {
    const filled = summary.filled_fields ?? 0
    return (
      <div className="workshop-specimen">
        <div className="workshop-specimen-row">
          <span>已填写 {filled} 项风格维度</span>
          {summary.has_sample && <span className="workshop-specimen-chip">含示例段落</span>}
        </div>
      </div>
    )
  }

  if (item.kind === 'prompt') {
    return (
      <div className="workshop-specimen">
        <span className="workshop-mono">{summary.prompt_key || item.prompt_key || '未指定模板 key'}</span>
      </div>
    )
  }

  if (item.kind === 'skill') {
    const triggers = summary.triggers ?? []
    const visibleTriggers = triggers.slice(0, 3)
    const extraTriggers = triggers.length - visibleTriggers.length
    return (
      <div className="workshop-specimen">
        <div className="workshop-specimen-row">
          <div className="workshop-specimen-metrics">
            {visibleTriggers.length > 0 ? (
              <>
                {visibleTriggers.map((t) => (
                  <span key={t} className="workshop-specimen-chip">/{t}</span>
                ))}
                {extraTriggers > 0 && <span className="workshop-specimen-chip">+{extraTriggers}</span>}
              </>
            ) : (
              <span>按需加载</span>
            )}
          </div>
          {summary.skill_category && <span className="workshop-specimen-chip">{summary.skill_category}</span>}
        </div>
        <div className="workshop-specimen-metrics">
          <span>{summary.input_count ?? 0} 项输入</span>
          <span>{summary.reference_count ?? 0} 篇参考资料</span>
          <span>{(summary.char_count ?? 0).toLocaleString('zh-CN')} 字</span>
        </div>
      </div>
    )
  }

  if (item.kind === 'prompt_component') {
    return (
      <div className="workshop-specimen">
        <div className="workshop-specimen-row">
          <span className="workshop-mono">{`{{> ${summary.slug || '未命名标识'} }}`}</span>
          <span className="workshop-specimen-metrics">{(summary.char_count ?? 0).toLocaleString('zh-CN')} 字</span>
        </div>
      </div>
    )
  }

  if (item.kind === 'novel_template') {
    const counts = summary.counts ?? { characters: 0, world_settings: 0, organizations: 0, careers: 0, outlines: 0 }
    const cells: [string, number][] = [
      ['角色', counts.characters],
      ['世界', counts.world_settings],
      ['组织', counts.organizations],
      ['职业', counts.careers],
      ['章纲', counts.outlines],
    ]
    return (
      <div className="workshop-specimen">
        <div className="workshop-specimen-row">
          <span className="workshop-specimen-chip">{summary.include_config ? '含立项配置' : '纯设定卡包'}</span>
        </div>
        <div className="workshop-ledger">
          {cells.map(([label, count]) => (
            <div key={label} className={`workshop-ledger-cell${count === 0 ? ' is-zero' : ''}`}>
              <span>{label}</span>
              {count}
            </div>
          ))}
        </div>
      </div>
    )
  }

  // drama_workflow
  const typeEntries = Object.entries(summary.node_type_counts ?? {}).filter(([, count]) => count > 0)
  return (
    <div className="workshop-specimen">
      <div className="workshop-specimen-metrics">
        <span>{summary.node_count ?? 0} 节点</span>
        <span>{summary.edge_count ?? 0} 连线</span>
        {(summary.group_count ?? 0) > 0 && <span>{summary.group_count} 分组</span>}
      </div>
      {typeEntries.length > 0 && (
        <div className="workshop-specimen-metrics">
          {typeEntries.map(([type, count]) => (
            <span key={type}>{WORKSHOP_NODE_TYPE_LABELS[type] ?? type} {count}</span>
          ))}
        </div>
      )}
    </div>
  )
}

/** 创作工坊资产卡片：三族群 3px 色带、4 层固定骨架与类型专属微样本带。 */
export default function WorkshopItemCard({ item, onOpen }: { item: WorkshopItem; onOpen: (item: WorkshopItem) => void }) {
  const family = WORKSHOP_KIND_FAMILY[item.kind]
  const badges: ReactNode[] = []
  if (item.status === 'hidden') {
    badges.push(
      <span key="hidden" className="workshop-pill workshop-pill-warning">
        {item.hidden_by === 'admin' ? '管理员下架' : '作者下架'}
      </span>,
    )
  }
  if (item.is_official && badges.length < 2) {
    badges.push(<span key="official" className="workshop-pill workshop-pill-official">官方</span>)
  }
  if (item.imported && badges.length < 2) {
    badges.push(<span key="imported" className="workshop-pill workshop-pill-imported">已导入</span>)
  }
  if (item.liked && badges.length < 2) {
    badges.push(<span key="liked" className="workshop-pill">已赞</span>)
  }

  const visibleTags = item.tags.slice(0, 3)
  const extraTags = item.tags.length - visibleTags.length
  const authorLabel = item.is_anonymous && item.author_username
    ? `${item.author_name ?? '匿名'}（账号：${item.author_username}）`
    : (item.author_name ?? '匿名')
  const fullTime = formatTime(item.updated_at)

  return (
    <article className={`workshop-card workshop-card-${family}`}>
      <div className="workshop-card-top">
        <span className="workshop-card-kind">
          {WORKSHOP_KIND_ICONS[item.kind]}
          <span>{WORKSHOP_KINDS[item.kind]}</span>
        </span>
        {badges.length > 0 && <div className="workshop-card-badges">{badges}</div>}
      </div>

      <div>
        <button
          type="button"
          className="workshop-card-title-btn"
          title={item.name}
          onClick={() => onOpen(item)}
        >
          {item.name}
        </button>
        <p className="workshop-card-desc">{item.description || '暂无说明'}</p>
      </div>

      <SpecimenStrip item={item} />

      <div className="workshop-card-tags">
        <span className="workshop-card-tag">{WORKSHOP_CATEGORIES[item.category]}</span>
        {visibleTags.map((tag) => (
          <span key={tag} className="workshop-card-tag">#{tag}</span>
        ))}
        {extraTags > 0 && <span className="workshop-card-tag">+{extraTags}</span>}
      </div>

      <div className="workshop-card-footer">
        <span className="workshop-card-author" title={`作者：${authorLabel}`}>
          {authorLabel}
        </span>
        <div className="workshop-card-stats">
          <span aria-label={`点赞 ${item.like_count}`}>
            {item.liked ? <LikeFilled aria-hidden /> : <LikeOutlined aria-hidden />} {item.like_count}
          </span>
          <span aria-label={`下载 ${item.download_count}`}>
            <DownloadOutlined aria-hidden /> {item.download_count}
          </span>
          {fullTime && <time dateTime={item.updated_at} title={fullTime}>{shortDate(item.updated_at) || fullTime}</time>}
          <Button type="link" size="small" style={{ paddingInline: 0 }} onClick={() => onOpen(item)}>
            查看详情
          </Button>
        </div>
      </div>
    </article>
  )
}
