import { Alert, Button, Drawer, Select, Space, Spin, Tabs, Typography } from 'antd'
import { useCallback, useState } from 'react'
import { serializationApi, type PreflightHit } from '../../api/serialization'
import type { DocumentFormat } from '../../api/exports'
import { useMentionQuery } from '../../hooks/useMentionQuery'
import { useProjectAccess } from '../../hooks/useProjectAccess'
import TextDiff from '../TextDiff'
import PlatformCopyPanel from './PlatformCopyPanel'
import { hasBlocksChanged } from './preflightLabels'
import { beijingMinute, manuscriptTitle } from './serializationForm'
import SerializationManuscript from './SerializationManuscript'
import { useSerializationAction } from './useSerializationAction'

interface Props { projectId: number; publicationId: number; canEdit: boolean; canExport: boolean; onClose: () => void; onChanged: () => void }

export default function SerializationPublicationDrawer({ projectId, publicationId, canExport, onClose }: Props) {
  const { canRead, canReadNow, canExportNow } = useProjectAccess(projectId)
  const [format, setFormat] = useState<DocumentFormat>('txt')
  const [copyHit, setCopyHit] = useState<PreflightHit>()
  const load = useCallback((signal: AbortSignal) => serializationApi.publication(projectId, publicationId, {
    signal, isCurrent: canReadNow,
  }), [projectId, publicationId, canReadNow])
  const query = useMentionQuery(projectId, `serialization-publication:${publicationId}`, load, canRead)
  const download = useSerializationAction(canExportNow)
  const details = query.data
  const draft = details?.draft
  const edition = details?.edition
  const record = details?.publication
  const [downloaded, setDownloaded] = useState('')

  const beforeNoteChanged = !!draft && !!edition && (edition.author_note_before ?? '') !== (draft.author_note_before ?? '')
  const afterNoteChanged = !!draft && !!edition && (edition.author_note_after ?? '') !== (draft.author_note_after ?? '')
  const anyNoteChanged = beforeNoteChanged || afterNoteChanged
  const blocksChanged = !!draft && !!edition && hasBlocksChanged(edition, draft)

  const compare = draft && edition && <Space direction="vertical" size="middle" style={{ width: '100%' }}>
    {manuscriptTitle(edition) !== manuscriptTitle(draft) && <Typography.Paragraph style={{ marginBottom: 0 }}>
      发布章名：{manuscriptTitle(edition)}<br />当前章名：{manuscriptTitle(draft)}
    </Typography.Paragraph>}
    {details.draft_changed && edition.content === draft.content && manuscriptTitle(edition) === manuscriptTitle(draft) && (
      <Alert
        type="info"
        showIcon
        message={anyNoteChanged && blocksChanged
          ? '正文文字一致，阅读排版与作者的话有修改'
          : anyNoteChanged
            ? '正文与标题一致，作者的话有修改'
            : '正文文字一致，阅读排版有修改'}
      />
    )}
    <TextDiff a={edition.content} b={draft.content} />
    {beforeNoteChanged && (
      <section className="serialization-note-diff" aria-label="前置作话差异">
        <Typography.Text strong>前置作话差异</Typography.Text>
        <TextDiff a={edition.author_note_before ?? ''} b={draft.author_note_before ?? ''} maxHeight={240} />
      </section>
    )}
    {afterNoteChanged && (
      <section className="serialization-note-diff" aria-label="后置作话差异">
        <Typography.Text strong>后置作话差异</Typography.Text>
        <TextDiff a={edition.author_note_after ?? ''} b={draft.author_note_after ?? ''} maxHeight={240} />
      </section>
    )}
  </Space>

  return <Drawer open title="发布记录" width={760} onClose={onClose}>
    {query.loading && <Spin aria-label="正在读取发布记录" />}
    {query.error && <Alert type="error" message={query.error} showIcon action={<Button onClick={query.reload}>重试</Button>} />}
    {details && edition && record && <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Typography.Text>{record.channel} · {beijingMinute(record.published_at).replace('T', ' ')}（北京时间） · 定稿 v{edition.seq}</Typography.Text>
      {record.chapter_id === null && <Alert type="info" showIcon message="源章节已删除，已保留发布原稿" />}
      {!draft && record.chapter_id !== null && <Typography.Text type="secondary">当前草稿暂不可对比。</Typography.Text>}
      <Tabs items={[
        {
          key: 'original',
          label: '发布原稿',
          children: (
            <Space direction="vertical" size="middle" style={{ width: '100%' }}>
              <SerializationManuscript projectId={projectId} manuscript={edition} hit={copyHit} snapshotBadge />
              {canExport && (
                <PlatformCopyPanel
                  key={edition.id}
                  projectId={projectId}
                  chapterId={record.chapter_id}
                  edition={edition}
                  canExportNow={canExportNow}
                  onFocusHit={setCopyHit}
                  onPreflight={(offset, opts) => serializationApi.preflightPublication(projectId, publicationId, offset, opts)}
                />
              )}
            </Space>
          ),
        },
        ...(draft ? [{ key: 'compare', label: '与当前草稿对比', children: compare }] : []),
      ]} />
      {canExport && <Space wrap>
        <Select<DocumentFormat> aria-label="导出格式" value={format} disabled={download.busy} onChange={setFormat}
          options={[{ value: 'txt', label: 'TXT' }, { value: 'md', label: 'Markdown' }, { value: 'docx', label: 'Word（DOCX）' }]} />
        <Button loading={download.busy} onClick={() => {
          setDownloaded('')
          void download.run((opts) => serializationApi.download(projectId, publicationId, format, opts),
            (file) => { if (file) setDownloaded(file.filename) })
        }}>下载发布原稿</Button>
      </Space>}
      {download.error && <Alert type="error" showIcon message={download.error} />}
      {downloaded && <Typography.Text role="status" type="secondary">已下载 {downloaded}</Typography.Text>}
    </Space>}
  </Drawer>
}
