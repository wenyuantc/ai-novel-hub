import { Link } from 'react-router-dom'
import LookPictures from './LookPictures'
import AssetPictures from './AssetPictures'
import BatchImages from './BatchImages'
import type { LookImageAction, TextTaskAction } from './TaskPanel'
import {
  DeleteOutlined,
  EditOutlined,
  EllipsisOutlined,
  EnvironmentOutlined,
  FileTextOutlined,
  ImportOutlined,
  LinkOutlined,
  MinusCircleOutlined,
  PictureOutlined,
  PlusOutlined,
  SearchOutlined,
  TagOutlined,
  ThunderboltOutlined,
  UserOutlined,
} from '@ant-design/icons'
import {
  Alert,
  Button,
  Dropdown,
  Empty,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Spin,
  Tag,
} from 'antd'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { errorMessage } from '../../../api/client'
import { useLoader } from '../../../hooks/useLoader'
import { dramaAssetApi } from '../assetApi'
import { assetTargetKey, collectImageTargets, collectPromptTargets } from '../assetBatch'
import { useDramaSettings } from '../settings'
import {
  assetLabel,
  assetName,
  assetsOfKind,
  promptType,
  type AssetKind,
  type DramaAsset,
  type DramaAssets,
  type ImageTarget,
  type MemberKind,
} from '../assetTypes'
import AssetEditor, { type AssetSelection } from './AssetEditor'

export interface AssetStepProps {
  pid: number
  sid: number
  eid?: number
  canEdit: boolean
  canEditNow: () => boolean
  imageAction?: LookImageAction
  episodeRevision?: number
  onTask?: (kind: 'drama.extract' | 'drama.prompts', params: Record<string, unknown>) => void
  textAction?: TextTaskAction
  reloadKey?: number
  onChange?: () => void
}

type FilterTab = 'all' | 'characters' | 'scenes' | 'props'

function PromptDisclosure({ prompt }: { prompt: string }) {
  return (
    <details className="drama-prompt-disclosure">
      <summary>
        <span className="drama-prompt-summary-label">图片提示词</span>
        <span className="drama-prompt-summary-preview">{prompt}</span>
      </summary>
      <div className="drama-prompt-disclosure-body">{prompt}</div>
    </details>
  )
}

