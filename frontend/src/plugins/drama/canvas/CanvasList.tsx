import {
  ArrowRightOutlined,
  DeleteOutlined,
  EditOutlined,
  PartitionOutlined,
  PlusOutlined,
} from '@ant-design/icons'
import { Alert, Button, Form, Input, Modal, Popconfirm, Space, Spin, Tag } from 'antd'
import dayjs from 'dayjs'
import { useCallback, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { errorMessage } from '../../../api/client'
import { StudioPanel } from '../../../components/StudioUI'
import { useLoader } from '../../../hooks/useLoader'
import type { Access } from '../components/PageScope'
import { canvasApi } from './api'
import { useDramaSettings } from '../settings'
import type { CanvasSummary } from './types'

export default function CanvasList({ pid, sid, access }: { pid: number; sid: number; access: Access }) {
  const settings = useDramaSettings()
  const { data, error, reload } = useLoader(useCallback(() => canvasApi.list(sid), [sid]))
  const [creating, setCreating] = useState(false)
  const [renaming, setRenaming] = useState<CanvasSummary | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [form] = Form.useForm<{ name: string }>()
  const navigate = useNavigate()
  const basePath = `/projects/${pid}/features/drama/${sid}/canvas`

  const openCreate = () => {
    setFailure('')
    form.setFieldsValue({ name: '' })
    setCreating(true)
  }

  const openRename = (item: CanvasSummary) => {
    setFailure('')
    form.setFieldsValue({ name: item.name })
    setRenaming(item)
  }

  const handleCreate = async () => {
    if (!access.canEditNow() || busy || (data?.length ?? 0) >= settings.max_canvases_per_series) return
    const values = await form.validateFields()
    const name = values.name.trim()
    if (!name) return
    setBusy(true)
    setFailure('')
    try {
      const created = await canvasApi.create(sid, name)
      if (!access.canEditNow()) return
      setCreating(false)
      navigate(`${basePath}/${created.id}`)
    } catch (e) {
      if (access.canEditNow()) setFailure(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const handleRename = async () => {
    if (!renaming || !access.canEditNow() || busy) return
    const values = await form.validateFields()
    const name = values.name.trim()
    if (!name) return
    setBusy(true)
    setFailure('')
    try {
      await canvasApi.rename(renaming.id, name, renaming.revision)
      if (!access.canEditNow()) return
      setRenaming(null)
      reload()
    } catch (e) {
      if (access.canEditNow()) {
        setFailure(errorMessage(e))
        reload()
      }
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async (id: number) => {
    if (!access.canEditNow() || busy) return
    setBusy(true)
    setFailure('')
    try {
      await canvasApi.remove(id)
      if (access.canEditNow()) reload()
    } catch (e) {
      if (access.canEditNow()) setFailure(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  if (error) {
    return (
      <Alert
        type="error"
        showIcon
        message={error}
        action={<Button onClick={reload}>重新加载</Button>}
      />
    )
  }
  if (!data)
    return (
      <div className="drama-loading-box">
        <Spin />
      </div>
    )

  const reachedLimit = data.length >= settings.max_canvases_per_series
  const quotaPercent = Math.min(100, Math.round((data.length / settings.max_canvases_per_series) * 100))

  return (
    <StudioPanel>
      <div className="drama-canvas-banner">
        <div className="drama-canvas-banner-info">
          <p className="drama-canvas-banner-desc">
            在无限画布上自由组合文本、图片、视频节点与剧内素材，用于前期试拍与创意探索。
          </p>
          <div className="drama-canvas-quota">
            <span>
              已建 {data.length} / {settings.max_canvases_per_series} 张
            </span>
            <div className="drama-canvas-quota-bar" aria-hidden="true">
              <div className="drama-canvas-quota-fill" style={{ width: `${quotaPercent}%` }} />
            </div>
          </div>
        </div>
        {access.canEdit && (
          <Button type="primary" icon={<PlusOutlined />} disabled={reachedLimit} onClick={openCreate}>
            {reachedLimit ? `已达上限（${settings.max_canvases_per_series}）` : '新建画布'}
          </Button>
        )}
      </div>
      {failure && <Alert type="error" showIcon message={failure} className="drama-alert-gap" />}
      {data.length === 0 ? (
        <div className="drama-empty-panel" role="status">
          <PartitionOutlined aria-hidden="true" />
          <h3>还没有画布</h3>
          <p>新建一张无限画布，自由连接角色素材、提示词与生图生视频节点进行创意探索。</p>
          {access.canEdit && (
            <Button type="primary" icon={<PlusOutlined />} disabled={reachedLimit} onClick={openCreate}>
              新建画布
            </Button>
          )}
        </div>
      ) : (
        <div className="drama-canvas-grid">
          {data.map((item) => (
            <article key={item.id} className="drama-canvas-card">
              <div className="drama-canvas-card-preview">
                <span className="drama-canvas-card-icon" aria-hidden="true">
                  <PartitionOutlined />
                </span>
                <Tag>{item.node_count} 个节点</Tag>
              </div>
              <div className="drama-canvas-card-body">
                <h3 className="drama-canvas-card-name">
                  <Link to={`${basePath}/${item.id}`}>{item.name}</Link>
                </h3>
                <p className="drama-canvas-card-time">
                  更新于 {dayjs(item.updated_at).format('YYYY-MM-DD HH:mm')}
                </p>
              </div>
              <footer className="drama-canvas-card-foot">
                <Link to={`${basePath}/${item.id}`} className="drama-canvas-open-btn">
                  打开画布
                  <ArrowRightOutlined aria-hidden="true" />
                </Link>
                {access.canEdit && (
                  <Space size={4}>
                    <Button
                      type="text"
                      size="small"
                      icon={<EditOutlined />}
                      onClick={() => openRename(item)}
                    >
                      重命名
                    </Button>
                    <Popconfirm
                      title="删除画布及其节点与历史结果？"
                      okText="删除"
                      cancelText="取消"
                      onConfirm={() => void handleDelete(item.id)}
                    >
                      <Button type="text" size="small" danger icon={<DeleteOutlined />}>
                        删除
                      </Button>
                    </Popconfirm>
                  </Space>
                )}
              </footer>
            </article>
          ))}
        </div>
      )}
      <Modal
        open={creating}
        title="新建画布"
        okText="创建并进入"
        cancelText="取消"
        confirmLoading={busy}
        onCancel={() => setCreating(false)}
        onOk={() => void handleCreate()}
      >
        <Form form={form} layout="vertical">
          <Form.Item
            name="name"
            label="画布名称"
            rules={[
              { required: true, whitespace: true, message: '请输入画布名称' },
              { max: 100, message: '名称不能超过 100 字' },
            ]}
          >
            <Input placeholder="例如：角色定妆探索 / 第一场分镜试拍" maxLength={100} autoFocus />
          </Form.Item>
        </Form>
      </Modal>
      <Modal
        open={renaming !== null}
        title="重命名画布"
        okText="保存"
        cancelText="取消"
        confirmLoading={busy}
        onCancel={() => setRenaming(null)}
        onOk={() => void handleRename()}
      >
        <Form form={form} layout="vertical">
          <Form.Item
            name="name"
            label="画布名称"
            rules={[
              { required: true, whitespace: true, message: '请输入画布名称' },
              { max: 100, message: '名称不能超过 100 字' },
            ]}
          >
            <Input maxLength={100} autoFocus />
          </Form.Item>
        </Form>
      </Modal>
    </StudioPanel>
  )
}
