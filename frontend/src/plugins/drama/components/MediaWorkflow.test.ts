import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ReferencePreview from './ReferencePreview'
import VideoConfirm from './VideoConfirm'
import VideoVersions from './VideoVersions'
import type { ShotReferences, ShotVideo } from '../mediaApi'
import type { Shot } from '../shots'
import type { EpisodeModelBinding } from '../useEpisodeModelSettings'
import type { Access } from './PageScope'
import { useAIConfigStore } from '../../../stores/aiConfigs'
import type { AIConfig } from '../../../api/types'

const state = vi.hoisted(() => ({data:null as unknown, buttons:new Map<string,()=>void>(), confirm:undefined as (()=>void)|undefined, maxBatchVideos:30, maxVideos:10}))
vi.mock('../settings', async (original) => {
  const actual = await original<typeof import('../settings')>()
  return { ...actual, useDramaSettings: () => ({ ...actual.DEFAULT_DRAMA_SETTINGS, max_batch_video_shots: state.maxBatchVideos, max_videos_per_shot: state.maxVideos }) }
})
vi.mock('../../../hooks/useLoader', () => ({useLoader:() => ({data:state.data,error:null,loading:false,reload:vi.fn()})}))
vi.mock('../../../hooks/useAIModelSource', () => ({useAIModelSource:() => 'own'}))
vi.mock('antd', () => {
  const text = ({children}:{children?:ReactNode}) => createElement('span',null,children)
  return {
    Alert:({message,description}:{message:string;description?:string}) => createElement('div',{role:'alert'},message,description),
    Button:({children,onClick,disabled}:{children?:ReactNode;onClick:()=>void;disabled:boolean}) => {if (!disabled && typeof children === 'string') state.buttons.set(children,onClick); return createElement('button',{disabled},children)},
    Empty:({description}:{description:string}) => createElement('p',null,description),
    Popconfirm:({children}:{children:ReactNode}) => createElement('div',null,children),
    Space:text, Tag:text, Spin:() => createElement('span',null,'载入中'),
    Typography:{Title:text,Paragraph:text,Text:text},
    Modal:({children,title,onOk,okButtonProps}:{children:ReactNode;title:string;onOk:()=>void;okButtonProps:{disabled:boolean}}) => {state.confirm=okButtonProps.disabled ? undefined : onOk;return createElement('section',{'aria-label':title},children)},
  }
})
beforeEach(() => {
  state.buttons.clear(); state.confirm=undefined
  state.maxBatchVideos=30; state.maxVideos=10
  useAIConfigStore.setState({configs:[{id:3,model_type:'video',name:'所选模型',instance_key:'instance-3'} as AIConfig],loaded:true})
})
describe('视频制作界面', () => {
  it('展示服务端参考图顺序、缺图、丢弃清单与替换后的真实提示词', () => {
    state.data = {references:[{image_id:1,media_object_id:'scene-image',number:1,name:'庭院'},{image_id:2,media_object_id:'look-image',number:2,name:'小云·常服'}],missing:[{name:'折扇'}],dropped:[{name:'夜景'}],max_reference_images:2,prompt:'@图片1庭院中，@图片2小云·常服转身'} as ShotReferences
    const html=renderToStaticMarkup(createElement(ReferencePreview,{shotId:5,configId:3,current:()=>true}))
    for (const text of ['scene-image?variant=thumb','图片 1','小云·常服','缺少图片：折扇','超过模型上限，将不发送：夜景','@图片1庭院中','当前模型最多接受 2 张','实际发送的视频提示词']) expect(html).toContain(text)
  })
  it('只读参考预览展示完整素材，不暗示已选择或读取私人模型', () => {
    state.data = {references:[{image_id:1,media_object_id:'scene-image',number:1,name:'庭院'}],missing:[{name:'折扇'}],dropped:[],max_reference_images:null,prompt:'@图片1庭院中转身'}
    const html=renderToStaticMarkup(createElement(ReferencePreview,{shotId:5,current:()=>true}))
    expect(html).toContain('当前素材参考图，生成时按所选模型上限处理')
    expect(html).toContain('<summary>视频提示词</summary>')
    expect(html).toContain('scene-image?variant=thumb')
    expect(html).toContain('缺少图片：折扇')
    expect(html).not.toContain('当前模型最多接受')
    expect(html).not.toContain('实际发送的视频提示词')
  })
  it('只读用户可播放、看到失败原因与生成参数，写操作只给编辑者', async () => {
    const versions:ShotVideo[]=[{id:1,shot_id:5,status:'ready',media_object_id:'video-one',poster_object_id:'poster-one',duration_ms:4000,error_message:'',is_selected:false,created_at:'2026-11-28T10:00:00Z',params:{prompt:'转身'}},{id:2,shot_id:5,status:'failed',media_object_id:null,poster_object_id:null,duration_ms:null,is_selected:false,created_at:'2026-11-28T10:01:00Z',error_message:'视频服务额度不足',params:{}}]
    const update=vi.fn(async()=>{})
    const read=renderToStaticMarkup(createElement(VideoVersions,{versions,canEdit:false,pending:false,update}))
    expect(read).toContain('video-one'); expect(read).toContain('poster-one'); expect(read).toContain('视频服务额度不足');expect(read).not.toContain('用于成片')
    renderToStaticMarkup(createElement(VideoVersions,{versions,canEdit:true,pending:false,update}))
    await state.buttons.get('用于成片')?.()
    expect(update).toHaveBeenCalledWith(versions[0],false)
  })
  it('批量确认展示条数、总时长与预估费用，模型实例变化后点击不提交', () => {
    state.data={price:{currency:'CNY',per_video_second:'0.2',input_per_million:null,output_per_million:null,per_image:null}}
    let selected=3
    let instance='instance-3'
    const binding:EpisodeModelBinding={ready:true,configFor:()=>selected,instanceFor:()=>instance}
    const confirm=vi.fn()
    const props={shots:[{id:5,duration_seconds:4},{id:7,duration_seconds:8}] as Shot[],binding,access:{canUseAINow:()=>true,canEditNow:()=>true} as Access,onConfirm:confirm,onClose:vi.fn()}
    const html=renderToStaticMarkup(createElement(VideoConfirm,props))
    expect(html).toContain('<strong>2</strong>');expect(html).toContain('<strong>12</strong>');expect(html).toContain('2.4000 CNY')
    state.confirm?.();expect(confirm).toHaveBeenCalledWith([5,7])
    confirm.mockClear();selected=9;instance='different-instance'
    state.confirm?.();expect(confirm).not.toHaveBeenCalled()
  })

  it('批次配置降低后禁用超量确认，调大后可以提交超过旧30条的批次', () => {
    state.data={price:null}
    const confirm=vi.fn()
    const props={shots:Array.from({length:35}, (_,index)=>({id:index+1,duration_seconds:4})) as Shot[],binding:{ready:true,configFor:()=>3,instanceFor:()=> 'instance-3'},access:{canUseAINow:()=>true,canEditNow:()=>true} as Access,onConfirm:confirm,onClose:vi.fn()}
    state.maxBatchVideos=4
    const html=renderToStaticMarkup(createElement(VideoConfirm,props))
    expect(html).toContain('一次最多生成 4 条分镜')
    expect(state.confirm).toBeUndefined()
    state.maxBatchVideos=40
    renderToStaticMarkup(createElement(VideoConfirm,props))
    state.confirm?.()
    expect(confirm).toHaveBeenCalledWith(props.shots.map(({id})=>id))
  })

  it('视频版本超出新限额仍完整展示和允许删除，只提示先清理再新增', () => {
    state.maxVideos=1
    const versions = [1,2].map((id)=>({id,shot_id:5,status:'failed',media_object_id:null,poster_object_id:null,duration_ms:null,is_selected:false,created_at:'2026-11-28T10:01:00Z',error_message:'可删除的历史',params:{}})) as ShotVideo[]
    const html=renderToStaticMarkup(createElement(VideoVersions,{versions,canEdit:true,pending:false,update:vi.fn()}))
    expect(html).toContain('已达 1 个版本上限')
    expect((html.match(/可删除的历史/g)??[])).toHaveLength(2)
    expect((html.match(/删除版本/g)??[])).toHaveLength(2)
  })
})
