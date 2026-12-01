import { useEffect, useRef, useState } from 'react'
import { Alert, Button, Col, Empty, Popconfirm, Row, Space, Spin, Typography } from 'antd'
import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  DeleteOutlined,
  HolderOutlined,
  PlusOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import type { DramaAssets } from '../assetTypes'
import { dramaAssetApi } from '../assetApi'
import { moveShot, shotApi, type Shot } from '../shots'
import ShotInspector from './ShotInspector'
import { useDramaSettings } from '../settings'

interface Props {
  pid: number
  sid: number
  eid: number
  canEditNow: () => boolean
  canEdit: boolean
  episodeRevision: number
  reloadKey: number
  onChange: () => void
  onTask?: (kind: 'drama.storyboard' | 'drama.prompts', params: Record<string, unknown>) => void
}

export default function ShotStep(props: Props) {
  return <EpisodeShots key={props.pid + ':' + props.sid + ':' + props.eid} {...props} />
}

function EpisodeShots({ sid, eid, canEdit, canEditNow, episodeRevision, reloadKey, onChange, onTask }: Props) {
  const { max_shots_per_episode: maxShots, shot_duration_min_seconds: minDuration, shot_duration_max_seconds: maxDuration } = useDramaSettings()
  const [shots, setShots] = useState<Shot[]>([])
  const [assets, setAssets] = useState<DramaAssets | null>(null)
  const [selected, setSelected] = useState<number | null>(null)
  const [editing, setEditing] = useState<Shot | null>(null)
  const dirty = editing !== null
  const [busy, setBusy] = useState(false)
  const [loadedKey, setLoadedKey] = useState('')
  const [error, setError] = useState('')
  const [sequence, refresh] = useState(0)
  const [announcement, setAnnouncement] = useState('')
  const dragging = useRef<number | null>(null)
  const [over, setOver] = useState<number | null>(null)
  const active = useRef(true)
  const locked = useRef(false)
  const generation = useRef(0)
  const current = shots.find((s) => s.id === (editing?.id ?? selected)) ?? editing ?? shots[0]
  const ids = shots.map((s) => s.id)
  const position = current ? ids.indexOf(current.id) : -1
  const requestedKey = reloadKey + ':' + sequence
  const loading = requestedKey !== loadedKey
  const blocked = busy || dirty || loading
  const totalSeconds = shots.reduce((sum, item) => sum + item.duration_seconds, 0)

  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  useEffect(() => {
    let relevant = true
    const version = ++generation.current
    Promise.all([shotApi.list(eid), dramaAssetApi.series(sid)])
      .then(([list, library]) => {
        if (!relevant || generation.current !== version) return
        setShots(list)
        setAssets(library)
        setError('')
      })
      .catch((err) => {
        if (relevant && generation.current === version) setError(err instanceof Error ? err.message : '读取分镜失败')
      })
      .finally(() => {
        if (relevant && generation.current === version) setLoadedKey(requestedKey)
      })
    return () => {
      relevant = false
    }
  }, [eid, sid, requestedKey])

  async function mutate(run: () => Promise<() => void>) {
    if (!canEditNow() || !canEdit || blocked || locked.current) return
    locked.current = true
    setBusy(true)
    setError('')
    try {
      const finish = await run()
      if (!active.current || !canEditNow()) return
      generation.current++
      finish()
      onChange()
    } catch (err) {
      if (active.current && canEditNow()) {
        setError(err instanceof Error ? err.message : '操作失败')
      }
    } finally {
      locked.current = false
      if (active.current) setBusy(false)
    }
  }

  function reorder(source: number, target: number) {
    const order = moveShot(ids, source, target)
    if (order === ids) return
    void mutate(async () => {
      const list = await shotApi.order(eid, episodeRevision, order)
      return () => {
        setShots(list)
        setSelected(source)
        setAnnouncement('分镜已移到第 ' + (order.indexOf(source) + 1) + ' 位')
      }
    })
  }

  const add = () =>
    void mutate(async () => {
      if (shots.length >= maxShots) throw new Error(`每集最多 ${maxShots} 个分镜`)
      const row = await shotApi.create(eid, { duration_seconds: Math.min(maxDuration, Math.max(minDuration, 5)) })
      return () => {
        setShots((previous) => [...previous, row])
        setSelected(row.id)
      }
    })
  const remove = (row: Shot) =>
    void mutate(async () => {
      await shotApi.remove(row.id, row.revision)
      return () => {
        setShots((previous) => previous.filter((s) => s.id !== row.id))
        setSelected(null)
      }
    })

  if (loading && !assets)
    return (
      <div className="drama-loading-box">
        <Spin />
      </div>
    )
  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      {error && (
        <Alert
          type="error"
          showIcon
          message={error}
          action={
            <Button
              onClick={() => {
                refresh((n) => n + 1)
                onChange()
              }}
            >
              刷新
            </Button>
          }
        />
      )}
      {assets && (
        <>
          <div className="drama-section-bar">
            <div className="drama-section-bar-main">
              <h2 className="drama-section-bar-title">
                分镜拆解与编排
                <span className="drama-count-badge">{shots.length} / {maxShots} 条</span>
              </h2>
              <p className="drama-section-bar-hint">
                {shots.length > 0
                  ? `累计预设时长约 ${totalSeconds} 秒，可拖动左侧分镜调整顺序，点击右侧精修画面与视频提示词。`
                  : '可使用 AI 从剧本一键拆分镜，或手动逐条新建分镜。'}
              </p>
            </div>
            {canEdit && (
              <Space wrap size={8}>
                <Button icon={<PlusOutlined />} onClick={add} disabled={blocked || shots.length >= maxShots}>
                  新增分镜
                </Button>
                {onTask &&
                  (shots.length > 0 ? (
                    <Popconfirm
                      title="重新拆分将替换本集的全部分镜，继续吗？"
                      okText="重新拆分"
                      cancelText="取消"
                      disabled={blocked}
                      onConfirm={() => onTask('drama.storyboard', {})}
                    >
                      <Button type="primary" ghost icon={<ThunderboltOutlined />} disabled={blocked}>
                        重新拆分镜
                      </Button>
                    </Popconfirm>
                  ) : (
                    <Button
                      type="primary"
                      icon={<ThunderboltOutlined />}
                      disabled={blocked}
                      onClick={() => onTask('drama.storyboard', {})}
                    >
                      AI 拆分镜
                    </Button>
                  ))}
              </Space>
            )}
          </div>

          {!current ? (
            <Empty description="本集还没有分镜" />
          ) : (
            <Row gutter={[16, 16]}>
              <Col xs={24} lg={8}>
                <div className="drama-shot-list-wrap">
                  <div className="drama-shot-list-head">
                    <h3>分镜列表</h3>
                    <span className="drama-count-badge">{shots.length}</span>
                  </div>
                  <ol aria-label="分镜顺序" className="drama-shot-ol">
                    {shots.map((row, index) => {
                      const isActive = current.id === row.id
                      const rowClass = [
                        'drama-shot-row',
                        isActive ? 'drama-shot-row-active' : '',
                        over === row.id ? 'drama-shot-row-over' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')
                      return (
                        <li
                          key={row.id}
                          className={rowClass}
                          onDragOver={(event) => {
                            if (dragging.current === null || blocked || !canEdit) return
                            event.preventDefault()
                            event.dataTransfer.dropEffect = 'move'
                            setOver(row.id)
                          }}
                          onDrop={(event) => {
                            event.preventDefault()
                            if (dragging.current !== null) reorder(dragging.current, row.id)
                            dragging.current = null
                            setOver(null)
                          }}
                        >
                          {canEdit && (
                            <span
                              className="drama-shot-drag-handle"
                              draggable={!blocked}
                              title="拖动排序"
                              aria-hidden="true"
                              onDragStart={(event) => {
                                dragging.current = row.id
                                event.dataTransfer.effectAllowed = 'move'
                                event.dataTransfer.setData('text/plain', String(row.id))
                              }}
                              onDragEnd={() => {
                                dragging.current = null
                                setOver(null)
                              }}
                            >
                              <HolderOutlined />
                            </span>
                          )}
                          <Button
                            block
                            type={isActive ? 'primary' : 'text'}
                            aria-pressed={isActive}
                            disabled={dirty && !isActive}
                            onClick={() => setSelected(row.id)}
                            style={{ minWidth: 0, justifyContent: 'start' }}
                          >
                            <span className="drama-shot-btn-inner">
                              <Typography.Text ellipsis style={{ color: 'inherit' }}>
                                {index + 1}. {row.title || '未命名分镜'}
                              </Typography.Text>
                              <span className="drama-shot-duration-chip">{row.duration_seconds}s</span>
                            </span>
                          </Button>
                        </li>
                      )
                    })}
                  </ol>
                  {canEdit && (
                    <div className="drama-shot-list-foot">
                      <Button
                        size="small"
                        icon={<ArrowUpOutlined />}
                        disabled={blocked || position < 1}
                        onClick={() => reorder(current.id, ids[position - 1])}
                      >
                        上移
                      </Button>
                      <Button
                        size="small"
                        icon={<ArrowDownOutlined />}
                        disabled={blocked || position >= shots.length - 1}
                        onClick={() => reorder(current.id, ids[position + 1])}
                      >
                        下移
                      </Button>
                      <Popconfirm
                        title="删除当前分镜？"
                        okText="删除"
                        cancelText="取消"
                        disabled={blocked}
                        onConfirm={() => remove(current)}
                      >
                        <Button size="small" danger icon={<DeleteOutlined />} disabled={blocked}>
                          删除
                        </Button>
                      </Popconfirm>
                    </div>
                  )}
                  <span role="status" style={{ fontSize: 12, color: 'var(--color-muted)' }}>
                    {announcement}
                  </span>
                </div>
              </Col>
              <Col xs={24} lg={16}>
                <div className="drama-shot-inspector-card">
                  <div className="drama-shot-inspector-head">
                    <h3>{position < 0 ? '已删除分镜的草稿' : `分镜 ${position + 1}`}</h3>
                    <span className="drama-status-pill">{current.duration_seconds} 秒</span>
                  </div>
                  <ShotInspector
                    key={current.id}
                    shot={current}
                    assets={assets}
                    canEdit={canEdit && !busy}
                    canEditNow={canEditNow}
                    onDirty={(value) => setEditing(value ? current : null)}
                    onSaved={(updated) => {
                      if (!active.current || !canEditNow()) return
                      setShots((previous) => previous.map((s) => (s.id === updated.id ? updated : s)))
                      onChange()
                    }}
                    onPrompt={
                      onTask && (() => onTask('drama.prompts', { targets: [{ type: 'shot', id: current.id }] }))
                    }
                  />
                </div>
              </Col>
            </Row>
          )}
        </>
      )}
    </Space>
  )
}
