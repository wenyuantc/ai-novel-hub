import {
  ApartmentOutlined,
  BgColorsOutlined,
  BlockOutlined,
  BookOutlined,
  BulbOutlined,
  FileTextOutlined,
} from '@ant-design/icons'
import type { MenuProps } from 'antd'
import type { ReactNode } from 'react'
import type { WorkshopKind } from '../../api/types'
import { WORKSHOP_KINDS } from '../../utils/workshop'

export const WORKSHOP_KIND_ICONS: Record<WorkshopKind, ReactNode> = {
  style: <BgColorsOutlined aria-hidden />,
  prompt: <FileTextOutlined aria-hidden />,
  skill: <BulbOutlined aria-hidden />,
  prompt_component: <BlockOutlined aria-hidden />,
  novel_template: <BookOutlined aria-hidden />,
  drama_workflow: <ApartmentOutlined aria-hidden />,
}

/** 官方内容发布分组菜单构建，短剧插件停用时置灰画布工作流。 */
export function buildOfficialPublishMenu(
  dramaEnabled: boolean,
  onSelect: (kind: WorkshopKind) => void,
): MenuProps {
  return {
    items: [
      {
        type: 'group',
        label: '文风与指令',
        children: [
          { key: 'style', icon: <BgColorsOutlined />, label: WORKSHOP_KINDS.style },
          { key: 'prompt', icon: <FileTextOutlined />, label: WORKSHOP_KINDS.prompt },
        ],
      },
      {
        type: 'group',
        label: '可复用构件',
        children: [
          { key: 'skill', icon: <BulbOutlined />, label: WORKSHOP_KINDS.skill },
          { key: 'prompt_component', icon: <BlockOutlined />, label: WORKSHOP_KINDS.prompt_component },
        ],
      },
      {
        type: 'group',
        label: '结构蓝图',
        children: [
          { key: 'novel_template', icon: <BookOutlined />, label: WORKSHOP_KINDS.novel_template },
          {
            key: 'drama_workflow',
            icon: <ApartmentOutlined />,
            label: WORKSHOP_KINDS.drama_workflow,
            disabled: !dramaEnabled,
            title: dramaEnabled ? undefined : '短剧插件未启用',
          },
        ],
      },
    ],
    onClick: ({ key }) => {
      if (key === 'drama_workflow' && !dramaEnabled) return
      onSelect(key as WorkshopKind)
    },
  }
}
