import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import MediaVideo from './MediaVideo'
it('独立海报与无海报成片使用明确地址，播放器保留原生控制和固定尺寸', () => {
  const html = renderToStaticMarkup(createElement(MediaVideo,{objectId:'video-id',posterObjectId:'poster-id',label:'第1条分镜'}))
  expect(html).toContain('poster="/api/v1/media/poster-id"')
  expect(html).toContain('width="1280" height="720"')
  expect(html).toContain('controls=""')
  expect(html).toContain('preload="metadata"')
  const exportHtml = renderToStaticMarkup(createElement(MediaVideo,{objectId:'export-id',posterObjectId:null}))
  expect(exportHtml).not.toContain('poster=')
  const original = renderToStaticMarkup(createElement(MediaVideo,{objectId:'legacy-video'}))
  expect(original).toContain('/api/v1/media/legacy-video?variant=poster')
})
