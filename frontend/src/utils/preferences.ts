// 本地偏好（localStorage）；不可用（隐私模式等）时回退默认值

const AUTO_CONTINUE_KEY = 'ainovel.autoContinue'
const ADMIN_MENU_HIDDEN_KEY = 'ainovel.adminMenuHidden'

export interface AdminMenuPageToggle {
  key: string
  hidden: boolean
}

/** 「字数不足时自动续写」：默认开启。 */
export function readAutoContinue(): boolean {
  try {
    return localStorage.getItem(AUTO_CONTINUE_KEY) !== '0'
  } catch {
    return true
  }
}

export function writeAutoContinue(value: boolean): void {
  try {
    localStorage.setItem(AUTO_CONTINUE_KEY, value ? '1' : '0')
  } catch {
    // 不可写时忽略
  }
}

/** 管理后台侧栏菜单是否隐藏：默认展开（false）。 */
export function readAdminMenuHidden(): boolean {
  try {
    return localStorage.getItem(ADMIN_MENU_HIDDEN_KEY) === '1'
  } catch {
    return false
  }
}

export function writeAdminMenuHidden(value: boolean): void {
  try {
    localStorage.setItem(ADMIN_MENU_HIDDEN_KEY, value ? '1' : '0')
  } catch {
    // 不可写时忽略
  }
}

/** 处于 /admin/* 页面时默认自动展开高亮，除非用户在当前页面显式点击切换。 */
export function resolveAdminMenuHidden(
  adminSection: boolean,
  pageKey: string,
  hiddenPref: boolean,
  pageToggle: AdminMenuPageToggle | null,
): boolean {
  if (adminSection) {
    return pageToggle?.key === pageKey ? pageToggle.hidden : false
  }
  return hiddenPref
}
