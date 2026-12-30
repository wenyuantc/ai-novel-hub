import { Typography, theme } from 'antd'
import { useEffect, useRef } from 'react'
import type { ReaderBlock } from '../../api/reader'
import type { PreflightHit } from '../../api/serialization'
import MentionText from '../mentions/MentionText'
import RichReaderContent from '../reader/RichReaderContent'
import { manuscriptTitle } from './serializationForm'

export interface Manuscript {
  chapter_no: number
  title: string
  content: string
  blocks: ReaderBlock[] | null
  author_note_before?: string
  author_note_after?: string
}

interface Props {
  projectId: number
  manuscript: Manuscript
  hit?: PreflightHit
  snapshotBadge?: boolean
}

export default function SerializationManuscript({ projectId, manuscript, hit, snapshotBadge = false }: Props) {
  const { token } = theme.useToken()
  const preview = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!hit) return
    const mark = preview.current?.querySelector<HTMLElement>('[data-mention-focus]')
    mark?.scrollIntoView({ block: 'center' })
    mark?.focus({ preventScroll: true })
  }, [hit])

  const beforeNote = manuscript.author_note_before ?? ''
  const afterNote = manuscript.author_note_after ?? ''
  const showBefore = beforeNote.trim().length > 0 || hit?.field === 'author_note_before'
  const showAfter = afterNote.trim().length > 0 || hit?.field === 'author_note_after'
  const bodyHit = hit?.field === 'content' ? hit : undefined

  return (
    <section
      ref={preview}
      aria-label="正文预览"
      className="serialization-manuscript"
      style={{
        padding: 16,
        border: `1px solid ${token.colorBorderSecondary}`,
        borderRadius: token.borderRadiusLG,
        maxHeight: '45vh',
        overflow: 'auto',
        overflowWrap: 'anywhere',
      }}
    >
      {showBefore && (
        <aside className="serialization-manuscript-note serialization-manuscript-note--before" aria-label="前置作话">
          <div className="serialization-manuscript-note__header">
            <span className="serialization-manuscript-note__tag">前置作话</span>
            {snapshotBadge && <span className="serialization-manuscript-note__badge">定稿快照</span>}
          </div>
          <div className="serialization-manuscript-note__body">
            {hit?.field === 'author_note_before'
              ? <MentionText projectId={projectId} text={beforeNote} spans={[]} focus={hit} />
              : beforeNote}
          </div>
        </aside>
      )}

      <Typography.Title level={5} style={{ marginTop: 0 }}>
        {hit?.field === 'title'
          ? <>第 {manuscript.chapter_no} 章 · <MentionText projectId={projectId} text={manuscript.title} spans={[]} focus={hit} /></>
          : manuscriptTitle(manuscript)}
      </Typography.Title>

      {manuscript.blocks?.length
        ? <RichReaderContent
          projectId={projectId}
          text={manuscript.content}
          blocks={manuscript.blocks}
          mentions={bodyHit ? { spans: [], focus: { ...bodyHit, origin: 'preflight' } } : undefined}
        />
        : <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.85 }}>
          {bodyHit
            ? <MentionText projectId={projectId} text={manuscript.content} spans={[]} focus={bodyHit} />
            : manuscript.content || '正文为空'}
        </div>}

      {showAfter && (
        <aside className="serialization-manuscript-note serialization-manuscript-note--after" aria-label="后置作话">
          <div className="serialization-manuscript-note__header">
            <span className="serialization-manuscript-note__tag">后置作话</span>
            {snapshotBadge && <span className="serialization-manuscript-note__badge">定稿快照</span>}
          </div>
          <div className="serialization-manuscript-note__body">
            {hit?.field === 'author_note_after'
              ? <MentionText projectId={projectId} text={afterNote} spans={[]} focus={hit} />
              : afterNote}
          </div>
        </aside>
      )}
    </section>
  )
}
