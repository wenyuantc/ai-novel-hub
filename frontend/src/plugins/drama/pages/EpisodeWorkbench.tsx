import {
  ArrowLeftOutlined,
  BookOutlined,
  DeleteOutlined,
  DownloadOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import { Alert, Button, Dropdown, Popconfirm, Space, Spin, Tabs, Tag } from 'antd'
import { useCallback, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { errorMessage } from '../../../api/client'
import { StudioPage } from '../../../components/StudioUI'
import { useIsMobile } from '../../../hooks/useIsMobile'
import { useLoader } from '../../../hooks/useLoader'
import { dramaApi, type Episode } from '../api'
import AssetStep from '../components/AssetStep'
import EpisodeText from '../components/EpisodeText'
import PageScope, { LoadError, type Access } from '../components/PageScope'
import EpisodeModelSettings from '../components/EpisodeModelSettings'
import { useEpisodeModelSettings } from '../useEpisodeModelSettings'
import ShotStep from '../components/ShotStep'
import TaskPanel from '../components/TaskPanel'
import VideoStep from '../components/VideoStep'
import ExportStep from '../components/ExportStep'
import './drama.css'

function StepLabel({ num, text }: { num: string; text: string }) {
  return (
    <span className="drama-step-label">
      <span className="drama-step-num" aria-hidden="true">
        {num}
      </span>
      <span>{text}</span>
    </span>
  )
}

function EpisodeWorkbench({ pid, sid, eid, access }: { pid: number; sid: number; eid: number; access: Access }) {
  const { data, error, reload, setData } = useLoader(
    useCallback(async () => {
      const [series, episode] = await Promise.all([dramaApi.series(sid), dramaApi.episode(eid)])
      if (series.project_id !== pid || episode.series_id !== sid) throw new Error('本剧中没有这一集')
      return { series, episode }
    }, [pid, sid, eid]),
  )
  const showModels = Boolean(data) && access.canEdit && access.canUseAI
  const models = useEpisodeModelSettings(eid, showModels, access.canUseAINow)
  const navigate = useNavigate()
  const mobile = useIsMobile()
  const [failure, setFailure] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [dirty, setDirty] = useState<Record<string, boolean>>({})
  const mark = (field: string) => (value: boolean) => setDirty((prev) => ({ ...prev, [field]: value }))
  const refresh = () => {
    reload()
    setReloadKey((k) => k + 1)
  }
  if (error) return <LoadError error={error} reload={reload} />
  if (!data)
    return (
      <div className="drama-loading-box">
        <Spin />
      </div>
    )
  const { episode, series } = data
  const updated = (change: Episode) =>
    setData(
      (prev) => ({
        ...data,
        ...prev,
        episode: prev && prev.episode.revision > change.revision ? prev.episode : change,
      }),
      { invalidatePending: true },
    )
  const path = '/projects/' + pid + '/features/drama/' + sid
  const remove = async () => {
    if (!access.canEditNow()) return
    try {
      await dramaApi.deleteEpisode(eid, episode.revision)
      if (access.canEditNow()) navigate(path)
    } catch (e) {
      if (access.canEditNow()) {
        setFailure(errorMessage(e))
        reload()
      }
    }
  }
  const download = async (format: 'md' | 'docx', parts: string) => {
    try {
      await dramaApi.export(eid, format, parts, access.canExportNow)
    } catch (e) {
      if (access.canExportNow()) setFailure(errorMessage(e))
    }
  }
  return (
    <StudioPage
      beforeHeading={showModels && <EpisodeModelSettings settings={models} />}
      title={'第 ' + episode.number + ' 集 · ' + episode.title}
      action={
        <Space wrap size={8}>
          <Link to={path} className="drama-back-link">
            <ArrowLeftOutlined aria-hidden="true" />
            {series.title}
          </Link>
          {access.canExport && (
            <Dropdown
              trigger={['click']}
              menu={{
                items: [
                  { key: 'script', label: '剧本' },
                  { key: 'shots', label: '分镜表' },
                  { key: 'script,shots', label: '剧本和分镜表' },
                ].map((item) => ({
                  ...item,
                  children: (['docx', 'md'] as const).map((format) => ({
                    key: item.key + format,
                    label: format === 'docx' ? 'Word 文档' : 'Markdown',
                    onClick: () => void download(format, item.key),
                  })),
                })),
              }}
            >
              <Button icon={<DownloadOutlined />}>导出文档</Button>
            </Dropdown>
          )}
          {access.canEdit && (
            <Popconfirm
              title="删除本集及其全部分镜？"
              okText="删除"
              cancelText="取消"
              onConfirm={remove}
            >
              <Button danger icon={<DeleteOutlined />}>
                删除本集
              </Button>
            </Popconfirm>
          )}
        </Space>
      }
    >
      {failure && <Alert type="error" showIcon message={failure} className="drama-alert-gap" />}
      <TaskPanel pid={pid} sid={sid} eid={eid} access={access} refresh={refresh} modelBinding={models.binding}>
        {(run, imageAction, mediaAction, textAction) => {
          const hasDirty = Object.values(dirty).some(Boolean)
          const onTask = hasDirty ? undefined : run
          const assetTextAction = hasDirty ? undefined : textAction
          return (
            <Tabs
              className="drama-workbench-tabs"
              tabPosition={mobile ? 'top' : 'left'}
              items={[
                {
                  key: 'source',
                  label: <StepLabel num="01" text="原始内容" />,
                  children: (
                    <section className="drama-step-surface">
                      <div className="drama-section-bar">
                        <div className="drama-section-bar-main">
                          <h2 className="drama-section-bar-title">原始内容与集名</h2>
                          <p className="drama-section-bar-hint">
                            失焦自动保存，可随时补充或裁剪本集改编依据的原文素材。
                          </p>
                        </div>
                      </div>
                      {episode.sources?.length > 0 && (
                        <div className="drama-sources-bar">
                          <BookOutlined aria-hidden="true" />
                          <span>取自</span>
                          {episode.sources.map((source) => (
                            <Tag key={source.sort}>{source.chapter_title}</Tag>
                          ))}
                        </div>
                      )}
                      <EpisodeText
                        episode={episode}
                        field="title"
                        label="集名"
                        access={access}
                        updated={updated}
                        onDirty={mark('title')}
                      />
                      <EpisodeText
                        episode={episode}
                        field="source_text"
                        label="原始内容"
                        access={access}
                        updated={updated}
                        onDirty={mark('source_text')}
                      />
                    </section>
                  ),
                },
                {
                  key: 'script',
                  label: <StepLabel num="02" text="剧本" />,
                  children: (
                    <section className="drama-step-surface">
                      <div className="drama-section-bar">
                        <div className="drama-section-bar-main">
                          <h2 className="drama-section-bar-title">分集剧本</h2>
                          <p className="drama-section-bar-hint">
                            可基于原始内容一键 AI 改写为影视剧本，也可直接在下方手写或精修。
                          </p>
                        </div>
                        {onTask && (
                          <Button
                            type="primary"
                            icon={<ThunderboltOutlined />}
                            disabled={!episode.source_text.trim()}
                            onClick={() => onTask('drama.rewrite')}
                          >
                            AI 改写剧本
                          </Button>
                        )}
                      </div>
                      <EpisodeText
                        episode={episode}
                        field="script"
                        label="剧本（可直接手写）"
                        access={access}
                        updated={updated}
                        manual={episode.script_skipped || !episode.script}
                        onDirty={mark('script')}
                      />
                    </section>
                  ),
                },
                {
                  key: 'assets',
                  label: <StepLabel num="03" text="资产" />,
                  children: (
                    <AssetStep
                      pid={pid}
                      sid={sid}
                      eid={eid}
                      canEdit={access.canEdit}
                      canEditNow={access.canEditNow}
                      onTask={onTask}
                      textAction={assetTextAction}
                      imageAction={imageAction}
                      episodeRevision={episode.revision}
                      reloadKey={reloadKey}
                      onChange={refresh}
                    />
                  ),
                },
                {
                  key: 'shots',
                  label: <StepLabel num="04" text="分镜" />,
                  children: (
                    <section className="drama-step-surface">
                      <ShotStep
                        pid={pid}
                        sid={sid}
                        eid={eid}
                        canEdit={access.canEdit}
                        canEditNow={access.canEditNow}
                        onTask={onTask}
                        episodeRevision={episode.revision}
                        reloadKey={reloadKey}
                        onChange={refresh}
                      />
                    </section>
                  ),
                },
                {
                  key: 'videos',
                  label: <StepLabel num="05" text="视频制作" />,
                  children: (
                    <section className="drama-step-surface">
                      <VideoStep
                        eid={eid}
                        access={access}
                        action={mediaAction}
                        binding={models.binding}
                        reloadKey={reloadKey}
                        onDirty={mark('video-shot')}
                      />
                    </section>
                  ),
                },
                {
                  key: 'exports',
                  label: <StepLabel num="06" text="成片导出" />,
                  children: (
                    <section className="drama-step-surface">
                      <ExportStep
                        episode={episode}
                        access={access}
                        action={mediaAction}
                        reloadKey={reloadKey}
                        updated={updated}
                      />
                    </section>
                  ),
                },
              ]}
            />
          )
        }}
      </TaskPanel>
    </StudioPage>
  )
}
export default function EpisodeWorkbenchPage() {
  return (
    <PageScope>
      {(pid, sid, eid, access) => <EpisodeWorkbench pid={pid} sid={sid} eid={eid} access={access} />}
    </PageScope>
  )
}
