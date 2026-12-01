import { useEffect, useState, useSyncExternalStore } from 'react'
import { currentRequestGeneration, watchRequestGeneration } from '../../api/client'
import { useAuthStore } from '../../stores/auth'
import { authorizationKey, can } from '../../utils/permissions'
import { PluginSettingsController } from './pluginSettingsController'

export function watchPluginSettingsAuthorization(actorId: number, createdAt: string, controller: PluginSettingsController) {
  let previous = authorizationKey(useAuthStore.getState().user)
  return useAuthStore.subscribe(({ status, user }) => {
    if (status !== 'authenticated' || user?.id !== actorId || user.created_at !== createdAt || !can(user, 'plugins.read')) { controller.revoke(); return }
    const next = authorizationKey(user)
    if (next === previous) return
    previous = next
    controller.revokeWrites(can(user, 'plugins.update'))
    void controller.refresh()
  })
}

export function usePluginSettingsEditor(pluginId: string, actorId: number, createdAt: string) {
  const [controller] = useState(() => new PluginSettingsController(pluginId, undefined, () => {
    const { status, user } = useAuthStore.getState()
    return status === 'authenticated' && user?.id === actorId && user.created_at === createdAt && can(user, 'plugins.read')
  }, () => can(useAuthStore.getState().user, 'plugins.update')))
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
  useEffect(() => {
    controller.activate()
    const stopAuthorization = watchPluginSettingsAuthorization(actorId, createdAt, controller)
    const session = currentRequestGeneration()
    const watch = watchRequestGeneration(() => { if (currentRequestGeneration() !== session) controller.revoke() })
    void controller.refresh()
    return () => { stopAuthorization(); watch.dispose(); controller.deactivate() }
  }, [actorId, createdAt, controller])
  return { state, controller }
}
