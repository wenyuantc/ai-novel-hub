import { useEffect, useSyncExternalStore } from 'react'
import type { AgentPageContext } from '../api/types'

type Context = { projectId: number; value: Omit<AgentPageContext, 'route'> }
let current: Context | null = null
const listeners = new Set<() => void>()
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
const snapshot = () => current

/** 选区与画布选中节点仅保留在当前页面内存中，卸载即清除；发送时才附带到本轮请求。 */
export function usePublishAgentContext(projectId: number, value: Omit<AgentPageContext, 'route'>) {
  const { chapter_id, outline_id, character_id, selection, drama_series_id, drama_canvas_id, selected_node_ids } = value
  const selectedKey = selected_node_ids && selected_node_ids.length > 0 ? selected_node_ids.slice(0, 50).join(',') : ''
  useEffect(() => {
    const normalizedNodes = selectedKey ? selectedKey.split(',').filter(Boolean) : undefined
    const next: Context = {
      projectId,
      value: {
        chapter_id,
        outline_id,
        character_id,
        selection: selection ? Array.from(selection).slice(0, 2000).join('') : undefined,
        drama_series_id,
        drama_canvas_id,
        selected_node_ids: normalizedNodes,
      },
    }
    current = next
    listeners.forEach((fn) => fn())
    return () => {
      if (current === next) { current = null; listeners.forEach((fn) => fn()) }
    }
  }, [projectId, chapter_id, outline_id, character_id, selection, drama_series_id, drama_canvas_id, selectedKey])
}
export function useAgentPageContext(projectId: number, route: string): AgentPageContext {
  const context = useSyncExternalStore(subscribe, snapshot, () => null)
  const chapterMatch = route.match(/^\/projects\/(\d+)\/chapters\/(\d+)$/)
  const canvasMatch = route.match(/^\/projects\/(\d+)\/drama\/(\d+)\/canvas\/(\d+)$/)
  return {
    route,
    ...(chapterMatch && Number(chapterMatch[1]) === projectId ? { chapter_id: Number(chapterMatch[2]) } : {}),
    ...(canvasMatch && Number(canvasMatch[1]) === projectId
      ? { drama_series_id: Number(canvasMatch[2]), drama_canvas_id: Number(canvasMatch[3]) }
      : {}),
    ...(context?.projectId === projectId ? context.value : {}),
  }
}
