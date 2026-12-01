import {
  AppstoreOutlined,
  ArrowLeftOutlined,
  DeleteOutlined,
  EditOutlined,
  PartitionOutlined,
  PlaySquareOutlined,
  PlusOutlined,
  RightOutlined,
} from '@ant-design/icons'
import { Alert, Button, Popconfirm, Space, Spin, Tabs } from 'antd'
import { useCallback, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { errorMessage } from '../../../api/client'
import { StudioPage, StudioPanel } from '../../../components/StudioUI'
import { useLoader } from '../../../hooks/useLoader'
import { dramaApi, type EpisodeSummary } from '../api'
import AssetStep from '../components/AssetStep'
import NewEpisode from '../components/NewEpisode'
import PageScope, { LoadError, type Access } from '../components/PageScope'
import SeriesForm from '../components/SeriesForm'
import TaskPanel from '../components/TaskPanel'
import CanvasList from '../canvas/CanvasList'
import { useDramaSettings } from '../settings'

const EPISODE_STATUS_META: Record<NonNullable<EpisodeSummary['status']>, { label: string; className: string }> = {
  draft: { label: '草稿', className: 'drama-status-pill' },
  active: { label: '制作中', className: 'drama-status-pill drama-status-pill-active' },
  completed: { label: '已完成', className: 'drama-status-pill drama-status-pill-completed' },
}

function aspectGlyphClass(ratio: string) {
  if (ratio === '9:16') return 'drama-aspect-glyph drama-aspect-glyph-tall'
  if (ratio === '1:1') return 'drama-aspect-glyph drama-aspect-glyph-square'
  return 'drama-aspect-glyph drama-aspect-glyph-wide'
}

function SeriesDetail({ pid, sid, access }: { pid: number; sid: number; access: Access }) {
  const { max_episodes_per_series: maxEpisodes } = useDramaSettings()
  const { data, error, reload } = useLoader(
    useCallback(async () => {
      const row = await dramaApi.series(sid)
      if (row.project_id !== pid) throw new Error('本作品中没有这部短剧')
      const [episodes, styles] = await Promise.all([dramaApi.episodes(sid), dramaApi.styles()])
      return { row, episodes, styles }
    }, [pid, sid]),
  )
  const [modal, setModal] = useState<'edit' | 'episode' | null>(null)
  const [failure, setFailure] = useState('')
  const [refreshKey, setRefreshKey] = useState(0)
  const refresh = () => {
    reload()
    setRefreshKey((key) => key + 1)
  }
  const navigate = useNavigate()
  const path = '/projects/' + pid + '/features/drama'
  if (error) return <LoadError error={error} reload={reload} />
  if (!data)
    return (
      <div className="drama-loading-box">
        <Spin />
      </div>
    )
  const { row, episodes, styles } = data
  const styleLabel = styles.find((s) => s.key === row.style)?.label ?? row.style
  const remove = async () => {
    if (!access.canEditNow()) return
    try {
      await dramaApi.delete(sid, row.revision)
      if (access.canEditNow()) navigate(path)
    } catch (e) {
      if (access.canEditNow()) {
        setFailure(errorMessage(e))
        reload()
      }
    }
  }
  return (
    <StudioPage
      title={row.title}
      action={
        <Space wrap size={8}>
          <Link to={path} className="drama-back-link">
            <ArrowLeftOutlined aria-hidden="true" />
            全部短剧
          </Link>
          {access.canEdit && (
            <>
              <Button icon={<EditOutlined />} onClick={() => setModal('edit')}>
                编辑短剧
              </Button>
              <Popconfirm
                title="删除短剧及其全部剧集和素材？"
                okText="删除"
                cancelText="取消"
                onConfirm={remove}
              >
                <Button danger icon={<DeleteOutlined />}>
                  删除短剧
                </Button>
              </Popconfirm>
            </>
          )}
        </Space>
      }
    >
      <div className="drama-detail-meta">
        <span className="drama-meta-pill drama-meta-pill-primary">{styleLabel}</span>
        <span className="drama-meta-pill">
          <span className={aspectGlyphClass(row.aspect_ratio)} aria-hidden="true" />
          {row.aspect_ratio}
        </span>
        {row.description?.trim() && <p className="drama-detail-desc">{row.description}</p>}
      </div>
      {failure && <Alert type="error" showIcon message={failure} className="drama-alert-gap" />}
      <Tabs
        className="drama-detail-tabs"
        items={[
          {
            key: 'episodes',
            label: (
              <span className="drama-tab-label">
                <PlaySquareOutlined aria-hidden="true" />
                剧集
                <span className="drama-tab-count">{episodes.length}</span>
              </span>
            ),
            children: (
              <StudioPanel>
                <div className="drama-section-bar">
                  <div className="drama-section-bar-main">
                    <h2 className="drama-section-bar-title">
                      剧集列表
                      <span className="drama-count-badge">{episodes.length} / {maxEpisodes} 集</span>
                    </h2>
                    <p className="drama-section-bar-hint">
                      按集推进剧本改写、资产提取、分镜拆解、视频生成与成片导出。
                    </p>
                  </div>
                  {access.canEdit && (
                    <Button type="primary" icon={<PlusOutlined />} disabled={episodes.length >= maxEpisodes} onClick={() => setModal('episode')}>
                      新建剧集
                    </Button>
                  )}
                </div>
                {episodes.length === 0 ? (
                  <div className="drama-empty-panel" role="status">
                    <PlaySquareOutlined aria-hidden="true" />
                    <h3>还没有剧集</h3>
                    <p>可从小说连续章节导入或手动输入原始内容，快速开启第一集创作。</p>
                    {access.canEdit && (
                      <Button type="primary" icon={<PlusOutlined />} onClick={() => setModal('episode')}>
                        新建剧集
                      </Button>
                    )}
                  </div>
                ) : (
                  <div className="drama-episode-grid">
                    {episodes.map((episode) => {
                      const statusMeta = episode.status ? EPISODE_STATUS_META[episode.status] : null
                      return (
                        <article key={episode.id} className="drama-episode-card">
                          <div className="drama-episode-card-head">
                            <span className="drama-episode-number">
                              EP {String(episode.number).padStart(2, '0')}
                            </span>
                            <div className="drama-episode-badges">
                              {episode.resolution && (
                                <span className="drama-status-pill">{episode.resolution}</span>
                              )}
                              {statusMeta && (
                                <span className={statusMeta.className}>{statusMeta.label}</span>
                              )}
                            </div>
                          </div>
                          <h3 className="drama-episode-title">
                            <Link className="drama-card-link" to={path + '/' + sid + '/episodes/' + episode.id}>
                              第 {episode.number} 集 · {episode.title}
                            </Link>
                          </h3>
                          <footer className="drama-episode-card-foot">
                            <span>进入分集工作台</span>
                            <RightOutlined aria-hidden="true" />
                          </footer>
                        </article>
                      )
                    })}
                  </div>
                )}
              </StudioPanel>
            ),
          },
          {
            key: 'assets',
            label: (
              <span className="drama-tab-label">
                <AppstoreOutlined aria-hidden="true" />
                素材库
              </span>
            ),
            children: (
              <TaskPanel pid={pid} sid={sid} access={access} refresh={refresh}>
                {(run, imageAction, _mediaAction, textAction) => (
                  <AssetStep
                    pid={pid}
                    sid={sid}
                    canEdit={access.canEdit}
                    canEditNow={access.canEditNow}
                    reloadKey={refreshKey}
                    onTask={run}
                    textAction={textAction}
                    imageAction={imageAction}
                    onChange={reload}
                  />
                )}
              </TaskPanel>
            ),
          },
          {
            key: 'canvases',
            label: (
              <span className="drama-tab-label">
                <PartitionOutlined aria-hidden="true" />
                画布
              </span>
            ),
            children: <CanvasList pid={pid} sid={sid} access={access} />,
          },
        ]}
      />
      {modal === 'edit' && access.canEdit && (
        <SeriesForm
          pid={pid}
          initial={row}
          styles={styles}
          close={() => setModal(null)}
          current={access.canEditNow}
          saved={() => {
            setModal(null)
            reload()
          }}
        />
      )}
      {modal === 'episode' && access.canEdit && (
        <NewEpisode
          pid={pid}
          sid={sid}
          close={() => setModal(null)}
          current={() => access.canEditNow() && episodes.length < maxEpisodes}
          created={(id) => navigate(path + '/' + sid + '/episodes/' + id)}
        />
      )}
    </StudioPage>
  )
}
export default function SeriesDetailPage() {
  return <PageScope>{(pid, sid, _eid, access) => <SeriesDetail pid={pid} sid={sid} access={access} />}</PageScope>
}
