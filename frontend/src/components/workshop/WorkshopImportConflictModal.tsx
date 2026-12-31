import { Alert, Button, Form, Input, Modal, Space, Typography } from 'antd'
import { useEffect } from 'react'
import type { WorkshopImportConflict, WorkshopPrepareKind } from '../../api/types'
import { useModalWidth } from '../../hooks/useIsMobile'
import { WORKSHOP_SLUG_RE } from '../../utils/workshop'

export interface WorkshopImportConflictModalProps {
  open: boolean
  conflict: WorkshopImportConflict
  busy: boolean
  retryWarning?: string | null
  onSubmit: (values: { target_name: string; target_slug?: string }) => Promise<void> | void
  onCancel: () => void
}

const LIBRARY_LABEL: Record<WorkshopPrepareKind, string> = {
  skill: '个人技能库',
  prompt_component: '个人提示词组件库',
  novel_template: '个人小说模板库',
  drama_workflow: '个人画布工作流',
}

/** 导入遇 409 workshop_import_conflict 时的另存重命名或跳过确认弹窗。 */
export default function WorkshopImportConflictModal({
  open,
  conflict,
  busy,
  retryWarning,
  onSubmit,
  onCancel,
}: WorkshopImportConflictModalProps) {
  const width = useModalWidth(520)
  const [form] = Form.useForm<{ target_name: string; target_slug?: string }>()
  const hasSlug = conflict.kind === 'skill' || conflict.kind === 'prompt_component'
  const watchedSlug = Form.useWatch('target_slug', form)

  useEffect(() => {
    if (!open || retryWarning) return
    form.setFieldsValue({
      target_name: conflict.suggested_name,
      ...(hasSlug ? { target_slug: conflict.suggested_slug ?? '' } : {}),
    })
  }, [open, conflict.suggested_name, conflict.suggested_slug, hasSlug, retryWarning, form])

  const reasons: string[] = []
  if (conflict.conflict_name) reasons.push('名称已占用')
  if (hasSlug && conflict.conflict_slug) reasons.push('标识已占用')

  const handleOk = async () => {
    let values: { target_name: string; target_slug?: string }
    try {
      values = await form.validateFields()
    } catch {
      return
    }
    await onSubmit({
      target_name: values.target_name.trim(),
      ...(hasSlug ? { target_slug: (values.target_slug ?? '').trim() } : {}),
    })
  }

  return (
    <Modal
      open={open}
      title="发现同名或同标识资产"
      width={width}
      maskClosable={false}
      destroyOnHidden
      onCancel={() => { if (!busy) onCancel() }}
      footer={
        <Space wrap>
          <Button disabled={busy} onClick={onCancel}>跳过取消</Button>
          <Button type="primary" loading={busy} onClick={() => void handleOk()}>另存导入</Button>
        </Space>
      }
    >
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Alert
          type="warning"
          showIcon
          message={
            retryWarning
              ? `仍然存在冲突：${retryWarning}`
              : `${LIBRARY_LABEL[conflict.kind]}中已存在相同名称或标识的资产。为避免覆盖您的私有内容，请选择另存为新名称导入或跳过。`
          }
          action={
            retryWarning ? (
              <Button
                size="small"
                disabled={busy}
                onClick={() => form.setFieldsValue({
                  target_name: conflict.suggested_name,
                  ...(hasSlug ? { target_slug: conflict.suggested_slug ?? '' } : {}),
                })}
              >
                填入新建议值
              </Button>
            ) : undefined
          }
        />

        {reasons.length > 0 && (
          <Typography.Text type="secondary">
            冲突原因：{reasons.join('、')}
          </Typography.Text>
        )}

        <Form
          form={form}
          layout="vertical"
          disabled={busy}
          initialValues={{
            target_name: conflict.suggested_name,
            ...(hasSlug ? { target_slug: conflict.suggested_slug ?? '' } : {}),
          }}
        >
          <Form.Item
            name="target_name"
            label="新名称"
            rules={[
              { required: true, whitespace: true, message: '请输入新名称' },
              { max: 100, message: '最多 100 字' },
            ]}
          >
            <Input maxLength={100} showCount />
          </Form.Item>

          {hasSlug && (
            <Form.Item
              name="target_slug"
              label="新标识 slug"
              extra={`Skill 正文引用或组件语法 {{> ${watchedSlug || conflict.suggested_slug || 'slug'} }} 将使用此新标识。`}
              rules={[
                { required: true, whitespace: true, message: '请输入新标识 slug' },
                { pattern: WORKSHOP_SLUG_RE, message: '须以小写字母或数字开头，仅含小写字母、数字和连字符，1–48 位' },
              ]}
            >
              <Input maxLength={48} style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }} />
            </Form.Item>
          )}
        </Form>
      </Space>
    </Modal>
  )
}
