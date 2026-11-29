import { Alert, Button, Empty, Spin, Typography } from 'antd'
import { useCallback } from 'react'
import MediaImage from '../../../components/media/MediaImage'
import { useLoader } from '../../../hooks/useLoader'
import { dramaMediaApi } from '../mediaApi'

/** 预览直接读取服务端用于生成的同一份参考图顺序与提示词。 */
export default function ReferencePreview({ shotId, configId, current }: { shotId: number; configId?: number | null; current: () => boolean }) {
  const loaded = useLoader(useCallback(() => dramaMediaApi.references(shotId, configId, current), [shotId, configId, current]))
  if (!loaded.data) return loaded.error ? <Alert type="error" message={loaded.error} action={<Button onClick={loaded.reload}>重试参考图</Button>} /> : <Spin aria-label="读取参考图" />
  const value = loaded.data
  const modelPreview = value.max_reference_images !== null
  return <>
    <Typography.Title level={3}>生成参考图</Typography.Title>
    <p>{modelPreview ? <>按下列顺序发送，当前模型最多接受 {value.max_reference_images} 张。</> : '当前素材参考图，生成时按所选模型上限处理'}</p>
    {loaded.error && <Alert type="error" message={loaded.error} />}
    <div className="drama-reference-grid">
      {value.references.map((image) => <figure key={image.image_id}>
        <MediaImage objectId={image.media_object_id} variant="thumb" alt={image.name} loading="lazy" />
        <figcaption>图片 {image.number} · {image.name}</figcaption>
      </figure>)}
    </div>
    {!value.references.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未使用参考图" />}
    {value.missing.length > 0 && <Alert type="warning" showIcon message={'缺少图片：' + value.missing.map((row) => row.name).join('、')} description="可回到资产页生成、上传并选用图片。" />}
    {value.dropped.length > 0 && <Alert type="warning" showIcon message={'超过模型上限，将不发送：' + value.dropped.map((row) => row.name).join('、')} />}
    <details><summary>{modelPreview ? '实际发送的视频提示词' : '视频提示词'}</summary><p className="drama-pre-wrap">{value.prompt}</p></details>
  </>
}
