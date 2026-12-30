// 安全剪贴板写入工具：优先 navigator.clipboard，受限时回退隐藏 textarea + execCommand，仍失败返回 false 由调用方降级为手动复制弹窗。

export interface CopyResult {
  ok: boolean
  method: 'clipboard' | 'execCommand' | 'manual'
}

/** 尝试将文本写入系统剪贴板；绝不伪报成功。 */
export async function copyTextToClipboard(text: string): Promise<CopyResult> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return { ok: true, method: 'clipboard' }
    } catch {
      // 权限受限或非安全上下文，继续尝试 DOM 回退
    }
  }

  if (typeof document !== 'undefined' && document.body && typeof document.execCommand === 'function') {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.top = '0'
    textarea.style.left = '-9999px'
    textarea.style.opacity = '0'
    textarea.style.pointerEvents = 'none'
    document.body.appendChild(textarea)
    try {
      textarea.focus({ preventScroll: true })
      textarea.select()
      textarea.setSelectionRange(0, text.length)
      const copied = document.execCommand('copy')
      if (copied) return { ok: true, method: 'execCommand' }
    } catch {
      // 回退仍受限
    } finally {
      if (textarea.parentNode) textarea.parentNode.removeChild(textarea)
    }
  }

  return { ok: false, method: 'manual' }
}
