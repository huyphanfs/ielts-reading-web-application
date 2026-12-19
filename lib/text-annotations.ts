export type TextOffsets = { startOffset: number; endOffset: number }

export type HighlightRange = TextOffsets & {
  id: string
  color: string
}

export function getTextOffsets(root: HTMLElement, range: Range): TextOffsets | null {
  try {
    const startRange = document.createRange()
    startRange.selectNodeContents(root)
    startRange.setEnd(range.startContainer, range.startOffset)

    const endRange = document.createRange()
    endRange.selectNodeContents(root)
    endRange.setEnd(range.endContainer, range.endOffset)

    const startOffset = startRange.toString().length
    const endOffset = endRange.toString().length
    return endOffset > startOffset ? { startOffset, endOffset } : null
  } catch {
    return null
  }
}

export function getRangeAtOffsets(root: HTMLElement, startOffset: number, endOffset: number): Range | null {
  if (startOffset < 0 || endOffset <= startOffset) return null

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let current = walker.nextNode()
  let total = 0
  let startNode: Text | null = null
  let endNode: Text | null = null
  let startNodeOffset = 0
  let endNodeOffset = 0
  let lastNode: Text | null = null

  while (current) {
    const textNode = current as Text
    const length = textNode.data.length
    if (length) {
      lastNode = textNode
      if (!startNode && startOffset <= total + length) {
        startNode = textNode
        startNodeOffset = Math.max(0, startOffset - total)
      }
      if (!endNode && endOffset <= total + length) {
        endNode = textNode
        endNodeOffset = Math.max(0, endOffset - total)
        break
      }
      total += length
    }
    current = walker.nextNode()
  }

  if (!startNode || !lastNode) return null
  if (!endNode) {
    endNode = lastNode
    endNodeOffset = lastNode.data.length
  }

  try {
    const range = document.createRange()
    range.setStart(startNode, Math.min(startNodeOffset, startNode.data.length))
    range.setEnd(endNode, Math.min(endNodeOffset, endNode.data.length))
    return range.collapsed ? null : range
  } catch {
    return null
  }
}

export function applyHighlight(root: HTMLElement, highlight: HighlightRange) {
  if (root.querySelector(`[data-highlight-id="${CSS.escape(highlight.id)}"]`)) return

  const range = getRangeAtOffsets(root, highlight.startOffset, highlight.endOffset)
  if (!range) return

  const ancestor = range.commonAncestorContainer
  const searchRoot = ancestor.nodeType === Node.TEXT_NODE ? ancestor.parentNode : ancestor
  if (!searchRoot) return

  const walker = document.createTreeWalker(searchRoot, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []

  let current = walker.nextNode()
  while (current) {
    const textNode = current as Text
    if (textNode.data.trim().length > 0 && range.intersectsNode(textNode)) {
      textNodes.push(textNode)
    }
    current = walker.nextNode()
  }

  // Duyệt ngược từ cuối về đầu để không làm lệch offset của các TextNode phía trước
  for (let i = textNodes.length - 1; i >= 0; i--) {
    const textNode = textNodes[i]
    const start = textNode === range.startContainer ? range.startOffset : 0
    const end = textNode === range.endContainer ? range.endOffset : textNode.data.length
    if (start >= end) continue

    const slice = textNode.data.slice(start, end)
    if (!slice.trim().length) continue

    try {
      const subRange = document.createRange()
      subRange.setStart(textNode, start)
      subRange.setEnd(textNode, end)

      const mark = document.createElement('mark')
      mark.dataset.highlightId = highlight.id
      mark.style.backgroundColor = highlight.color
      mark.style.borderRadius = '2px'
      mark.style.paddingInline = '0.08em'

      subRange.surroundContents(mark)
    } catch {
      // Bỏ qua text node nếu không thể bọc an toàn
    }
  }
}

export function getHighlightIdsInRange(root: HTMLElement, range: Range) {
  const ids = new Set<string>()
  root.querySelectorAll<HTMLElement>('[data-highlight-id]').forEach((mark) => {
    try {
      if (range.intersectsNode(mark) && mark.dataset.highlightId) {
        ids.add(mark.dataset.highlightId)
      }
    } catch {
      // ignore
    }
  })
  return Array.from(ids)
}

export function removeHighlight(root: HTMLElement | null, id: string) {
  if (!root) return
  const marks = root.querySelectorAll<HTMLElement>(`[data-highlight-id="${CSS.escape(id)}"]`)
  if (!marks.length) return

  marks.forEach((mark) => {
    const parent = mark.parentNode
    if (!parent) return
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark)
    parent.removeChild(mark)
    parent.normalize()
  })
}
