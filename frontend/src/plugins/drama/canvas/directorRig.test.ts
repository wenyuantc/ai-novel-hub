import { describe, expect, it } from 'vitest'
import { describeCameraRig } from './model'

describe('3D 导演机位台参数映射', () => {
  it('准确描述偏航方位、俯仰高度、景别与电影焦段', () => {
    expect(describeCameraRig(0, 0, 'close_up', '85mm')).toContain('正面')
    expect(describeCameraRig(-45, -30, 'wide', '24mm')).toContain('左前 3/4')
    expect(describeCameraRig(-45, -30, 'wide', '24mm')).toContain('低角仰拍')
    expect(describeCameraRig(90, 45, 'extreme_wide', '35mm')).toContain('右侧 90°')
    expect(describeCameraRig(90, 45, 'extreme_wide', '35mm')).toContain('高空俯拍')
    expect(describeCameraRig(180, 5, 'medium', '50mm')).toContain('背面跟拍')
  })
})
