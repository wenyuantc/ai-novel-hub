import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  readAdminMenuHidden,
  readAutoContinue,
  resolveAdminMenuHidden,
  writeAdminMenuHidden,
  writeAutoContinue,
} from './preferences'

describe('本地偏好存储与管理菜单状态解析', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('自动续写默认开启并可读写 localStorage', () => {
    const store: Record<string, string> = {}
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => { store[key] = value },
    })

    expect(readAutoContinue()).toBe(true)
    writeAutoContinue(false)
    expect(store['ainovel.autoContinue']).toBe('0')
    expect(readAutoContinue()).toBe(false)
    writeAutoContinue(true)
    expect(readAutoContinue()).toBe(true)
  })

  it('管理菜单默认展开，写入隐藏状态后可恢复并在存储不可用时回退展开', () => {
    const store: Record<string, string> = {}
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => { store[key] = value },
    })

    expect(readAdminMenuHidden()).toBe(false)
    writeAdminMenuHidden(true)
    expect(store['ainovel.adminMenuHidden']).toBe('1')
    expect(readAdminMenuHidden()).toBe(true)
    writeAdminMenuHidden(false)
    expect(store['ainovel.adminMenuHidden']).toBe('0')
    expect(readAdminMenuHidden()).toBe(false)

    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('denied') },
    })
    expect(() => writeAdminMenuHidden(true)).not.toThrow()
    expect(readAdminMenuHidden()).toBe(false)
  })

  it('处于管理页时自动展开高亮，仅当前页面显式点击才临时覆盖且不丢失外部隐藏偏好', () => {
    expect(resolveAdminMenuHidden(false, '/projects:k1', true, null)).toBe(true)
    expect(resolveAdminMenuHidden(false, '/projects:k1', false, null)).toBe(false)

    expect(resolveAdminMenuHidden(true, '/admin/dashboard:k2', true, null)).toBe(false)
    expect(resolveAdminMenuHidden(true, '/admin/dashboard:k2', true, { key: '/admin/dashboard:k2', hidden: true })).toBe(true)
    expect(resolveAdminMenuHidden(true, '/admin/tasks:k3', true, { key: '/admin/dashboard:k2', hidden: true })).toBe(false)
    expect(resolveAdminMenuHidden(true, '/admin/dashboard:k4', true, { key: '/admin/dashboard:k2', hidden: true })).toBe(false)
  })
})