function MembershipDialog({
  sid,
  assets,
  busy,
  error,
  onAdd,
  onClose,
}: {
  sid: number
  assets: DramaAssets
  busy: boolean
  error: string
  onAdd: (kind: MemberKind, id: number) => Promise<void>
  onClose: () => void
}) {
  const library = useLoader(useCallback(() => dramaAssetApi.series(sid), [sid]))
  const [selected, setSelected] = useState<{ kind: MemberKind; id: number } | null>(null)
  const options = (['looks', 'scenes', 'props'] as const)
    .map((kind) => {
      const used = new Set(assetsOfKind(assets, kind).map((row) => row.id))
      const rows = !library.data
        ? []
        : kind === 'looks'
          ? library.data.characters.flatMap((character) =>
              character.looks.map((look) => ({ id: look.id, label: `${character.name} · ${look.name}` })),
            )
          : library.data[kind].map((row) => ({ id: row.id, label: assetName(row) }))
      return {
        label: assetLabel[kind],
        options: rows
          .filter((row) => !used.has(row.id))
          .map(({ label, id }) => ({ label, value: `${kind}/${id}`, kind, id })),
      }
    })
    .filter((group) => group.options.length)
  return (
    <Modal
      open
      title="从素材库加入本集"
      okText="加入本集"
      cancelText="关闭"
      confirmLoading={busy}
      onCancel={onClose}
      okButtonProps={{ disabled: !selected }}
      onOk={() => {
        if (selected) void onAdd(selected.kind, selected.id)
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {error && <Alert type="error" showIcon message={error} />}
        {library.error && (
          <Alert type="error" showIcon message={library.error} action={<Button onClick={library.reload}>重试</Button>} />
        )}
        <Select
          style={{ width: '100%' }}
          aria-label="选择素材"
          placeholder="搜索并选择造型、场景或道具"
          loading={library.loading}
          showSearch
          optionFilterProp="label"
          options={options}
          notFoundContent={library.loading ? <Spin size="small" /> : '没有可加入本集的素材'}
          onChange={(value) => {
            const option = options.flatMap((group) => group.options).find((item) => item.value === value)
            setSelected(option ?? null)
          }}
        />
      </div>
    </Modal>
  )
}

function matchesQuery(query: string, fields: (string | null | undefined)[]) {
  if (!query) return true
  return fields.some((field) => field && field.toLowerCase().includes(query))
}

function AssetPanel({
  pid,
  sid,
  eid,
  canEdit,
  canEditNow,
  onTask,
  textAction,
  imageAction,
  episodeRevision,
  onChange,
  reloadKey,
}: AssetStepProps) {
  const limits = useDramaSettings()
  const loaded = useLoader(
    useCallback(() => (eid ? dramaAssetApi.episode(eid) : dramaAssetApi.series(sid)), [eid, sid]),
  )
  const previousKey = useRef(reloadKey)
  const { reload } = loaded
  useEffect(() => {
    if (previousKey.current !== reloadKey) reload()
    previousKey.current = reloadKey
  }, [reloadKey, reload])
  const [selection, setSelection] = useState<AssetSelection | null>(null)
  const [chooseMember, setChooseMember] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [filterTab, setFilterTab] = useState<FilterTab>('all')
  const [keyword, setKeyword] = useState('')
  const assets = loaded.data
  const promptVisible = Boolean(textAction || onTask)
  const runText = textAction ? textAction.run : onTask
  const runBatchPrompts =
    textAction?.runBatchPrompts ?? (runText ? (targets: ImageTarget[]) => runText('drama.prompts', { targets }) : undefined)
  const textPending = textAction?.pending ?? false
  const pendingPromptTargets = textAction?.pendingPromptTargets
  const batchPromptLoading = textAction?.promptMode === 'batch' && textPending
  const batchImageTrigger = imageAction?.generateBatch ?? imageAction?.generateTargets
  const batchImageLoading = Boolean(imageAction?.batchPending)
  const waitingForImages =
    assets?.characters.some((person) => person.looks.some((look) => look.pending_image_count > 0)) ||
    assets?.scenes.some((row) => (row.pending_image_count ?? 0) > 0) ||
    assets?.props.some((row) => (row.pending_image_count ?? 0) > 0)
  useEffect(() => {
    if (!waitingForImages || loaded.loading || loaded.error) return
    const timer = window.setTimeout(reload, 2500)
    return () => window.clearTimeout(timer)
  }, [waitingForImages, loaded.loading, loaded.error, reload])

  function changed() {
    loaded.reload()
    onChange?.()
  }

  async function mutate(action: () => Promise<unknown>, closeMembership = false) {
    if (!canEditNow() || busy) return
    setBusy(true)
    setError('')
    try {
      await action()
      if (!canEditNow()) return
      if (closeMembership) setChooseMember(false)
      changed()
    } catch (err) {
      if (!canEditNow()) return
      setError(errorMessage(err))
      changed()
    } finally {
      setBusy(false)
    }
  }

  async function member(kind: MemberKind, id: number, add: boolean) {
    if (eid && episodeRevision !== undefined)
      await mutate(() => dramaAssetApi.membership(eid, kind, id, episodeRevision, add), add)
  }

  function controls(kind: AssetKind, row: DramaAsset, parent = sid, labelOverride?: string) {
    if (!canEdit) return null
    const promptKind = kind === 'characters' ? null : promptType[kind]
    const isPromptLoading = promptKind !== null && Boolean(pendingPromptTargets?.has(assetTargetKey(promptKind, row.id)))
    const itemLabel = labelOverride ?? assetName(row)
    return (
      <div className="drama-asset-controls-row">
        {promptKind !== null && promptVisible && (
          <Button
            size="small"
            icon={<ThunderboltOutlined />}
            loading={isPromptLoading}
            disabled={!isPromptLoading && (!runText || textPending)}
            aria-label={`生成图片提示词：${itemLabel}`}
            onClick={() => runText?.('drama.prompts', { targets: [{ type: promptKind, id: row.id }] })}
          >
            生成图片提示词
          </Button>
        )}
        <Button size="small" icon={<EditOutlined />} onClick={() => setSelection({ kind, row, parent })}>
          编辑{assetLabel[kind]}
        </Button>
        {eid && kind !== 'characters' && (
          <Button
            size="small"
            icon={<MinusCircleOutlined />}
            disabled={busy || episodeRevision === undefined}
            onClick={() => void member(kind, row.id, false)}
          >
            移出本集
          </Button>
        )}
        {!eid && (
          <Popconfirm
            title={`从整部剧删除${assetLabel[kind]}「${assetName(row)}」？`}
            description="各集对它的引用也会移除。"
            okText="删除"
            cancelText="取消"
            onConfirm={() => mutate(() => dramaAssetApi.remove(kind, row.id, row.revision))}
          >
            <Button size="small" danger type="text" icon={<DeleteOutlined />} disabled={busy}>
              删除
            </Button>
          </Popconfirm>
        )}
      </div>
    )
  }

  function renderSection(
    kind: Exclude<AssetKind, 'looks'>,
    icon: ReactNode,
    totalCount: number,
    filteredCount: number,
    content: ReactNode,
  ) {
    return (
      <section key={kind} className="drama-asset-section" aria-label={assetLabel[kind]}>
        <div className="drama-asset-section-head">
          <div className="drama-asset-section-heading">
            {icon}
            <h3>{assetLabel[kind]}</h3>
            <span className="drama-count-badge">
              {keyword.trim() ? `${filteredCount} / ${totalCount}` : totalCount}
            </span>
          </div>
          {canEdit && (
            <Button
              size="small"
              icon={<PlusOutlined />}
              disabled={!!eid && episodeRevision === undefined}
              onClick={() => setSelection({ kind, parent: sid })}
            >
              新建{assetLabel[kind]}
            </Button>
          )}
        </div>
        {filteredCount > 0 ? (
          content
        ) : (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={keyword.trim() ? `没有匹配「${keyword.trim()}」的${assetLabel[kind]}` : `暂无${assetLabel[kind]}`}
          >
            {keyword.trim() && (
              <Button size="small" onClick={() => setKeyword('')}>
                清空搜索
              </Button>
            )}
          </Empty>
        )}
      </section>
    )
  }

  if (!assets)
    return loaded.error ? (
      <Alert type="error" showIcon message={loaded.error} action={<Button onClick={loaded.reload}>重试</Button>} />
    ) : (
      <div className="drama-loading-box">
        <Spin />
      </div>
    )

  const missingPrompts = collectPromptTargets(assets, 'missing', limits)
  const allPrompts = collectPromptTargets(assets, 'all', limits)
  const missingImages = collectImageTargets(assets, 'missing', imageAction?.pendingTargets, limits)
  const allImages = collectImageTargets(assets, 'all', imageAction?.pendingTargets, limits)

  const normalizedQuery = keyword.trim().toLowerCase()
  const filteredCharacters = assets.characters.filter((person) =>
    matchesQuery(normalizedQuery, [
      person.name,
      person.role,
      person.appearance,
      person.description,
      person.novel_character_name,
      ...person.looks.flatMap((look) => [look.name, look.styling, look.image_prompt]),
    ]),
  )
  const filteredScenes = assets.scenes.filter((scene) =>
    matchesQuery(normalizedQuery, [
      scene.location,
      scene.time_of_day,
      scene.description,
      scene.lighting,
      scene.image_prompt,
      scene.novel_world_setting_title,
    ]),
  )
  const filteredProps = assets.props.filter((prop) =>
    matchesQuery(normalizedQuery, [prop.name, prop.category, prop.description, prop.image_prompt]),
  )

  const totalAssets = assets.characters.length + assets.scenes.length + assets.props.length
  const filterItems: { key: FilterTab; label: string; count: number }[] = [
    { key: 'all', label: '全部', count: totalAssets },
    { key: 'characters', label: '角色', count: assets.characters.length },
    { key: 'scenes', label: '场景', count: assets.scenes.length },
    { key: 'props', label: '道具', count: assets.props.length },
  ]

  const showCharacters = filterTab === 'all' || filterTab === 'characters'
  const showScenes = filterTab === 'all' || filterTab === 'scenes'
  const showProps = filterTab === 'all' || filterTab === 'props'

  return (
    <div className="drama-assets-root">
      {(error || loaded.error) && (
        <Alert type="error" showIcon message={error || loaded.error} action={<Button onClick={changed}>刷新</Button>} />
      )}
      {!eid && canEdit && imageAction?.model === 'none' && (
        <Alert
          type="info"
          showIcon
          message="生成素材图需要图片模型"
          action={<Link to="/settings/ai">配置图片模型</Link>}
        />
      )}

      <div className="drama-asset-toolbar">
        <div className="drama-asset-filter-row">
          <div className="drama-filter-pills" role="group" aria-label="按资产类别筛选">
            {filterItems.map((item) => (
              <button
                key={item.key}
                type="button"
                className="drama-filter-pill"
                aria-pressed={filterTab === item.key}
                onClick={() => setFilterTab(item.key)}
              >
                <span>{item.label}</span>
                <span className="drama-filter-pill-num">{item.count}</span>
              </button>
            ))}
          </div>
          <Input
            className="drama-asset-search"
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索角色、场景或道具"
            aria-label="搜索素材"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
          />
        </div>

        {canEdit && (eid || promptVisible || imageAction) && (
          <div className="drama-asset-actions-bar">
            {eid && promptVisible && (
              <Dropdown.Button
                disabled={!runText || textPending}
                onClick={() => runText?.('drama.extract', {})}
                menu={{
                  items: [
                    { key: 'character', label: '仅提取角色' },
                    { key: 'scene', label: '仅提取场景' },
                    { key: 'prop', label: '仅提取道具' },
                  ],
                  onClick: ({ key }) => runText?.('drama.extract', { asset_types: [key] }),
                }}
              >
                <FileTextOutlined />
                从剧本提取资产
              </Dropdown.Button>
            )}
            {eid && (
              <Button
                icon={<ImportOutlined />}
                disabled={episodeRevision === undefined}
                onClick={() => {
                  setError('')
                  setChooseMember(true)
                }}
              >
                从素材库加入本集
              </Button>
            )}
            {promptVisible && (
              <Space.Compact>
                <Button
                  icon={<ThunderboltOutlined />}
                  loading={batchPromptLoading}
                  disabled={!batchPromptLoading && (!runBatchPrompts || textPending || missingPrompts.targets.length === 0)}
                  title={
                    missingPrompts.targets.length === 0 && allPrompts.targets.length > 0
                      ? '当前素材均已有图片提示词，可从下拉菜单选择全部重新生成'
                      : undefined
                  }
                  onClick={() => {
                    if (missingPrompts.targets.length) runBatchPrompts?.(missingPrompts.targets)
                  }}
                >
                  一键生成提示词
                </Button>
                <Dropdown
                  disabled={!runBatchPrompts || textPending || allPrompts.targets.length === 0}
                  menu={{
                    items: [
                      {
                        key: 'missing',
                        label: missingPrompts.truncated
                          ? `仅生成缺失项（前 ${missingPrompts.targets.length} / ${missingPrompts.total} 项）`
                          : `仅生成缺失项（${missingPrompts.targets.length} 项）`,
                        disabled: missingPrompts.targets.length === 0,
                      },
                      {
                        key: 'all',
                        label: allPrompts.truncated
                          ? `全部重新生成（前 ${allPrompts.targets.length} / ${allPrompts.total} 项）`
                          : `全部重新生成（${allPrompts.targets.length} 项）`,
                        disabled: allPrompts.targets.length === 0,
                      },
                    ],
                    onClick: ({ key }) => {
                      const list = key === 'all' ? allPrompts.targets : missingPrompts.targets
                      if (list.length) runBatchPrompts?.(list)
                    },
                  }}
                >
                  <Button
                    icon={<EllipsisOutlined />}
                    disabled={!runBatchPrompts || textPending || allPrompts.targets.length === 0}
                    aria-label="更多一键生成提示词选项"
                  />
                </Dropdown>
              </Space.Compact>
            )}
            {imageAction && (
              <Space.Compact>
                <Button
                  type="primary"
                  icon={<PictureOutlined />}
                  loading={batchImageLoading}
                  disabled={!batchImageLoading && (!batchImageTrigger || missingImages.targets.length === 0)}
                  title={
                    missingImages.targets.length === 0 && allImages.targets.length > 0
                      ? '当前素材均已有图片，可从下拉菜单选择全部重新生成'
                      : undefined
                  }
                  onClick={() => {
                    if (!canEditNow() || !missingImages.targets.length) return
                    batchImageTrigger?.(missingImages.targets)
                  }}
                >
                  一键生成图片
                </Button>
                <Dropdown
                  disabled={!batchImageTrigger || batchImageLoading || allImages.targets.length === 0}
                  menu={{
                    items: [
                      {
                        key: 'missing',
                        label: missingImages.truncated
                          ? `仅生成缺图素材（前 ${missingImages.targets.length} / ${missingImages.total} 项）`
                          : `仅生成缺图素材（${missingImages.targets.length} 项）`,
                        disabled: missingImages.targets.length === 0,
                      },
                      {
                        key: 'all',
                        label: allImages.truncated
                          ? `全部重新生成（前 ${allImages.targets.length} / ${allImages.total} 项）`
                          : `全部重新生成（${allImages.targets.length} 项）`,
                        disabled: allImages.targets.length === 0,
                      },
                    ],
                    onClick: ({ key }) => {
                      if (!canEditNow()) return
                      const list = key === 'all' ? allImages.targets : missingImages.targets
                      if (list.length) batchImageTrigger?.(list)
                    },
                  }}
                >
                  <Button
                    type="primary"
                    icon={<EllipsisOutlined />}
                    disabled={!batchImageTrigger || batchImageLoading || allImages.targets.length === 0}
                    aria-label="更多一键生成图片选项"
                  />
                </Dropdown>
              </Space.Compact>
            )}
            {imageAction && <BatchImages assets={assets} action={imageAction} current={canEditNow} />}
          </div>
        )}
      </div>

      {showCharacters &&
        renderSection(
          'characters',
          <UserOutlined aria-hidden="true" />,
          assets.characters.length,
          filteredCharacters.length,
          <div className="drama-character-grid">
            {filteredCharacters.map((person) => (
              <article key={person.id} className="drama-character-card">
                <header className="drama-character-head">
                  <div className="drama-character-identity">
                    <span className="drama-character-monogram" aria-hidden="true">
                      {person.name.slice(0, 1)}
                    </span>
                    <div className="drama-character-name-block">
                      <h4 className="drama-character-name">{person.name}</h4>
                      {(person.novel_character_name || person.role) && (
                        <div className="drama-asset-tags">
                          {person.novel_character_name && (
                            <Tag color="blue" icon={<LinkOutlined />}>
                              已关联小说角色 {person.novel_character_name}
                            </Tag>
                          )}
                          {person.role && <Tag>{person.role}</Tag>}
                        </div>
                      )}
                    </div>
                  </div>
                  {controls('characters', person)}
                </header>

                {(person.appearance || person.description) && (
                  <div className="drama-asset-meta-list">
                    {person.appearance && (
                      <div className="drama-asset-field-block">
                        <span className="drama-asset-field-label">样貌特征</span>
                        <p className="drama-asset-field-text">{person.appearance}</p>
                      </div>
                    )}
                    {person.description && (
                      <div className="drama-asset-field-block">
                        <span className="drama-asset-field-label">角色说明</span>
                        <p className="drama-asset-field-text">{person.description}</p>
                      </div>
                    )}
                  </div>
                )}

                <div className="drama-looks-section">
                  <div className="drama-looks-section-head">
                    <span className="drama-looks-section-title">角色造型（{person.looks.length}）</span>
                    {canEdit && (
                      <Button
                        size="small"
                        type="dashed"
                        icon={<PlusOutlined />}
                        disabled={!!eid && episodeRevision === undefined}
                        onClick={() => setSelection({ kind: 'looks', parent: person.id })}
                      >
                        新增造型
                      </Button>
                    )}
                  </div>
                  {person.looks.length > 0 && (
                    <div className="drama-looks-grid">
                      {person.looks.map((look) => (
                        <div key={look.id} className="drama-look-card">
                          <LookPictures
                            look={look}
                            person={person.name}
                            linkedNovel={person.novel_character_id != null}
                            canEdit={canEdit}
                            canEditNow={canEditNow}
                            action={imageAction}
                            onChange={changed}
                          />
                          <div className="drama-look-card-body">
                            <div className="drama-look-card-head">
                              <span className="drama-look-card-title">{look.name}</span>
                              {look.is_default && <Tag color="green">默认造型</Tag>}
                            </div>
                            {look.styling && <p className="drama-asset-card-desc">{look.styling}</p>}
                            {look.image_prompt && <PromptDisclosure prompt={look.image_prompt} />}
                          </div>
                          {canEdit && (
                            <footer className="drama-asset-card-foot">
                              {controls('looks', look, person.id, `${person.name} · ${look.name}`)}
                            </footer>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </article>
            ))}
          </div>,
        )}

      {showScenes &&
        renderSection(
          'scenes',
          <EnvironmentOutlined aria-hidden="true" />,
          assets.scenes.length,
          filteredScenes.length,
          <div className="drama-asset-grid">
            {filteredScenes.map((scene) => (
              <article key={scene.id} className="drama-asset-card">
                <AssetPictures
                  ownerType="scene"
                  asset={scene}
                  label={assetName(scene)}
                  linkedNovel={scene.novel_world_setting_id != null}
                  canEdit={canEdit}
                  canEditNow={canEditNow}
                  action={imageAction}
                  onChange={changed}
                />
                <div className="drama-asset-card-body">
                  <header className="drama-asset-card-header">
                    <h4 className="drama-asset-card-title">{assetName(scene)}</h4>
                    {scene.novel_world_setting_title && (
                      <div className="drama-asset-tags">
                        <Tag color="blue" icon={<LinkOutlined />}>
                          已关联小说地点 {scene.novel_world_setting_title}
                        </Tag>
                      </div>
                    )}
                  </header>
                  {scene.description && <p className="drama-asset-card-desc">{scene.description}</p>}
                  {scene.lighting && (
                    <p className="drama-asset-card-sub">
                      <strong>光线</strong>
                      {scene.lighting}
                    </p>
                  )}
                  {scene.image_prompt && <PromptDisclosure prompt={scene.image_prompt} />}
                </div>
                {canEdit && <footer className="drama-asset-card-foot">{controls('scenes', scene)}</footer>}
              </article>
            ))}
          </div>,
        )}

      {showProps &&
        renderSection(
          'props',
          <TagOutlined aria-hidden="true" />,
          assets.props.length,
          filteredProps.length,
          <div className="drama-asset-grid">
            {filteredProps.map((prop) => (
              <article key={prop.id} className="drama-asset-card">
                <AssetPictures
                  ownerType="prop"
                  asset={prop}
                  label={prop.name}
                  canEdit={canEdit}
                  canEditNow={canEditNow}
                  action={imageAction}
                  onChange={changed}
                />
                <div className="drama-asset-card-body">
                  <header className="drama-asset-card-header">
                    <h4 className="drama-asset-card-title">{prop.name}</h4>
                    {prop.category && (
                      <div className="drama-asset-tags">
                        <Tag>{prop.category}</Tag>
                      </div>
                    )}
                  </header>
                  {prop.description && <p className="drama-asset-card-desc">{prop.description}</p>}
                  {prop.image_prompt && <PromptDisclosure prompt={prop.image_prompt} />}
                </div>
                {canEdit && <footer className="drama-asset-card-foot">{controls('props', prop)}</footer>}
              </article>
            ))}
          </div>,
        )}

      {canEdit && chooseMember && (
        <MembershipDialog
          sid={sid}
          assets={assets}
          busy={busy}
          error={error}
          onAdd={(kind, id) => member(kind, id, true)}
          onClose={() => setChooseMember(false)}
        />
      )}
      {canEdit && selection && (
        <AssetEditor
          pid={pid}
          sid={sid}
          selection={selection}
          canEditNow={canEditNow}
          episode={eid && episodeRevision !== undefined ? { id: eid, revision: episodeRevision } : undefined}
          onSaved={changed}
          onClose={() => setSelection(null)}
        />
      )}
    </div>
  )
}

export default function AssetStep(props: AssetStepProps) {
  return <AssetPanel key={`${props.pid}/${props.sid}/${props.eid ?? ''}`} {...props} />
}
