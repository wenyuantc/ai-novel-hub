import {
  BgColorsOutlined,
  BlockOutlined,
  BookOutlined,
  BulbOutlined,
  DownOutlined,
  FileTextOutlined,
  PlusOutlined,
  ReloadOutlined,
} from '@ant-design/icons'
import { Alert, Badge, Button, Col, Dropdown, Empty, Input, List, Pagination, Row, Select, Space, Spin, Tabs, Tag, Typography } from 'antd'
import { useCallback, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { workshopApi } from '../api/workshop'
import type { SubmissionQuery, WorkshopQuery } from '../api/workshop'
import type { WorkshopItem, WorkshopKind, WorkshopSubmissionStatus, WorkshopSubmit } from '../api/types'
import { StudioPage } from '../components/StudioUI'
import ReviewPanel from '../components/workshop/ReviewPanel'
import ShareToWorkshopModal from '../components/workshop/ShareToWorkshopModal'
import WorkshopItemCard from '../components/workshop/WorkshopItemCard'
import WorkshopItemDrawer from '../components/workshop/WorkshopItemDrawer'
import { buildOfficialPublishMenu, WORKSHOP_KIND_ICONS } from '../components/workshop/workshopMeta'
import { useAuthorizationCleanup } from '../hooks/useAuthorizationCleanup'
import { useLoader } from '../hooks/useLoader'
import { useAuthStore } from '../stores/auth'
import { can } from '../utils/permissions'
import { formatTime } from '../utils/time'
import {
  SUBMISSION_STATUS,
  WORKSHOP_KIND_ORDER,
  WORKSHOP_KINDS,
  emptyWorkshopShare,
  updateShare,
  workshopCategoryOptions,
  workshopSubmissionKindLabel,
  workshopTab,
} from '../utils/workshop'
import '../components/workshop/workshop.css'

/** 6 类横向可滑动分类轨（全部 + 6 类资产），窄屏横滑不折行。 */
export function WorkshopKindRail({
  value,
  onChange,
}: {
  value: WorkshopKind | undefined
  onChange: (kind: WorkshopKind | undefined) => void
}) {
  return (
    <div className="workshop-kind-rail" role="tablist" aria-label="资产类型筛选">
      <button
        type="button"
        role="tab"
        aria-selected={value === undefined}
        className={`workshop-kind-tab${value === undefined ? ' is-active' : ''}`}
        onClick={() => onChange(undefined)}
      >
        全部
      </button>
      {WORKSHOP_KIND_ORDER.map((kind) => (
        <button
          key={kind}
          type="button"
          role="tab"
          aria-selected={value === kind}
          className={`workshop-kind-tab${value === kind ? ' is-active' : ''}`}
          onClick={() => onChange(kind)}
        >
          {WORKSHOP_KIND_ICONS[kind]}
          <span>{WORKSHOP_KINDS[kind]}</span>
        </button>
      ))}
    </div>
  )
}

const EMPTY_PLUGINS: readonly string[] = []

/** 实例内共享：浏览、本人条目与提交记录、管理员审核。 */
export default function WorkshopPage() {
  const actor = useAuthStore((s) => s.user)
  const enabledPlugins = useAuthStore((s) => s.enabledPlugins ?? EMPTY_PLUGINS)
  const dramaEnabled = enabledPlugins.includes('drama')
  const isAdmin = can(actor, 'workshop.read')
  const canPublish = can(actor, 'workshop.publish')
  const [searchParams, setSearchParams] = useSearchParams()
  const tab = workshopTab(searchParams.get('tab'), isAdmin)
  const setTab = (value: string) => setSearchParams((previous) => {
    const next = new URLSearchParams(previous)
    if (value === 'browse') next.delete('tab')
    else next.set('tab', workshopTab(value, isAdmin))
    return next
  })
  const [version, setVersion] = useState(0)
  const [itemId, setItemId] = useState<number | null>(null)
  const [submission, setSubmission] = useState<{ id: number; review: boolean } | null>(null)
  const [share, setShare] = useState<{ initial: WorkshopSubmit; direct: boolean } | null>(null)
  const refresh = () => setVersion((v) => v + 1)
  useAuthorizationCleanup(() => {
    setItemId(null)
    if (submission?.review) setSubmission(null)
    if (share?.direct) setShare(null)
    refresh()
  })
  const pendingLoader = useCallback(() => {
    void version // 变更成功后刷新数量，同时保留当前筛选与分页。
    return isAdmin ? workshopApi.pending({ status: 'pending', page: 1, page_size: 1 }) : Promise.resolve(null)
  }, [isAdmin, version])
  const pending = useLoader(pendingLoader)
  const openItem = (item: WorkshopItem) => setItemId(item.id)
  const openSubmission = (id: number, review: boolean) => setSubmission({ id, review })
  const publishMenu = buildOfficialPublishMenu(dramaEnabled, (kind) =>
    setShare({ initial: emptyWorkshopShare(kind), direct: true }),
  )
  const reviewTab = {
    key: 'review',
    label: <Space>审核<Badge count={pending.data?.total ?? 0} showZero /></Space>,
    children: <Submissions version={version} review onOpen={(id) => openSubmission(id, true)} />,
  }

  return (
    <StudioPage
      title="创作工坊"
      hint="浏览与分享写作风格、提示词模板、写作技能、提示词组件、小说模板与画布工作流。"
      action={
        <Space wrap>
          <Button icon={<ReloadOutlined />} onClick={refresh}>刷新</Button>
          {canPublish && (
            <Dropdown menu={publishMenu} trigger={['click']}>
              <Button type="primary" icon={<PlusOutlined />}>
                发布官方内容 <DownOutlined />
              </Button>
            </Dropdown>
          )}
        </Space>
      }
    >
      {pending.error && (
        <Alert type="error" showIcon message={`待审核数量加载失败：${pending.error}`} style={{ marginBottom: 12 }} />
      )}
      <Tabs
        activeKey={tab}
        onChange={setTab}
        destroyOnHidden
        items={[
          {
            key: 'browse',
            label: '浏览',
            children: <Browse key={`${actor?.id}:${isAdmin}`} version={version} onOpen={openItem} />,
          },
          {
            key: 'mine',
            label: '我的分享',
            children: (
              <Space direction="vertical" size="large" style={{ width: '100%' }}>
                <div className="workshop-guide-bar">
                  <div className="workshop-guide-head">从个人资产库选择内容发起分享</div>
                  <div className="workshop-guide-links">
                    <Link className="workshop-guide-link" to="/styles"><BgColorsOutlined aria-hidden />写作风格库</Link>
                    <Link className="workshop-guide-link" to="/prompt-templates"><FileTextOutlined aria-hidden />提示词模板</Link>
                    <Link className="workshop-guide-link" to="/skills"><BulbOutlined aria-hidden />写作技能库</Link>
                    <Link className="workshop-guide-link" to="/prompt-components"><BlockOutlined aria-hidden />提示词组件库</Link>
                    <Link className="workshop-guide-link" to="/novel-templates"><BookOutlined aria-hidden />小说模板库</Link>
                  </div>
                  {dramaEnabled && (
                    <div className="workshop-guide-note">
                      画布工作流：前往任意短剧项目的无限画布 →「工作流」面板中分享个人模板。
                    </div>
                  )}
                </div>
                <MyItems key={actor?.id} version={version} onOpen={openItem} />
                <Submissions key={actor?.id} version={version} review={false} onOpen={(id) => openSubmission(id, false)} />
              </Space>
            ),
          },
          ...(isAdmin ? [reviewTab] : []),
        ]}
      />
      {itemId !== null && (
        <WorkshopItemDrawer
          key={itemId}
          itemId={itemId}
          onClose={() => setItemId(null)}
          onChanged={refresh}
          onUpdate={(item) => setShare({ initial: updateShare(item), direct: false })}
        />
      )}
      {submission && (
        <ReviewPanel
          key={`${submission.id}:${submission.review}`}
          submissionId={submission.id}
          review={submission.review}
          onClose={() => setSubmission(null)}
          onChanged={refresh}
          onResubmit={(initial) => { setSubmission(null); setShare({ initial, direct: false }) }}
          onOpenItem={(id) => { setSubmission(null); setItemId(id) }}
        />
      )}
      {share && (
        <ShareToWorkshopModal
          initial={share.initial}
          direct={share.direct}
          onClose={() => setShare(null)}
          onSaved={refresh}
        />
      )}
    </StudioPage>
  )
}

function ItemGrid({ items, onOpen }: { items: WorkshopItem[]; onOpen: (item: WorkshopItem) => void }) {
  return items.length ? (
    <Row gutter={[16, 16]}>
      {items.map((item) => (
        <Col key={item.id} xs={24} md={12} xl={8}>
          <WorkshopItemCard item={item} onOpen={onOpen} />
        </Col>
      ))}
    </Row>
  ) : (
    <Empty description="暂无分享" />
  )
}

function Browse({ version, onOpen }: { version: number; onOpen: (item: WorkshopItem) => void }) {
  const [query, setQuery] = useState<WorkshopQuery>({ page: 1, page_size: 12, sort: 'newest' })
  const [promptKeyInput, setPromptKeyInput] = useState('')
  const loader = useCallback(() => { void version; return workshopApi.list(query) }, [query, version])
  const { data, loading, error } = useLoader(loader)
  const filter = (patch: Partial<WorkshopQuery>) => setQuery((q) => ({ ...q, ...patch, page: 1 }))
  const showPromptKeyFilter = query.kind === undefined || query.kind === 'prompt'

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <WorkshopKindRail
        value={query.kind}
        onChange={(kind) => {
          const keepPromptKey = kind === undefined || kind === 'prompt'
          if (!keepPromptKey) setPromptKeyInput('')
          filter({
            kind,
            prompt_key: keepPromptKey ? query.prompt_key : undefined,
          })
        }}
      />
      <Row gutter={[12, 12]}>
        <Col xs={24} sm={12} lg={showPromptKeyFilter ? 6 : 8}>
          <Input.Search
            aria-label="搜索分享"
            placeholder="搜索名称或说明"
            allowClear
            onSearch={(q) => filter({ q: q.trim() || undefined })}
          />
        </Col>
        <Col xs={12} sm={6} lg={4}>
          <Select
            aria-label="分享分类"
            style={{ width: '100%' }}
            placeholder="全部分类"
            allowClear
            value={query.category}
            onChange={(category) => filter({ category })}
            options={workshopCategoryOptions}
          />
        </Col>
        <Col xs={12} sm={6} lg={4}>
          <Select
            aria-label="排序方式"
            style={{ width: '100%' }}
            value={query.sort}
            onChange={(sort) => filter({ sort })}
            options={[
              { value: 'newest', label: '最新分享' },
              { value: 'likes', label: '最多点赞' },
              { value: 'downloads', label: '最多下载' },
            ]}
          />
        </Col>
        <Col xs={24} sm={12} lg={showPromptKeyFilter ? 5 : 8}>
          <Input.Search
            aria-label="标签筛选"
            placeholder="按完整标签筛选"
            allowClear
            onSearch={(tag) => filter({ tag: tag.trim() || undefined })}
          />
        </Col>
        {showPromptKeyFilter && (
          <Col xs={24} sm={12} lg={5}>
            <Input.Search
              aria-label="模板 key 筛选"
              placeholder="模板 key，例如 chapter.generate"
              allowClear
              value={promptKeyInput}
              onChange={(e) => {
                setPromptKeyInput(e.target.value)
                if (!e.target.value && query.prompt_key) filter({ prompt_key: undefined })
              }}
              onSearch={(key) => filter({ prompt_key: key.trim() || undefined })}
            />
          </Col>
        )}
      </Row>
      {error && <Alert type="error" showIcon message={error} />}
      <Spin spinning={loading}>
        <ItemGrid items={data?.items ?? []} onOpen={onOpen} />
      </Spin>
      <Pagination
        current={query.page}
        pageSize={query.page_size}
        total={data?.total ?? 0}
        showSizeChanger
        pageSizeOptions={[12, 24, 48]}
        responsive
        showTotal={(n) => `共 ${n} 条`}
        onChange={(page, page_size) => setQuery((q) => ({ ...q, page: page_size !== q.page_size ? 1 : page, page_size }))}
      />
    </Space>
  )
}

