import { Alert, Modal, Space, Spin, Typography } from 'antd'
import { useCallback, useState } from 'react'
import { aiUsageApi } from '../../../api/aiUsage'
import { useAIModelSource } from '../../../hooks/useAIModelSource'
import { useLoader } from '../../../hooks/useLoader'
import { useAIConfigStore } from '../../../stores/aiConfigs'
import { videoEstimate } from '../mediaState'
import type { Shot } from '../shots'
import type { EpisodeModelBinding } from '../useEpisodeModelSettings'
import type { Access } from './PageScope'
import { useDramaSettings } from '../settings'

/** 在扣费调用前展示本次分镜数、总秒数与当前价格，提交时再核对模型实例。 */
export default function VideoConfirm({
  shots,
  binding,
  access,
  onConfirm,
  onClose,
}: {
  shots: Shot[]
  binding: EpisodeModelBinding
  access: Access
  onConfirm: (ids: number[]) => void
  onClose: () => void
}) {
  const { max_batch_video_shots: maxBatchVideos } = useDramaSettings()
  const source = useAIModelSource('video')
  const configs = useAIConfigStore((state) => state.configs)
  const [selection] = useState(() => {
    const id = binding.configFor('video')
    return {
      id,
      instance: binding.instanceFor?.('video'),
      config: configs.find(
        (cfg) => cfg.id === id || (id === null && cfg.model_type === 'video' && cfg.is_default),
      ),
    }
  })
  const seconds = shots.reduce((sum, shot) => sum + shot.duration_seconds, 0)
  const price = useLoader(
    useCallback(
      () =>
        selection.config && source === 'own'
          ? aiUsageApi.getPrice(selection.config.id, { isCurrent: access.canUseAINow })
          : Promise.resolve(null),
      [selection.config, source, access.canUseAINow],
    ),
  )
  const sameModel =
    binding.ready &&
    selection.id === binding.configFor('video') &&
    selection.instance === binding.instanceFor?.('video')
  return (
    <Modal
      open
      title="确认生成分镜视频"
      okText="确认生成"
      cancelText="取消"
      onCancel={onClose}
      okButtonProps={{
        disabled: !sameModel || price.loading || !shots.length || shots.length > maxBatchVideos || !!price.error,
      }}
      onOk={() => {
        if (
          sameModel &&
          shots.length > 0 && shots.length <= maxBatchVideos && !price.loading && !price.error &&
          selection.id === binding.configFor('video') &&
          selection.instance === binding.instanceFor?.('video') &&
          access.canUseAINow() &&
          access.canEditNow()
        ) {
          onConfirm(shots.map((shot) => shot.id))
          onClose()
        }
      }}
    >
      <Space direction="vertical" className="drama-confirm-summary" style={{ width: '100%' }}>
        <Typography.Paragraph style={{ marginBottom: 0 }}>
          本次生成 <strong>{shots.length}</strong> 条分镜，共 <strong>{seconds}</strong> 秒。单条失败不会中止其余分镜，成功结果将保留。
        </Typography.Paragraph>
        <div className="drama-confirm-grid">
          <div className="drama-confirm-stat">
            <Typography.Text type="secondary">视频模型</Typography.Text>
            <span>
              模型：{selection.config?.name ?? (source === 'owner' ? '作者授权的默认视频模型' : '默认视频模型')}
            </span>
          </div>
          <div className="drama-confirm-stat">
            <Typography.Text type="secondary">费用估算</Typography.Text>
            <span>
              预估费用：
              {price.loading ? (
                <Spin size="small" />
              ) : price.error ? (
                '价格读取失败'
              ) : (
                videoEstimate(price.data?.price, seconds, source)
              )}
            </span>
          </div>
        </div>
        <Typography.Text type="secondary">
          估算使用当前时段单价。排队跨时段、厂商实际返回时长与当前设置变化会影响结算，受理时仍会检查预算。
        </Typography.Text>
        {price.error && <Alert type="error" showIcon message={price.error} />}
        {!sameModel && <Alert type="warning" showIcon message="模型选择已变化，请关闭确认框后重新核对。" />}
        {shots.length > maxBatchVideos && <Alert type="warning" showIcon message={`一次最多生成 ${maxBatchVideos} 条分镜，请减少勾选数量。`} />}
      </Space>
    </Modal>
  )
}
