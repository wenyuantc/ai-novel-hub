import { useCallback, useEffect, useRef, useState } from 'react'
import { errorMessage } from '../../../api/client'
import { useLoader } from '../../../hooks/useLoader'
import { useAIConfigStore } from '../../../stores/aiConfigs'
import { canvasApi } from './api'
import {
  CANVAS_MODEL_SLOTS,
  confirmCanvasModel,
  slotModelType,
  type CanvasModelBinding,
  type CanvasModelIds,
  type CanvasModelSlot,
} from './canvasModels'

export interface CanvasModelSettingsState {
  values: CanvasModelIds | null
  ready: boolean
  saving: boolean
  unavailable: readonly CanvasModelSlot[]
  error: string
  reload: () => void
  change: (slot: CanvasModelSlot, id: number | null) => Promise<void>
  binding: CanvasModelBinding
}

/** 管理当前画布的个人模型偏好（主槽位 + 音频配乐/音效子槽位），携带跨设备核验与实例防误扣费守卫。 */
export function useCanvasModelSettings(
  cid: number,
  enabled: boolean,
  current: () => boolean,
): CanvasModelSettingsState {
  const prefs = useLoader(
    useCallback(
      () => (enabled && current() ? canvasApi.getModels(cid, current) : Promise.resolve(null)),
      [cid, enabled, current],
    ),
  )
  const catalog = useAIConfigStore((s) => s.configs)
  const loaded = useAIConfigStore((s) => s.loaded)
  const loadingCatalog = useAIConfigStore((s) => s.loading)
  const loadCatalog = useAIConfigStore((s) => s.load)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const writing = useRef(false)
  const attempted = useRef('')
  const values = prefs.data ?? null

  const unavailable = CANVAS_MODEL_SLOTS.filter(
    (slot) => values && loaded && confirmCanvasModel(values, slot, catalog) === undefined,
  )
  const mismatch = unavailable.map((slot) => `${slot}:${values?.[slot]}`).join('/')
  const reloadPrefs = prefs.reload

  useEffect(() => {
    if (!mismatch) {
      attempted.current = ''
      return
    }
    if (prefs.loading || loadingCatalog || saving || !current() || attempted.current === mismatch) return
    attempted.current = mismatch
    // 另一台设备可能刚选择了新添加的配置：目录失配时自动核对两端一次，避免静默回退错误计费账号。
    void loadCatalog(true)
      .catch((err) => {
        if (current()) setSaveError(errorMessage(err))
      })
      .finally(() => {
        if (current() && !writing.current) reloadPrefs()
      })
  }, [mismatch, loadCatalog, loadingCatalog, current, prefs.loading, saving, reloadPrefs])

  const reload = useCallback(() => {
    attempted.current = ''
    setSaveError('')
    reloadPrefs()
  }, [reloadPrefs])

  const ready = enabled && Boolean(values) && loaded && !prefs.loading && !prefs.error && !saving

  const configFor = useCallback(
    (slot: CanvasModelSlot) => {
      if (!ready || !values || writing.current || !current()) return undefined
      return confirmCanvasModel(values, slot, useAIConfigStore.getState().configs)
    },
    [ready, values, current],
  )

  const instanceFor = useCallback(
    (slot: CanvasModelSlot) => {
      const id = configFor(slot)
      if (id === undefined) return undefined
      const modelType = slotModelType(slot)
      const seen = catalog.find(
        (config) => config.id === id || (id === null && config.model_type === modelType && config.is_default),
      )
      const currentCatalog = useAIConfigStore.getState().configs
      return seen && currentCatalog.some((config) => config.id === seen.id && config.instance_key === seen.instance_key)
        ? seen.instance_key
        : undefined
    },
    [configFor, catalog],
  )

  const change = useCallback(
    async (slot: CanvasModelSlot, id: number | null) => {
      if (!ready || !current() || writing.current || (values?.[slot] ?? null) === id) return
      writing.current = true
      setSaving(true)
      setSaveError('')
      try {
        const modelType = slotModelType(slot)
        const seen = catalog.find((config) => config.id === id && config.model_type === modelType)
        if (
          id !== null &&
          (!seen ||
            !useAIConfigStore
              .getState()
              .configs.some((config) => config.id === id && config.instance_key === seen.instance_key))
        ) {
          throw new Error('模型配置已变化，请刷新后重新选择。')
        }
        const updated = await canvasApi.setModel(cid, slot, id, current, seen?.instance_key)
        if (current()) prefs.setData(() => updated, { invalidatePending: true })
      } catch (err) {
        if (current()) {
          setSaveError(`画布模型选择未确认，正在重新读取。${errorMessage(err)}`)
          reloadPrefs()
        }
      } finally {
        writing.current = false
        if (current()) setSaving(false)
      }
    },
    [ready, current, values, catalog, cid, prefs, reloadPrefs],
  )

  return {
    values,
    ready,
    saving,
    unavailable,
    error: prefs.error || saveError,
    reload,
    change,
    binding: { ready, saving, unavailable, configFor, instanceFor, reload },
  }
}
