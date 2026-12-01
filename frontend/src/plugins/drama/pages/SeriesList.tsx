import { PlusOutlined, RightOutlined, VideoCameraOutlined } from '@ant-design/icons'
import { Button, Spin } from 'antd'
import { useCallback, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { StudioPage, StudioPanel } from '../../../components/StudioUI'
import { useLoader } from '../../../hooks/useLoader'
import { dramaApi } from '../api'
import PageScope, { LoadError, type Access } from '../components/PageScope'
import SeriesForm from '../components/SeriesForm'
import { useDramaSettings } from '../settings'

function aspectGlyphClass(ratio: string) {
  if (ratio === '9:16') return 'drama-aspect-glyph drama-aspect-glyph-tall'
  if (ratio === '1:1') return 'drama-aspect-glyph drama-aspect-glyph-square'
  return 'drama-aspect-glyph drama-aspect-glyph-wide'
}

function SeriesList({ pid, access }: { pid: number; access: Access }) {
  const { max_series_per_project: maxSeries } = useDramaSettings()
  const { data, error, reload } = useLoader(
    useCallback(() => Promise.all([dramaApi.list(pid), dramaApi.styles()]), [pid]),
  )
  const [create, setCreate] = useState(false)
  const navigate = useNavigate()
  const path = '/projects/' + pid + '/features/drama/'
  return (
    <StudioPage
      title="短剧"
      hint="基于当前作品改编短剧，统一管理剧集剧本、角色场景道具素材与无限创作画布。"
      action={
        access.canEdit && (
          <Button type="primary" icon={<PlusOutlined />} disabled={!data || data[0].length >= maxSeries} onClick={() => setCreate(true)}>
            新建短剧
          </Button>
        )
      }
    >
      {error ? (
        <LoadError error={error} reload={reload} />
      ) : !data ? (
        <div className="drama-loading-box">
          <Spin />
        </div>
      ) : (
        <StudioPanel>
          <div className="drama-section-bar">
            <div className="drama-section-bar-main">
              <h2 className="drama-section-bar-title">
                全部短剧
                <span className="drama-count-badge">{data[0].length} / {maxSeries} 部</span>
              </h2>
            </div>
          </div>
          {data[0].length === 0 ? (
            <div className="drama-empty-panel" role="status">
              <VideoCameraOutlined aria-hidden="true" />
              <h3>还没有短剧</h3>
              <p>创建一部短剧来规划分集剧本、沉淀角色与场景素材，并拆解分镜制作视频。</p>
              {access.canEdit && (
                <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreate(true)}>
                  新建短剧
                </Button>
              )}
            </div>
          ) : (
            <div className="drama-series-grid">
              {data[0].map((row) => {
                const styleLabel = data[1].find((s) => s.key === row.style)?.label ?? row.style
                return (
                  <article key={row.id} className="drama-series-card">
                    <div className="drama-series-card-top">
                      <span className="drama-meta-pill drama-meta-pill-primary">{styleLabel}</span>
                      <span className="drama-meta-pill">
                        <span className={aspectGlyphClass(row.aspect_ratio)} aria-hidden="true" />
                        {row.aspect_ratio}
                      </span>
                    </div>
                    <h3 className="drama-series-card-title">
                      <Link className="drama-card-link" to={path + row.id}>
                        {row.title}
                      </Link>
                    </h3>
                    <p className="drama-series-card-desc">
                      {row.description?.trim() || '暂无短剧简介，进入后可补充设定并新建剧集。'}
                    </p>
                    <footer className="drama-series-card-footer">
                      <span>管理剧集与素材</span>
                      <RightOutlined aria-hidden="true" />
                    </footer>
                  </article>
                )
              })}
            </div>
          )}
        </StudioPanel>
      )}
      {data && create && access.canEdit && (
        <SeriesForm
          pid={pid}
          styles={data[1]}
          close={() => setCreate(false)}
          current={() => access.canEditNow() && data[0].length < maxSeries}
          saved={(row) => navigate(path + row.id)}
        />
      )}
    </StudioPage>
  )
}
export default function SeriesListPage() {
  return <PageScope>{(pid, _sid, _eid, access) => <SeriesList pid={pid} access={access} />}</PageScope>
}
