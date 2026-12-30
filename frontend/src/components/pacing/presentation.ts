import { ANALYSIS_STATUS } from '../../api/analysis'
import type { AnalysisTrendItem } from '../../api/types'
import type { PacingBoardPalette } from '../../theme/palette'
import type { PacingAlert } from '../../utils/pacingDiagnostics'

export function statusLabel(item: AnalysisTrendItem) {
  if (item.is_empty) return '空章'
  return item.status === 'stale' ? '旧正文' : ANALYSIS_STATUS[item.status].label
}

export const HOOK_TYPES = [
  { type: '悬念', key: 'suspense', short: '悬' },
  { type: '冲突', key: 'conflict', short: '冲' },
  { type: '情感', key: 'emotion', short: '情' },
  { type: '反转', key: 'twist', short: '反' },
  { type: '其他', key: 'other', short: '他' },
] as const

export function hookType(type: string) {
  return HOOK_TYPES.find((hook) => hook.type === type) ?? HOOK_TYPES[4]
}

export function alertStyle(alert: PacingAlert, colors: PacingBoardPalette['alerts']) {
  switch (alert.kind) {
    case 'low_engagement_streak':
      return { label: '吸引力低谷', color: colors.lowEngagement, fill: colors.lowEngagementBg }
    case 'weak_hook_streak':
      return { label: '钩子乏力', color: colors.weakHook, fill: colors.weakHookBg }
    case 'dialogue_ratio_outlier':
      return {
        label: alert.direction === 'low' ? '对白偏少' : '对白偏多',
        color: colors.dialogueOutlier, fill: colors.dialogueOutlierBg,
      }
  }
}

export function chapterRange({ from, to }: Pick<PacingAlert, 'from' | 'to'>) {
  return from === to ? `第 ${from} 章` : `第 ${from}–${to} 章`
}
