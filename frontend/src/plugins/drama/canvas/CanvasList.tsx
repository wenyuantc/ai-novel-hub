import { Alert, Button, Empty, Form, Input, List, Modal, Popconfirm, Space, Spin, Tag, Typography } from 'antd'
import dayjs from 'dayjs'
import { useCallback, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { errorMessage } from '../../../api/client'
import { StudioPanel } from '../../../components/StudioUI'
import { useLoader } from '../../../hooks/useLoader'
import type { Access } from '../components/PageScope'
import { canvasApi } from './api'
import { MAX_CANVASES_PER_SERIES } from './model'
import type { CanvasSummary } from './types'

export default function CanvasList({ pid, sid, access }: { pid: number; sid: number; access: Access }) {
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
    if (!access.canEditNow() || busy) return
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
  if (!data) return <Spin />

  const reachedLimit = data.length >= MAX_CANVASES_PER_SERIES

  return (
    <StudioPanel>
      <Space wrap style={{ width: '100%', justifyContent: 'space-between', marginBottom: 12 }}>
        <Typography.Text type="secondary">
          在无限画布上自由组合文本、图片、视频节点与剧内素材，用于前期试拍与创意探索（已建 {data.length}/{MAX_CANVASES_PER_SERIES} 张）。
        </Typography.Text>
        {access.canEdit && (
          <Button type="primary" disabled={reachedLimit} onClick={openCreate}>
            {reachedLimit ? `已达上限（${MAX_CANVASES_PER_SERIES}）` : '新建画布'}
          </Button>
        )}
      </Space>
      {failure && <Alert type="error" showIcon message={failure} style={{ marginBottom: 12 }} />}
      <List
        dataSource={data}
        locale={{ emptyText: <Empty description="还没有画布，新建一张开始自由创作" /> }}
        renderItem={(item) => (
          <List.Item
            key={item.id}
            actions={[
              <Link key="open" to={`${basePath}/${item.id}`}>
                打开画布
              </Link>,
              ...(access.canEdit
                ? [
                    <Button key="rename" type="link" size="small" onClick={() => openRename(item)}>
                      重命名
                    </Button>,
                    <Popconfirm
                      key="del"
                      title="删除画布及其节点与历史结果？"
                      onConfirm={() => void handleDelete(item.id)}
                    >
                      <Button type="link" size="small" danger>
                        删除
                      </Button>
                    </Popconfirm>,
                  ]
                : []),
            ]}
          >
            <List.Item.Meta
              title={<Link to={`${basePath}/${item.id}`}>{item.name}</Link>}
              description={
                <Space size={8} wrap>
                  <Tag>{item.node_count} 个节点</Tag>
                  <Typography.Text type="secondary">
                    更新于 {dayjs(item.updated_at).format('YYYY-MM-DD HH:mm')}
                  </Typography.Text>
                </Space>
              }
            />
          </List.Item>
        )}
      />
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