function MyItems({ version, onOpen }: { version: number; onOpen: (item: WorkshopItem) => void }) {
  const [page, setPage] = useState(1)
  const loader = useCallback(() => { void version; return workshopApi.mine(page) }, [page, version])
  const { data, loading, error } = useLoader(loader)
  return (
    <div>
      <Typography.Title level={4}>已发布的条目</Typography.Title>
      {error && <Alert type="error" showIcon message={error} />}
      <Spin spinning={loading}>
        <ItemGrid items={data?.items ?? []} onOpen={onOpen} />
      </Spin>
      <Pagination
        current={page}
        pageSize={12}
        total={data?.total ?? 0}
        onChange={setPage}
        showSizeChanger={false}
        responsive
        style={{ marginTop: 16 }}
      />
    </div>
  )
}

function Submissions({ version, review, onOpen }: { version: number; review: boolean; onOpen: (id: number) => void }) {
  const [query, setQuery] = useState<SubmissionQuery>({ page: 1, page_size: 12, status: review ? 'pending' : undefined })
  const loader = useCallback(() => {
    void version
    return review ? workshopApi.pending(query) : workshopApi.submissions(query)
  }, [review, query, version])
  const { data, loading, error } = useLoader(loader)
  return (
    <div>
      <Space wrap style={{ marginBottom: 12 }}>
        <Typography.Title level={4} style={{ margin: 0 }}>{review ? '审核提交' : '提交记录'}</Typography.Title>
        <Select
          aria-label="提交状态"
          style={{ minWidth: 130 }}
          value={query.status}
          allowClear={!review}
          placeholder="全部状态"
          onChange={(status: WorkshopSubmissionStatus | undefined) => setQuery((q) => ({ ...q, status, page: 1 }))}
          options={Object.entries(SUBMISSION_STATUS).map(([value, status]) => ({ value, label: status.label }))}
        />
      </Space>
      {error && <Alert showIcon type="error" message={error} />}
      <List
        loading={loading}
        dataSource={data?.items ?? []}
        locale={{ emptyText: review ? '没有待处理的提交' : '暂无提交记录' }}
        renderItem={(s) => (
          <List.Item key={s.id} style={{ display: 'block' }}>
            <Space wrap>
              <Button
                type="link"
                style={{ whiteSpace: 'normal', height: 'auto', paddingInline: 0, overflowWrap: 'anywhere', textAlign: 'left' }}
                onClick={() => onOpen(s.id)}
              >
                {s.name}
              </Button>
              <Tag color={SUBMISSION_STATUS[s.status].color}>{SUBMISSION_STATUS[s.status].label}</Tag>
              <Tag>{WORKSHOP_KINDS[s.kind]}</Tag>
              <Tag>{workshopSubmissionKindLabel(s)}</Tag>
            </Space>
            <Typography.Paragraph type="secondary" style={{ marginBottom: 4 }}>
              {s.author_username ?? s.author_name ?? '匿名'} · {formatTime(s.created_at)}
            </Typography.Paragraph>
            {s.review_note && (
              <Typography.Paragraph
                type={s.status === 'rejected' ? 'danger' : 'secondary'}
                style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}
              >
                审核说明：{s.review_note}
              </Typography.Paragraph>
            )}
          </List.Item>
        )}
      />
      <Pagination
        current={query.page}
        pageSize={12}
        total={data?.total ?? 0}
        showSizeChanger={false}
        responsive
        onChange={(page) => setQuery((q) => ({ ...q, page }))}
      />
    </div>
  )
}
