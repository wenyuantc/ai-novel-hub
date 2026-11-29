import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAuthStore } from '../../stores/auth'
import { dramaMediaApi } from './mediaApi'
import { dramaAssetApi } from './assetApi'
import { dramaApi } from './api'
const actor = {id:7,username:'作者',is_admin:false,is_super_admin:false,effective_permissions:[],authorization_revision:1,roles:[],created_at:'2026-11-17T12:00:00Z'}
const fetcher = vi.fn<(url: RequestInfo | URL, options?: RequestInit) => Promise<Response>>(async () => new Response('{}'))
beforeEach(() => {useAuthStore.setState({status:'authenticated',user:actor}); vi.stubGlobal('fetch',fetcher)})
afterEach(() => {useAuthStore.setState({status:'anonymous',user:null}); vi.unstubAllGlobals(); fetcher.mockClear()})
it('图片上传与小说带入使用素材类型和原编辑身份，multipart不强制Content-Type', async () => {
  const file = new File(['image'],'scene.png',{type:'image/png'})
  await dramaAssetApi.uploadImage('scene',9,file,()=>true)
  await dramaAssetApi.fromNovel('look',10,()=>true)
  await dramaAssetApi.images('prop',11)
  expect(fetcher.mock.calls[0]).toEqual(['/api/v1/plugins/drama/assets/scene/9/images/upload',expect.objectContaining({method:'POST',body:expect.any(FormData),headers:expect.objectContaining({'X-Editor-Actor-Id':'7'})})])
  const options = fetcher.mock.calls[0][1] as unknown as RequestInit
  expect(new Headers(options.headers).has('Content-Type')).toBe(false)
  expect((options.body as FormData).get('file')).toEqual(file)
  expect(fetcher.mock.calls[1][0]).toBe('/api/v1/plugins/drama/assets/look/10/images/from-novel')
  expect(fetcher.mock.calls[2][0]).toBe('/api/v1/plugins/drama/assets/prop/11/images')
})
it('参考预览使用当前视频模型，视频和成片记录查询保留所属剧集', async () => {
  await dramaMediaApi.references(4,3,()=>true)
  await dramaMediaApi.videos(2)
  await dramaMediaApi.selectVideo(15)
  await dramaMediaApi.deleteVideo(16)
  await dramaMediaApi.exports(2)
  await dramaMediaApi.deleteExport(8)
  expect(fetcher.mock.calls.map((call) => call[0])).toEqual([
    '/api/v1/plugins/drama/shots/4/references?ai_config_id=3','/api/v1/plugins/drama/episodes/2/videos',
    '/api/v1/plugins/drama/shot-videos/15','/api/v1/plugins/drama/shot-videos/16',
    '/api/v1/plugins/drama/episodes/2/exports','/api/v1/plugins/drama/exports/8',
  ])
  expect(fetcher.mock.calls[2][1]).toEqual(expect.objectContaining({method:'PATCH',body:'{"is_selected":true}',headers:expect.objectContaining({'X-Editor-Actor-Id':'7'})}))
})
it('保存模型选择与发起生成携带所见配置实例，合成保留镜头勾选顺序', async () => {
  await dramaApi.setEpisodeModel(2,'video',3,()=>true,'seen-instance')
  await dramaApi.task(1,2,'drama.video',{shot_ids:[5,4],ai_config_id:3,expected_config_instance_key:'seen-instance'})
  await dramaApi.task(1,2,'drama.merge',{shot_ids:[5,4]})
  expect(fetcher.mock.calls[0][1]).toEqual(expect.objectContaining({body:'{"video":3,"expected_instances":{"video":"seen-instance"}}'}))
  expect(fetcher.mock.calls[1][1]).toEqual(expect.objectContaining({body:'{"shot_ids":[5,4],"ai_config_id":3,"expected_config_instance_key":"seen-instance","kind":"drama.video"}'}))
  expect(fetcher.mock.calls[2][1]).toEqual(expect.objectContaining({body:'{"shot_ids":[5,4],"kind":"drama.merge"}'}))
})
