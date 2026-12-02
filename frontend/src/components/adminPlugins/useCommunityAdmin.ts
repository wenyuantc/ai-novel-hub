import { useEffect, useState, useSyncExternalStore } from 'react'
import { currentRequestGeneration, watchRequestGeneration } from '../../api/client'
import { useAuthorizationScope } from '../../hooks/useAuthorizationScope'
import { useAuthStore } from '../../stores/auth'
import { authorizationKey, can } from '../../utils/permissions'
import { CommunityAdminController } from './communityAdminController'

/** 授权变化立即中止请求，不能等 React 提交新画面后再隔离旧响应。 */
export function watchCommunityAdminAuthorization(controller: CommunityAdminController) {
  const actor = useAuthStore.getState().user
  const identity = `${actor?.id}/${actor?.created_at}/${authorizationKey(actor)}`
  const generation = currentRequestGeneration()
  const disposeAuth = useAuthStore.subscribe(({ user, status }) => {
    if (status !== 'authenticated' || `${user?.id}/${user?.created_at}/${authorizationKey(user)}` !== identity) controller.deactivate()
  })
  const disposeSession = watchRequestGeneration(() => { if (currentRequestGeneration() !== generation) controller.deactivate() })
  return () => { disposeAuth(); disposeSession.dispose() }
}

export function useCommunityAdmin(includeSources = false) {
  const access = useAuthorizationScope('plugins.update')
  const [controller] = useState(() => {
    const actor = useAuthStore.getState().user
    const identity = `${actor?.id}/${actor?.created_at}/${authorizationKey(actor)}`
    const sameActor = () => {
      const auth = useAuthStore.getState()
      return auth.status === 'authenticated' && `${auth.user?.id}/${auth.user?.created_at}/${authorizationKey(auth.user)}` === identity
    }
    return new CommunityAdminController({ includeSources,
      canRead: () => sameActor() && can(useAuthStore.getState().user, 'plugins.read'),
      // 外层按会话与授权身份重挂；此 scope 的 gate 在同一实例内保持稳定。
      canWrite: () => sameActor() && access.allowed(),
      beginWrite: () => { const ticket = access.begin(); return () => access.current(ticket) },
      refreshConfig: () => useAuthStore.getState().refreshConfig(),
    })
  })
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
  useEffect(() => {
    controller.activate()
    const dispose = watchCommunityAdminAuthorization(controller)
    void controller.refresh()
    return () => { dispose(); controller.deactivate() }
  }, [controller])
  return { state, controller }
}
