/* 普通静态页面；所有数据访问都经 window.aiNovel 的专属 MessagePort。 */
(() => {
  'use strict'
  const sdk = window.aiNovel
  const element = (id) => document.getElementById(id)
  let context
  let chapter = null

  function status(message, error = false) {
    element('status').textContent = message
    element('status').dataset.error = String(error)
  }

  function applyTheme(theme) {
    document.documentElement.style.colorScheme = theme.mode
    for (const [key, value] of Object.entries(theme.token)) {
      document.documentElement.style.setProperty(`--${key}`, typeof value === 'number' ? `${value}px` : value)
    }
  }

  function applyCapabilities() {
    const canEdit = context?.capabilities?.can_edit_content === true
    element('chapter-content').readOnly = !canEdit
    element('save-chapter').disabled = !canEdit || !chapter
    element('generate').disabled = context?.scope === 'project' && !context.capabilities?.can_use_ai
    element('save-note').disabled = element('kv-scope').value === 'project' && !canEdit
  }

  async function run(action) {
    element('controls').disabled = true
    status('正在处理…')
    try { await action() } catch (error) {
      status(`${error.code ? `${error.code}：` : ''}${error.message ?? '请求失败，请重试。'}`, true)
    } finally {
      element('controls').disabled = false
      applyCapabilities()
    }
  }

  async function readChapter() {
    chapter = null
    element('chapter-content').value = ''
    const id = Number(element('chapter').value)
    if (!id) return
    chapter = await sdk.rpc('host.read', { action: 'chapters.get', params: { chapter_id: id } })
    element('chapter-content').value = chapter.content ?? ''
    status(`已读取「${chapter.title}」，正文修订号 ${chapter.content_revision}。`)
  }

  element('load-project').addEventListener('click', () => void run(async () => {
    const [project, chapters] = await Promise.all([
      sdk.rpc('host.read', { action: 'project.get' }), sdk.rpc('host.read', { action: 'chapters.list' }),
    ])
    element('project-summary').textContent = `${project.title} · ${project.chapter_count} 章 · ${project.total_words} 字`
    const select = element('chapter')
    select.replaceChildren()
    for (const item of chapters) {
      const option = document.createElement('option')
      option.value = String(item.id)
      option.textContent = `第 ${item.chapter_no} 章 · ${item.title}`
      select.append(option)
    }
    await readChapter()
    if (!chapters.length) status('当前作品尚无章节，请先在 aiNovel 中创建章节。')
  }))
  element('chapter').addEventListener('change', () => void run(readChapter))
  element('save-chapter').addEventListener('click', () => void run(async () => {
    if (!chapter) return
    const content = element('chapter-content').value
    if (content === (chapter.content ?? '')) { status('正文没有变化。'); return }
    chapter = await sdk.rpc('host.write', {
      action: 'chapters.update',
      params: { chapter_id: chapter.id, content, expected_content_revision: chapter.content_revision },
    })
    element('chapter-content').value = chapter.content ?? ''
    status(`章节已更新，当前正文修订号 ${chapter.content_revision}。`)
  }))
  element('kv-scope').addEventListener('change', () => {
    element('note').value = ''
    applyCapabilities()
    status('已切换保存范围，请读取该范围的便笺。')
  })
  element('save-note').addEventListener('click', () => void run(async () => {
    await sdk.rpc('kv.set', { scope: element('kv-scope').value, key: 'sample.note', value: { text: element('note').value } })
    status('便笺已保存。')
  }))
  element('load-note').addEventListener('click', () => void run(async () => {
    const result = await sdk.rpc('kv.get', { scope: element('kv-scope').value, key: 'sample.note' })
    element('note').value = result.value?.text ?? ''
    status('便笺已读取。')
  }))
  element('generate').addEventListener('click', () => void run(async () => {
    const prompt = element('prompt').value.trim()
    if (!prompt) { status('请先填写提示词。'); return }
    const result = await sdk.rpc('ai.complete', { messages: [{ role: 'user', content: prompt }], max_tokens: 512 })
    element('ai-result').textContent = result.text
    status('AI 建议已生成，尚未写入作品。')
  }))

  sdk.onTheme(applyTheme)
  void (async () => {
    try {
      context = await sdk.ready
      applyTheme(context.theme)
      const inProject = context.scope === 'project'
      element('project-section').hidden = !inProject
      element('project-scope-option').hidden = !inProject
      element('project-scope-option').disabled = !inProject
      element('kv-scope').value = inProject ? 'project' : 'user'
      const settings = await sdk.rpc('settings.get')
      element('context').textContent = `${inProject ? '当前作品' : '全局'} · v${context.version} · 目标章节字数 ${settings.values.target_words} 字`
      element('controls').disabled = false
      applyCapabilities()
      status(inProject ? '已连接，可读取当前作品或保存便笺。' : '已连接，可保存私人便笺或生成 AI 建议；作品操作请从作品导航打开。')
    } catch (error) { status(error.message ?? '连接宿主失败。', true) }
  })()
})()
