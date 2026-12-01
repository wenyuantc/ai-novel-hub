import { theme } from 'antd'
import type { ReactNode } from 'react'
import { parseNoteMarkdownBlocks, type NoteInlineNode, type NoteMarkdownBlock } from './comments'

function inline(nodes: readonly NoteInlineNode[]): ReactNode[] {
  return nodes.map((node, index) => {
    switch (node.type) {
      case 'text': return node.text
      case 'code': return <code key={index}>{node.text}</code>
      case 'strong': return <strong key={index}>{inline(node.children)}</strong>
      case 'emphasis': return <em key={index}>{inline(node.children)}</em>
      case 'strikethrough': return <del key={index}>{inline(node.children)}</del>
      case 'link': return <a key={index} href={node.href} target="_blank" rel="noopener noreferrer">{inline(node.children)}</a>
    }
  })
}

/** 便签的受限 Markdown 预览；只通过 React 文本节点和白名单元素渲染。 */
export default function NoteMarkdown({ text, className }: { text: string; className?: string }) {
  const { token } = theme.useToken()
  function blocks(nodes: readonly NoteMarkdownBlock[]): ReactNode[] {
    return nodes.map((node, index) => {
      switch (node.type) {
        case 'paragraph': return <p key={index} style={{ whiteSpace: 'pre-wrap', margin: '0 0 8px' }}>{inline(node.children)}</p>
        case 'heading': {
          const Heading = ({ 1: 'h1', 2: 'h2', 3: 'h3', 4: 'h4', 5: 'h5', 6: 'h6' } as const)[node.level]
          return <Heading key={index} style={{ margin: '12px 0 6px', lineHeight: 1.4 }}>{inline(node.children)}</Heading>
        }
        case 'code': return <pre key={index} style={{
          background: token.colorFillQuaternary, borderRadius: token.borderRadius, padding: 8,
          overflowX: 'auto', whiteSpace: 'pre-wrap', margin: '8px 0',
        }}><code>{node.text}</code></pre>
        case 'blockquote': return <blockquote key={index} style={{
          borderInlineStart: `3px solid ${token.colorBorderSecondary}`, paddingInlineStart: 12, margin: '8px 0',
        }}>{blocks(node.children)}</blockquote>
        case 'hr': return <hr key={index} style={{ border: 0, borderBlockStart: `1px solid ${token.colorBorderSecondary}`, margin: '12px 0' }} />
        case 'list': {
          const List = node.ordered ? 'ol' : 'ul'
          return <List key={index} start={node.ordered ? node.start : undefined} style={{ paddingInlineStart: 24, margin: '8px 0' }}>
            {node.items.map((item, itemIndex) => <li key={itemIndex} style={{
              whiteSpace: 'pre-wrap', listStyle: item.checked === undefined ? undefined : 'none',
            }}>
              {item.checked !== undefined && <input
                type="checkbox" checked={item.checked} readOnly disabled
                aria-label={item.checked ? '已完成' : '待完成'} style={{ marginInlineEnd: 6 }}
              />}
              {inline(item.children)}
            </li>)}
          </List>
        }
      }
    })
  }
  return <div className={`drama-canvas-note-markdown${className ? ` ${className}` : ''}`} style={{
    minWidth: 0, overflowWrap: 'anywhere', lineHeight: 1.65,
  }}>{blocks(parseNoteMarkdownBlocks(text))}</div>
}
