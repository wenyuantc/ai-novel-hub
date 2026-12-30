import { Button, Drawer, InputNumber } from 'antd'
import { DEFAULT_THRESHOLDS, type PacingThresholds } from '../../utils/pacingDiagnostics'

interface Props {
  open: boolean
  narrow: boolean
  onClose: () => void
  value: PacingThresholds
  onChange: (thresholds: PacingThresholds) => void
}

/** 只改变本页的诊断规则，不保存到作品或账号。 */
export default function ThresholdPanel({ open, narrow, onClose, value, onChange }: Props) {
  const low = Math.round(value.lowDialogueRatio * 100)
  const high = Math.round(value.highDialogueRatio * 100)
  function field(key: keyof PacingThresholds, label: string, min: number, max: number, unit: string, step = 1) {
    const percent = unit === '%'
    return <label>
      {label}
      <span>
        <InputNumber aria-label={label} min={min} max={max} step={step} precision={step < 1 ? 1 : 0}
          value={percent ? Math.round(value[key] * 100) : value[key]}
          onChange={(v) => {
            if (v !== null && v >= min && v <= max) onChange({ ...value, [key]: percent ? v / 100 : v })
          }} /> {unit}
      </span>
    </label>
  }
  const controls = <div className="pacing-thresholds">
    {field('minStreak', '连续章数', 2, 10, '章')}
    {field('minEngagement', '吸引力低谷阈值', 1, 9.5, '分', 0.5)}
    {field('strongHookMin', '强钩子最低强度', 2, 10, '级')}
    {field('lowDialogueRatio', '对白占比下限', 0, high - 1, '%')}
    {field('highDialogueRatio', '对白占比上限', low + 1, 100, '%')}
    <Button onClick={() => onChange(DEFAULT_THRESHOLDS)}>恢复默认</Button>
  </div>
  if (narrow) return <Drawer rootClassName="pacing-drawer" open={open} onClose={onClose} destroyOnHidden
    title="诊断阈值" placement="bottom" height="auto">{controls}</Drawer>
  return open ? <section className="pacing-paper" aria-label="诊断阈值">{controls}</section> : null
}
