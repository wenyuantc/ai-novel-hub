import { useState } from 'react'
import { buildUrl } from '../../api/client'

interface Props { objectId: string; posterObjectId?: string | null; label?: string; className?: string; width?: number; height?: number }

function VideoContent({ objectId, posterObjectId, label, className, width = 1280, height = 720 }: Props) {
  const [failed, setFailed] = useState(false)
  if (failed) return <span role="status">文件暂不可用</span>
  const path = '/media/' + encodeURIComponent(objectId)
  return <video aria-label={label} className={className} style={{ maxWidth: '100%' }}
    src={buildUrl(path)} poster={posterObjectId === null ? undefined : posterObjectId ? buildUrl('/media/' + encodeURIComponent(posterObjectId)) : buildUrl(path, { variant: 'poster' })} width={width} height={height}
    controls playsInline preload="metadata" {...{ loading: 'lazy' }} onError={() => setFailed(true)} />
}

export default function MediaVideo(props: Props) {
  if (!props.objectId) return <span role="status">文件暂不可用</span>
  return <VideoContent key={props.objectId} {...props} />
}
