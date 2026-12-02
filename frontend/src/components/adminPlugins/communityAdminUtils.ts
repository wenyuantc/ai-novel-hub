import type { CommunityPlugin, CommunitySource } from '../../api/types'

export type TokenAction = 'keep' | 'replace' | 'clear'

/** PATCH 省略凭据表示保持；空串表示清空，始终不读取原 Token。 */
export function tokenPatch(action: TokenAction, token: string): { token?: string } {
  return action === 'keep' ? {} : { token: action === 'clear' ? '' : token.trim() }
}

export function normalizeGithubRepo(value: string): string | null {
  const repo = value.trim().replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/, '')
  return /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/.test(repo) && !repo.split('/').some((part) => part === '.' || part === '..') ? repo : null
}

export const PERMISSION_LABELS: Readonly<Record<string, string>> = {
  'project:read': '读取作品', 'chapters:read': '读取章节', 'chapters:write': '修改章节',
  'characters:read': '读取角色', 'characters:write': '修改角色', 'world:read': '读取世界观',
  'world:write': '修改世界观', 'outlines:read': '读取大纲', 'organizations:read': '读取组织',
  'relationships:read': '读取关系', 'ai:invoke': '调用 AI', 'kv:read': '读取插件数据',
  'kv:write': '保存插件数据', 'settings:read': '读取插件设置',
}

export interface MarketEntry {
  id: string
  name: string
  description: string
  version: string
  author: string
  repo: string
  ref: string
  permissions: string[]
  tags: string[]
  source: CommunitySource
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item: unknown) => typeof item === 'string')

/** 缓存来自远端索引，先收窄各字段，不能把任意 JSON 强转为目录项。 */
export function marketEntries(sources: CommunitySource[]): MarketEntry[] {
  return sources.filter((source) => source.enabled).flatMap((source) => (source.cached_index ?? []).flatMap((raw) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return []
    if (typeof raw.id !== 'string' || typeof raw.name !== 'string' || typeof raw.version !== 'string' || typeof raw.repo !== 'string' || !normalizeGithubRepo(raw.repo)) return []
    const permissions = raw.permissions ?? [], tags = raw.tags ?? []
    if (!strings(permissions) || !strings(tags)) return []
    return [{ id: raw.id, name: raw.name, version: raw.version, repo: raw.repo,
      description: typeof raw.description === 'string' ? raw.description : '', author: typeof raw.author === 'string' ? raw.author : '',
      ref: typeof raw.ref === 'string' ? raw.ref : '', permissions, tags, source }]
  }))
}

export function filterMarketEntries(entries: MarketEntry[], keyword: string, tags: string[]): MarketEntry[] {
  const query = keyword.trim().toLocaleLowerCase()
  return entries.filter((entry) => (!query || [entry.id, entry.name, entry.description, entry.author, entry.repo, entry.source.name, ...entry.tags].join(' ').toLocaleLowerCase().includes(query)) && tags.every((tag) => entry.tags.includes(tag)))
}

/** 数字版本按数字比较，预发布低于同版本正式版；不把旧目录误标成升级。 */
function compareVersions(left: string, right: string): number | null {
  if (left === right) return 0
  const parse = (value: string) => /^v?(\d+(?:\.\d+)*)(?:-([^+]+))?(?:\+.*)?$/.exec(value)
  const a = parse(left), b = parse(right)
  if (!a || !b) return null
  const an = a[1].split('.').map(Number), bn = b[1].split('.').map(Number)
  for (let index = 0; index < Math.max(an.length, bn.length); index += 1) {
    const delta = (an[index] ?? 0) - (bn[index] ?? 0)
    if (delta) return delta
  }
  if (!a[2] || !b[2]) return a[2] === b[2] ? 0 : a[2] ? -1 : 1
  const ap = a[2].split('.'), bp = b[2].split('.')
  for (let index = 0; index < Math.max(ap.length, bp.length); index += 1) {
    if (ap[index] === undefined || bp[index] === undefined) return ap[index] === bp[index] ? 0 : ap[index] === undefined ? -1 : 1
    if (ap[index] === bp[index]) continue
    const ai = /^\d+$/.test(ap[index]), bi = /^\d+$/.test(bp[index])
    return ai && bi ? Number(ap[index]) - Number(bp[index]) : ai !== bi ? ai ? -1 : 1 : ap[index].localeCompare(bp[index])
  }
  return 0
}

export function marketStatus(entry: MarketEntry, installed?: CommunityPlugin): 'missing' | 'current' | 'update' | 'newer' | 'different' {
  if (!installed) return 'missing'
  const comparison = compareVersions(entry.version, installed.version)
  if (comparison === null) return 'different'
  return comparison > 0 ? 'update' : comparison < 0 ? 'newer' : 'current'
}
