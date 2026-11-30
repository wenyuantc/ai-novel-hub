import { Alert, Checkbox, Modal, Radio, Select, Space, Typography } from 'antd'
import { useMemo, useState } from 'react'
import { errorMessage } from '../../../api/client'
import { canvasApi } from './api'
import { findPromoteTarget, promoteTargetsForNode } from './taskState'
import type { CanvasNode, CanvasSources } from './types'

export interface CanvasWritebackModalProps {
  open: boolean
  mode: 'media' | 'episode_shots'
  canvasId: number
  node: CanvasNode
  resultId?: number | null
  sources: CanvasSources | null
  onClose: () => void
  onSuccess: (msg: string) => void
}

export default function CanvasWritebackModal({
  open,
  mode,
  canvasId,
  node,
  resultId = null,
  sources,
  onClose,
  onSuccess,
}: CanvasWritebackModalProps) {
  const mediaGroups = useMemo(() => promoteTargetsForNode(node.type, sources), [node.type, sources])
  const episodes = useMemo(() => sources?.episodes ?? [], [sources])

  const [selectedTarget, setSelectedTarget] = useState<string | undefined>(
    () => mediaGroups[0]?.options[0]?.value,
  )
  const [selectImmediately, setSelectImmediately] = useState(true)
  const [episodeId, setEpisodeId] = useState<number | undefined>(() => episodes[0]?.id)
  const [writeMode, setWriteMode] = useState<'append' | 'replace'>('append')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const handleOk = async () => {
    setError('')
    setSubmitting(true)
    try {
      if (mode === 'episode_shots') {
        if (!episodeId) {
          setError('请先选择目标剧集')
          return
        }
        const out = await canvasApi.writebackEpisodeShots(canvasId, node.id, {
          episode_id: episodeId,
          mode: writeMode,
        })
        onSuccess(
          `已将 ${out.created_shot_ids.length} 条分镜${writeMode === 'replace' ? '覆盖' : '追加'}写入剧集（当前共 ${out.total_shots} 镜）`,
        )
        onClose()
        return
      }

      if (!selectedTarget) {
        setError('请先选择目标素材或分镜')
        return
      }
      const target = findPromoteTarget(mediaGroups, selectedTarget)
      if (!target) {
        setError('未找到所选目标')
        return
      }
      if (node.type === 'video' && target.target_type === 'shot') {
        await canvasApi.writebackShot(canvasId, node.id, {
          target_type: 'shot',
          target_id: target.target_id,
          result_id: resultId,
          select: selectImmediately,
        })
      } else if (
        node.type === 'image' &&
        (target.target_type === 'look' || target.target_type === 'scene' || target.target_type === 'prop')
      ) {
        await canvasApi.writebackAsset(canvasId, node.id, {
          target_type: target.target_type,
          target_id: target.target_id,
          result_id: resultId,
          select: selectImmediately,
        })
      } else {
        setError('目标类型与当前节点不匹配')
        return
      }
      onSuccess(
        selectImmediately
          ? `已回写至「${target.label}」并立即设为当前主版本`
          : `已存为「${target.label}」的新备选版本`,
      )
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      open={open}
      title={mode === 'episode_shots' ? '批量回写分镜至剧集' : '回写画布结果至剧内资产 / 分镜'}
      okText="确认回写"
      cancelText="取消"
      confirmLoading={submitting}
      okButtonProps={{
        disabled: mode === 'episode_shots' ? episodes.length === 0 : mediaGroups.length === 0,
      }}
      onCancel={onClose}
      onOk={() => void handleOk()}
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        {error && <Alert type="error" showIcon message={error} />}
        {mode === 'episode_shots' ? (
          episodes.length === 0 ? (
            <Alert type="warning" showIcon message="当前短剧尚无剧集，请先在短剧详情页新建剧集。" />
          ) : (
            <>
              <div>
                <Typography.Text strong>选择目标剧集</Typography.Text>
                <Select
                  style={{ width: '100%', marginTop: 6 }}
                  value={episodeId}
                  onChange={setEpisodeId}
                  options={episodes.map((ep) => ({
                    value: ep.id,
                    label: `第 ${ep.number} 集 · ${ep.title}（现有 ${ep.shot_count} 镜）`,
                  }))}
                />
              </div>
              <div>
                <Typography.Text strong>写入方式</Typography.Text>
                <div style={{ marginTop: 6 }}>
                  <Radio.Group
                    value={writeMode}
                    onChange={(e) => setWriteMode(e.target.value)}
                    options={[
                      { value: 'append', label: '追加至现有分镜末尾（推荐）' },
                      { value: 'replace', label: '清空并覆盖该集原有分镜' },
                    ]}
                  />
                </div>
              </div>
            </>
          )
        ) : mediaGroups.length === 0 ? (
          <Alert
            type="warning"
            showIcon
            message={
              node.type === 'image'
                ? '当前短剧尚无可回写的角色造型、场景或道具。'
                : '当前短剧尚无可回写的剧集分镜。'
            }
          />
        ) : (
          <>
            <div>
              <Typography.Text strong>
                选择目标{node.type === 'image' ? '造型 / 场景 / 道具' : '剧集分镜'}
              </Typography.Text>
              <Select
                showSearch
                optionFilterProp="label"
                style={{ width: '100%', marginTop: 6 }}
                value={selectedTarget}
                onChange={setSelectedTarget}
                options={mediaGroups}
                placeholder="请选择回写目标"
              />
            </div>
            <Checkbox
              checked={selectImmediately}
              onChange={(e) => setSelectImmediately(e.target.checked)}
            >
              立即选定为该{node.type === 'image' ? '资产的当前主图' : '分镜的当前主视频'}（媒体以独立副本隔离存储）
            </Checkbox>
          </>
        )}
      </Space>
    </Modal>
  )
}
