'use client'

import { useEffect, useRef, useState } from 'react'
import {
  AlignLeft,
  Bold,
  BookOpen,
  CheckCircle2,
  HelpCircle,
  ImagePlus,
  IndentDecrease,
  IndentIncrease,
  Italic,
  KeyRound,
  LoaderCircle,
  Save,
  Sparkles,
  Table2,
  Tag,
  TextQuote,
  Underline,
  X,
} from 'lucide-react'
import DOMPurify from 'isomorphic-dompurify'
import { Button } from '@/components/ui/button'
import { createClient } from '@/lib/supabase/client'
import { sanitizeHtml } from '@/lib/sanitize'
import {
  MAX_PASSAGE_TOPICS,
  PASSAGE_TOPICS,
  formatPassageTopics,
  parsePassageTopics,
} from '@/lib/types'
import type { PassageTopic } from '@/lib/types'
import type { LucideIcon } from 'lucide-react'

const supabase = createClient()

type ParsedQuestion = {
  question_number: number
  question_text: string | null
  options: string[] | null
  accepted_answers: string[]
  explanation: string | null
  expected_count?: number
}

type ParsedGroup = {
  instruction: string
  question_category: string
  input_type: 'combo_box' | 'check_box' | 'text_box'
  shared_content: string | null
  shared_options: string[] | null
  questions: ParsedQuestion[]
}

function getQuestionSpan(group: ParsedGroup, q: ParsedQuestion): number {
  if (group.input_type !== 'check_box') return 1
  if (Array.isArray(q.accepted_answers) && q.accepted_answers.length > 1) {
    return q.accepted_answers.length
  }
  if (typeof q.expected_count === 'number' && q.expected_count > 1) {
    return q.expected_count
  }
  if (group.questions.length === 1) {
    const instr = group.instruction ?? ''
    const rangeMatch = instr.match(/questions?\s+(\d{1,2})\s*(?:[–\-&,]|\band\b)\s*(\d{1,2})/i)
    if (rangeMatch) {
      const start = Number(rangeMatch[1])
      const end = Number(rangeMatch[2])
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start && end - start <= 10) {
        return end - start + 1
      }
    }
    const chooseMatch = instr.match(/choose\s+(two|three|four|five|2|3|4|5)\b/i)
    if (chooseMatch) {
      const map: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, '2': 2, '3': 3, '4': 4, '5': 5 }
      return map[chooseMatch[1].toLowerCase()] ?? 2
    }
  }
  return 1
}

type ParsedQuestionsResponse = {
  passageTitle?: string
  suggested_topics?: string[]
  duration_minutes?: number
  question_groups?: ParsedGroup[]
}

type ParsedAnswersResponse = {
  answers?: Array<{
    question_number: number
    accepted_answers: string[]
    explanation: string | null
  }>
}

const QUESTION_TYPES = [
  'True/False/Not Given',
  'Yes/No/Not Given',
  'Multiple Choice',
  'Matching Headings',
  'Matching Information',
  'Matching Features',
  'Sentence Completion',
  'Summary Completion',
  'Short Answer',
  'Diagram / Table / Flow-chart Completion',
] as const

const AI_FONT_SIZES = [
  { label: '12 px', value: '12px' },
  { label: '13 px', value: '13px' },
  { label: '14 px', value: '14px' },
  { label: '15 px', value: '15px' },
  { label: '16 px', value: '16px' },
  { label: '18 px', value: '18px' },
  { label: '20 px', value: '20px' },
] as const

const BLOCK_TAG_NAMES = new Set([
  'P',
  'DIV',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'LI',
  'BLOCKQUOTE',
  'PRE',
  'SECTION',
  'ARTICLE',
  'HEADER',
  'FOOTER',
  'TABLE',
  'UL',
  'OL',
  'HR',
])

const TEXT_ALLOWED_STYLES = new Set([
  'text-align',
  'text-indent',
  'font-weight',
  'font-style',
  'font-size',
  'text-decoration',
  'vertical-align',
])

const MEDIA_TABLE_ALLOWED_STYLES = new Set([
  ...TEXT_ALLOWED_STYLES,
  'width',
  'max-width',
  'height',
  'border',
  'border-collapse',
  'padding',
])

function filterSafeCssStyle(rawStyle: string | null, tagName: string): string {
  if (!rawStyle) return ''
  const upperTag = tagName.toUpperCase()
  const allowSet =
    upperTag === 'TABLE' || upperTag === 'TD' || upperTag === 'TH' || upperTag === 'IMG'
      ? MEDIA_TABLE_ALLOWED_STYLES
      : TEXT_ALLOWED_STYLES

  const kept: string[] = []
  for (const decl of rawStyle.split(';')) {
    const colonIdx = decl.indexOf(':')
    if (colonIdx === -1) continue
    const prop = decl.slice(0, colonIdx).trim().toLowerCase()
    const val = decl.slice(colonIdx + 1).trim()
    if (!prop || !val || !allowSet.has(prop)) continue
    if (/expression|javascript:|url\s*\(/i.test(val)) continue
    kept.push(`${prop}: ${val}`)
  }
  return kept.join('; ')
}

function hasExplicitNumberPrefix(text: string, expectedNum: number): boolean {
  const trimmed = text.replace(/^[\s\u00a0]+/, '')
  const exactRegex = new RegExp(`^(?:\\(?${expectedNum}\\)?\\s*[.):\\-]|${expectedNum}\\s+)`)
  if (exactRegex.test(trimmed)) return true
  return /^\(?\d{1,3}\)?\s*[.):\-]\s+/.test(trimmed)
}

function hasBulletPrefix(text: string): boolean {
  const trimmed = text.replace(/^[\s\u00a0]+/, '')
  return /^[•\-*▪◦‣–—]\s+/.test(trimmed)
}

function stripLeadingBulletFromElement(el: HTMLElement) {
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  let firstText: Text | null = null
  let current = walker.nextNode()
  while (current) {
    if ((current.nodeValue ?? '').trim().length > 0) {
      firstText = current as Text
      break
    }
    current = walker.nextNode()
  }
  if (firstText && firstText.nodeValue) {
    firstText.nodeValue = firstText.nodeValue.replace(/^[\s\u00a0]*[•·▪●◦‣*–—\-]\s+/, '')
  }
}

function convertListsToExplicitParagraphs(doc: Document, stripBullets = false) {
  const lists = Array.from(doc.body.querySelectorAll('ol, ul'))
  // Duyệt từ trong ra ngoài để xử lý tốt cả danh sách lồng nhau
  for (const list of lists.reverse()) {
    const isOrdered = list.tagName === 'OL'
    const startAttr = Number(list.getAttribute('start'))
    let currentNum = Number.isFinite(startAttr) && startAttr > 0 ? Math.floor(startAttr) : 1

    const fragment = doc.createDocumentFragment()
    const items = Array.from(list.children).filter((child) => child.tagName === 'LI')

    for (const li of items) {
      if (isOrdered) {
        const valAttr = Number(li.getAttribute('value'))
        if (Number.isFinite(valAttr) && valAttr > 0) {
          currentNum = Math.floor(valAttr)
        }
      }

      const p = doc.createElement('p')
      const safeStyle = filterSafeCssStyle(li.getAttribute('style'), 'P')
      if (safeStyle) p.setAttribute('style', safeStyle)

      while (li.firstChild) {
        p.appendChild(li.firstChild)
      }

      if (stripBullets) {
        stripLeadingBulletFromElement(p)
      }

      const currentText = p.textContent ?? ''
      if (isOrdered) {
        if (!hasExplicitNumberPrefix(currentText, currentNum)) {
          const prefixEl = doc.createElement('strong')
          prefixEl.textContent = `${currentNum}. `
          p.insertBefore(prefixEl, p.firstChild)
        }
        currentNum += 1
      } else if (!stripBullets && currentText.trim() && !hasBulletPrefix(currentText)) {
        p.insertBefore(doc.createTextNode('• '), p.firstChild)
      }

      fragment.appendChild(p)
    }

    list.replaceWith(fragment)
  }
}

function convertNewlinesInTextNodesToBr(doc: Document) {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []
  let current = walker.nextNode()
  while (current) {
    textNodes.push(current as Text)
    current = walker.nextNode()
  }

  for (const node of textNodes) {
    const raw = node.nodeValue ?? ''
    if (!raw.includes('\n') && !raw.includes('\r')) continue
    const normalized = raw.replace(/\r\n?/g, '\n')
    const parts = normalized.split('\n')
    const frag = doc.createDocumentFragment()
    parts.forEach((part, idx) => {
      if (part) frag.appendChild(doc.createTextNode(part))
      if (idx < parts.length - 1) {
        frag.appendChild(doc.createElement('br'))
      }
    })
    node.parentNode?.replaceChild(frag, node)
  }
}

function splitParagraphsOnBr(doc: Document) {
  const paragraphs = Array.from(doc.body.querySelectorAll('p'))
  for (const p of paragraphs) {
    if (!p.querySelector('br')) continue
    const parent = p.parentNode
    if (!parent) continue

    const baseStyle = p.getAttribute('style')
    const segments: Node[][] = [[]]

    for (const child of Array.from(p.childNodes)) {
      if (child.nodeType === Node.ELEMENT_NODE && (child as Element).tagName === 'BR') {
        segments.push([])
      } else {
        segments[segments.length - 1].push(child)
      }
    }

    const frag = doc.createDocumentFragment()
    for (const seg of segments) {
      const hasContent = seg.some(
        (n) =>
          (n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim().length > 0) ||
          n.nodeType === Node.ELEMENT_NODE,
      )
      if (!hasContent) continue
      const newP = doc.createElement('p')
      if (baseStyle) newP.setAttribute('style', baseStyle)
      seg.forEach((n) => newP.appendChild(n))
      frag.appendChild(newP)
    }

    parent.replaceChild(frag, p)
  }
}

function normalizeClipboardHtml(rawHtml: string, options: { stripBullets?: boolean } = {}): string {
  if (typeof window === 'undefined' || !rawHtml.trim()) return rawHtml

  const doc = new DOMParser().parseFromString(rawHtml, 'text/html')

  // Xóa thẻ rác từ Word / Google Docs / trình duyệt
  doc.querySelectorAll('script, style, meta, link, title, xml, o\\:p').forEach((el) => el.remove())

  // 1. Chuyển <ol><li> và <ul><li> thành các đoạn <p> (tự bỏ bullet nếu stripBullets = true)
  convertListsToExplicitParagraphs(doc, Boolean(options.stripBullets))

  // 2. Chuyển <span style="..."> (Google Docs / MS Word) thành thẻ ngữ nghĩa <strong>, <em>, <u>, <sub>, <sup>
  const spans = Array.from(doc.body.querySelectorAll('span'))
  for (const span of spans.reverse()) {
    const style = span.style
    const fontWeight = style.fontWeight?.toLowerCase() || ''
    const numericWeight = Number(fontWeight)
    const isBold =
      fontWeight === 'bold' ||
      fontWeight === 'bolder' ||
      (Number.isFinite(numericWeight) && numericWeight >= 600)
    const isItalic = style.fontStyle?.toLowerCase() === 'italic'
    const textDeco = (style.textDecoration || style.textDecorationLine || '').toLowerCase()
    const isUnderline = textDeco.includes('underline')
    const isStrike = textDeco.includes('line-through')
    const vAlign = style.verticalAlign?.toLowerCase() || ''

    let wrapper: HTMLElement | null = null
    const wrapWith = (tagName: string) => {
      const el = doc.createElement(tagName)
      if (wrapper) {
        el.appendChild(wrapper)
      } else {
        while (span.firstChild) el.appendChild(span.firstChild)
      }
      wrapper = el
    }

    if (vAlign === 'super') wrapWith('sup')
    if (vAlign === 'sub') wrapWith('sub')
    if (isStrike) wrapWith('s')
    if (isUnderline) wrapWith('u')
    if (isItalic) wrapWith('em')
    if (isBold) wrapWith('strong')

    if (wrapper) {
      span.replaceWith(wrapper)
    } else {
      span.replaceWith(...Array.from(span.childNodes))
    }
  }

  // 3. Biến ký tự \n trong text node (từ PDF / ChatGPT / pre-wrap) thành <br> để không mất xuống dòng
  convertNewlinesInTextNodesToBr(doc)

  // 4. Chuyển <div> / <section> / <article> / <pre> thành <p> để không bị dính dòng khi dán
  const containers = Array.from(doc.body.querySelectorAll('div, section, article, header, footer, pre'))
  for (const div of containers.reverse()) {
    const hasBlockChild = Array.from(div.children).some((child) => BLOCK_TAG_NAMES.has(child.tagName))
    if (hasBlockChild) {
      div.replaceWith(...Array.from(div.childNodes))
    } else {
      const p = doc.createElement('p')
      const safeStyle = filterSafeCssStyle(div.getAttribute('style'), 'P')
      if (safeStyle) p.setAttribute('style', safeStyle)
      while (div.firstChild) p.appendChild(div.firstChild)
      div.replaceWith(p)
    }
  }

  // 5. Lọc style an toàn trên các thẻ còn lại (loại bỏ width/padding rác từ Word/web)
  doc.body.querySelectorAll('*').forEach((el) => {
    const safeStyle = filterSafeCssStyle(el.getAttribute('style'), el.tagName)
    if (safeStyle) {
      el.setAttribute('style', safeStyle)
    } else {
      el.removeAttribute('style')
    }
  })

  // 6. Bọc các đoạn text trần nằm trực tiếp dưới body thành thẻ <p>
  const topNodes = Array.from(doc.body.childNodes)
  let inlineBuffer: Node[] = []
  const flushInlineBuffer = (beforeNode: Node | null) => {
    const hasMeaningfulContent = inlineBuffer.some(
      (n) =>
        (n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim().length > 0) ||
        (n.nodeType === Node.ELEMENT_NODE && (n as Element).tagName !== 'BR'),
    )
    if (hasMeaningfulContent) {
      const p = doc.createElement('p')
      inlineBuffer.forEach((n) => p.appendChild(n))
      doc.body.insertBefore(p, beforeNode)
    } else {
      inlineBuffer.forEach((n) => n.parentNode?.removeChild(n))
    }
    inlineBuffer = []
  }

  for (const node of topNodes) {
    const isBlockElement = node.nodeType === Node.ELEMENT_NODE && BLOCK_TAG_NAMES.has((node as Element).tagName)
    if (isBlockElement) {
      flushInlineBuffer(node)
    } else {
      inlineBuffer.push(node)
    }
  }
  flushInlineBuffer(null)

  // 7. Tách các thẻ <p> có chứa <br> thành từng thẻ <p> độc lập
  splitParagraphsOnBr(doc)

  // 8. Nếu bật stripBullets (ô Đáp án & Giải thích), loại bỏ ký tự bullet đầu mọi đoạn và xóa đoạn trống
  if (options.stripBullets) {
    for (const p of Array.from(doc.body.querySelectorAll('p'))) {
      stripLeadingBulletFromElement(p)
      if (!p.textContent?.trim() && !p.querySelector('img, table')) {
        p.remove()
      }
    }
  }

  return doc.body.innerHTML
}

function sanitizeRichPaste(html: string, options: { stripBullets?: boolean } = {}): string {
  const normalized = normalizeClipboardHtml(html, options)
  const clean = DOMPurify.sanitize(normalized, {
    USE_PROFILES: { html: true },
    ALLOWED_TAGS: [
      'p',
      'br',
      'strong',
      'b',
      'em',
      'i',
      'u',
      's',
      'sub',
      'sup',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'img',
      'table',
      'colgroup',
      'col',
      'tbody',
      'thead',
      'tfoot',
      'tr',
      'td',
      'th',
      'ul',
      'ol',
      'li',
      'blockquote',
      'font',
    ],
    ALLOWED_ATTR: ['src', 'alt', 'width', 'height', 'style', 'size', 'colspan', 'rowspan', 'align', 'valign'],
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'style', 'a'],
    FORBID_ATTR: ['class', 'id', 'srcdoc', 'color', 'face', 'bgcolor', 'background'],
  })

  return clean
    .replace(/<p>\s*(?:&nbsp;|\u00a0|<br\s*\/?>)?\s*<\/p>/gi, '')
    .trim()
}

function escapeHtmlText(text: string) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function plainTextToHtml(text: string, options: { stripBullets?: boolean } = {}): string {
  const normalized = text.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return ''

  const lines = normalized.split('\n')
  const paragraphs: string[] = []

  for (const rawLine of lines) {
    let trimmed = rawLine.trim()
    if (options.stripBullets) {
      trimmed = trimmed.replace(/^[•·▪●◦‣*–—\-]\s+/, '').trim()
    }
    if (!trimmed) continue
    paragraphs.push(`<p>${escapeHtmlText(trimmed)}</p>`)
  }

  return paragraphs.join('')
}

function splitInlineNumberedItems(html: string): string {
  // Tách các câu bị dính liền trên cùng một dòng:
  // VD: "Part 2: True / False / Not Given (7–13) 7. FALSE ..." -> tách trước "7. "
  // VD: "...đại dịch COVID-19). 8. FALSE – ..." -> tách trước "8. "
  return html
    .replace(
      /(\b(?:Part\s*\d+|Questions?\s*\d+\s*[–\-]\s*\d+)[^<]{0,60}?)\s+(?=(?:<strong>\s*)?\d{1,2}\s*[.)]\s+)/gi,
      '$1</p><p>',
    )
    .replace(
      /([.!?)"”'’])\s+(?=(?:<strong>\s*)?\d{1,2}\s*[.)]\s+(?:[A-ZĐÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴÈÉẸẺẼÊỀẾỆỂỄÌÍỊỈĨÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠÙÚỤỦŨƯỪỨỰỬỮỲÝỴỶỸ]|<strong>))/g,
      '$1</p><p>',
    )
}

function insertHtmlAtCursor(editor: HTMLDivElement, html: string) {
  editor.focus()
  const sel = window.getSelection()

  // Nếu ô đang trống hoàn toàn, gán trực tiếp để tránh lồng thẻ
  const isEffectivelyEmpty =
    !editor.textContent?.trim() && !editor.querySelector('img, table, ul, ol, blockquote')
  if (isEffectivelyEmpty) {
    editor.innerHTML = html
    const range = document.createRange()
    range.selectNodeContents(editor)
    range.collapse(false)
    sel?.removeAllRanges()
    sel?.addRange(range)
    return
  }

  if (sel && sel.rangeCount > 0 && editor.contains(sel.anchorNode)) {
    const range = sel.getRangeAt(0)
    range.deleteContents()

    const temp = document.createElement('div')
    temp.innerHTML = html
    const containsBlock = Array.from(temp.children).some((child) => BLOCK_TAG_NAMES.has(child.tagName))

    // Tìm thẻ block trực tiếp dưới editor (tránh lỗi chèn <p> vào bên trong <p> làm nhảy chữ)
    let anchorEl: HTMLElement | null =
      range.startContainer instanceof HTMLElement
        ? range.startContainer
        : range.startContainer.parentElement
    while (anchorEl && anchorEl.parentElement !== editor && anchorEl !== editor) {
      anchorEl = anchorEl.parentElement
    }

    if (containsBlock && anchorEl && anchorEl !== editor && BLOCK_TAG_NAMES.has(anchorEl.tagName)) {
      const afterRange = document.createRange()
      afterRange.setStart(range.endContainer, range.endOffset)
      afterRange.setEndAfter(anchorEl.lastChild || anchorEl)
      const trailingFrag = afterRange.extractContents()

      const frag = document.createDocumentFragment()
      let lastInserted: Node | null = null
      while (temp.firstChild) {
        lastInserted = temp.firstChild
        frag.appendChild(temp.firstChild)
      }

      const trailingHasContent =
        (trailingFrag.textContent ?? '').trim().length > 0 ||
        Boolean(trailingFrag.querySelector('img, table'))

      if (trailingHasContent) {
        const trailingP = document.createElement('p')
        trailingP.appendChild(trailingFrag)
        frag.appendChild(trailingP)
      }

      const referenceNode = anchorEl.nextSibling
      if (!anchorEl.textContent?.trim() && !anchorEl.querySelector('img, table')) {
        anchorEl.replaceWith(frag)
      } else {
        editor.insertBefore(frag, referenceNode)
      }

      if (lastInserted) {
        const caretRange = document.createRange()
        caretRange.selectNodeContents(lastInserted)
        caretRange.collapse(false)
        sel.removeAllRanges()
        sel.addRange(caretRange)
      }
      return
    }

    const frag = document.createDocumentFragment()
    let lastInserted: Node | null = null
    while (temp.firstChild) {
      lastInserted = temp.firstChild
      frag.appendChild(temp.firstChild)
    }

    range.insertNode(frag)
    if (lastInserted) {
      const afterRange = document.createRange()
      afterRange.setStartAfter(lastInserted)
      afterRange.collapse(true)
      sel.removeAllRanges()
      sel.addRange(afterRange)
    }
  } else {
    editor.insertAdjacentHTML('beforeend', html)
  }
}

function ToolbarButton({
  icon: Icon,
  label,
  onClick,
  disabled = false,
}: {
  icon: LucideIcon
  label: string
  onClick: () => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onMouseDown={(e) => {
        e.preventDefault()
        if (!disabled) onClick()
      }}
      title={label}
      aria-label={label}
      className="flex size-8 items-center justify-center rounded-md text-slate-600 transition hover:bg-sky-50 hover:text-sky-700 disabled:cursor-not-allowed disabled:opacity-50"
    >
      <Icon className="size-4" />
    </button>
  )
}

function RichFormatTextBox({
  label,
  placeholder,
  editorRef,
  minHeight = 170,
  onContentChange,
  stripBullets = false,
  compactSpacing = false,
}: {
  label: string
  placeholder: string
  editorRef: React.RefObject<HTMLDivElement | null>
  minHeight?: number
  onContentChange?: () => void
  stripBullets?: boolean
  compactSpacing?: boolean
}) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [uploadingImage, setUploadingImage] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)

  const ensureParagraphSeparator = () => {
    try {
      document.execCommand('defaultParagraphSeparator', false, 'p')
    } catch {
      // Bỏ qua nếu trình duyệt không hỗ trợ
    }
  }

  const exec = (command: string, value?: string) => {
    editorRef.current?.focus()
    ensureParagraphSeparator()
    document.execCommand(command, false, value)
    onContentChange?.()
  }

  const applyFontSize = (sizePx: string) => {
    const editor = editorRef.current
    if (!editor) return
    editor.focus()
    const sel = window.getSelection()
    if (sel && sel.rangeCount > 0 && !sel.isCollapsed && editor.contains(sel.anchorNode)) {
      // Dùng tạm size="7" rồi đổi thẻ <font size="7"> thành <span style="font-size: XXpx"> để áp đúng pixel
      document.execCommand('fontSize', false, '7')
      editor.querySelectorAll('font[size="7"]').forEach((fontEl) => {
        const span = document.createElement('span')
        span.style.fontSize = sizePx
        while (fontEl.firstChild) {
          span.appendChild(fontEl.firstChild)
        }
        fontEl.replaceWith(span)
      })
    } else {
      // Nếu không bôi đen chữ thì đổi cỡ chữ hiển thị mặc định cho cả ô soạn thảo
      editor.style.fontSize = sizePx
    }
    onContentChange?.()
  }

  const toggleFirstLineIndent = () => {
    const editor = editorRef.current
    if (!editor) return
    editor.focus()
    const sel = window.getSelection()
    let targetEl: HTMLElement | null = null
    if (sel && sel.rangeCount > 0) {
      const node = sel.anchorNode
      const el = node instanceof HTMLElement ? node : node?.parentElement
      targetEl = el?.closest('p, li, div, blockquote') as HTMLElement | null
    }
    if (targetEl && editor.contains(targetEl) && targetEl !== editor) {
      targetEl.style.textIndent = targetEl.style.textIndent === '2em' ? '' : '2em'
    } else {
      document.execCommand('indent')
    }
    onContentChange?.()
  }

  const insertTable = () => {
    const rows = Number(window.prompt('Số hàng (1–12):', '3'))
    if (!Number.isFinite(rows) || rows < 1) return
    const columns = Number(window.prompt('Số cột (1–8):', '3'))
    if (!Number.isFinite(columns) || columns < 1) return
    const safeRows = Math.min(12, Math.floor(rows))
    const safeColumns = Math.min(8, Math.floor(columns))
    const cells = '<td><br></td>'.repeat(safeColumns)
    const markup = `<table><tbody>${Array.from({ length: safeRows }, () => `<tr>${cells}</tr>`).join('')}</tbody></table><p><br></p>`
    exec('insertHTML', markup)
  }

  const uploadAndInsertImage = async (file: File | undefined) => {
    setUploadError(null)
    if (!file) return
    if (!file.type.startsWith('image/')) {
      setUploadError('Chỉ hỗ trợ tệp hình ảnh (PNG, JPG, WEBP, GIF).')
      return
    }
    if (file.size > 5 * 1024 * 1024) {
      setUploadError('Dung lượng ảnh tối đa là 5 MB.')
      return
    }

    setUploadingImage(true)
    try {
      const extension = file.name.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '') || 'png'
      const path = `passages/${crypto.randomUUID()}.${extension}`
      const { error } = await supabase.storage.from('passage-images').upload(path, file, {
        cacheControl: '3600',
        contentType: file.type,
        upsert: false,
      })

      if (error) {
        setUploadError('Không thể tải ảnh lên Supabase Storage. Kiểm tra bucket "passage-images" và quyền admin.')
        setUploadingImage(false)
        return
      }

      const { data } = supabase.storage.from('passage-images').getPublicUrl(path)
      const img = document.createElement('img')
      img.src = data.publicUrl
      img.alt = file.name.replace(/\.[^.]+$/, '') || 'Hình minh họa'
      img.style.maxWidth = '100%'

      editorRef.current?.focus()
      document.execCommand('insertHTML', false, `${img.outerHTML}<p><br></p>`)
      onContentChange?.()
    } catch {
      setUploadError('Lỗi kết nối khi tải hình ảnh lên.')
    } finally {
      setUploadingImage(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const items = Array.from(e.clipboardData.items || [])
    const imageItem = items.find((item) => item.type.startsWith('image/'))
    if (imageItem) {
      e.preventDefault()
      const file = imageItem.getAsFile()
      if (file) void uploadAndInsertImage(file)
      return
    }

    e.preventDefault()
    ensureParagraphSeparator()
    const html = e.clipboardData.getData('text/html')
    const plain = e.clipboardData.getData('text/plain')

    let cleanHtml = ''
    if (html && html.trim()) {
      cleanHtml = sanitizeRichPaste(html, { stripBullets })
    }

    // Nếu HTML bị gộp thành 1 đoạn duy nhất trong khi text/plain có nhiều dòng (copy từ PDF/chat), ưu tiên giữ xuống dòng từ text/plain
    const plainLineCount = plain
      ? plain
          .replace(/\r\n?/g, '\n')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean).length
      : 0
    const htmlParagraphCount = (cleanHtml.match(/<(?:p|li|tr|h[1-6]|blockquote)\b/gi) || []).length
    const hasRichMedia = /<(?:img|table)\b/i.test(cleanHtml)

    if ((!cleanHtml || (plainLineCount >= 2 && htmlParagraphCount <= 1 && !hasRichMedia)) && plain) {
      cleanHtml = plainTextToHtml(plain, { stripBullets })
    }

    if (cleanHtml && editorRef.current) {
      insertHtmlAtCursor(editorRef.current, cleanHtml)
      onContentChange?.()
    }
  }

  const autoFormatParagraphs = () => {
    const el = editorRef.current
    if (!el) return
    el.focus()

    const currentHtml = el.innerHTML.trim()
    if (!currentHtml) return

    const withSplitLines = splitInlineNumberedItems(
      currentHtml
        .replace(/(<br\s*\/?>\s*)+/gi, '</p><p>'),
    )
    const normalizedHtml = sanitizeRichPaste(withSplitLines, { stripBullets })

    if (normalizedHtml) {
      el.innerHTML = normalizedHtml
      const sel = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(el)
      range.collapse(false)
      sel?.removeAllRanges()
      sel?.addRange(range)
      onContentChange?.()
    }
  }

  return (
    <div className="space-y-1.5">
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-1 border-b border-slate-200 bg-slate-50 px-2 py-1.5">
          <div className="flex flex-wrap items-center gap-1">
            <label className="sr-only" htmlFor={`${label}-font-size`}>Cỡ chữ</label>
            <select
              id={`${label}-font-size`}
              aria-label="Chọn cỡ chữ"
              defaultValue="14px"
              onChange={(e) => applyFontSize(e.target.value)}
              className="h-7 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-700 outline-none focus:border-sky-400"
            >
              {AI_FONT_SIZES.map((size) => (
                <option key={size.value} value={size.value}>
                  {size.label}
                </option>
              ))}
            </select>

            <span className="mx-1 h-5 w-px bg-slate-200" />
            <ToolbarButton icon={Bold} label="In đậm" onClick={() => exec('bold')} />
            <ToolbarButton icon={Italic} label="In nghiêng" onClick={() => exec('italic')} />
            <ToolbarButton icon={Underline} label="Gạch chân" onClick={() => exec('underline')} />
            <span className="mx-1 h-5 w-px bg-slate-200" />

            <ToolbarButton icon={TextQuote} label="Thụt đầu dòng đoạn văn (2em)" onClick={toggleFirstLineIndent} />
            <ToolbarButton icon={IndentIncrease} label="Thụt lề vào" onClick={() => exec('indent')} />
            <ToolbarButton icon={IndentDecrease} label="Giảm thụt lề" onClick={() => exec('outdent')} />
            <span className="mx-1 h-5 w-px bg-slate-200" />

            <ToolbarButton icon={Table2} label="Chèn bảng (Table)" onClick={insertTable} />
            <ToolbarButton
              icon={ImagePlus}
              label={uploadingImage ? 'Đang tải ảnh lên...' : 'Chèn hình ảnh'}
              onClick={() => fileInputRef.current?.click()}
              disabled={uploadingImage}
            />
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              className="sr-only"
              aria-label={`Chọn hình ảnh cho ${label}`}
              onChange={(e) => void uploadAndInsertImage(e.target.files?.[0])}
            />
            {uploadingImage && (
              <span className="inline-flex items-center gap-1 px-1.5 text-xs font-medium text-sky-700">
                <LoaderCircle className="size-3.5 animate-spin" /> Đang tải ảnh...
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={autoFormatParagraphs}
            className="inline-flex h-7 items-center rounded-md border border-sky-200 bg-sky-50/80 px-2.5 text-[11px] font-semibold text-sky-700 transition hover:bg-sky-100"
          >
            <AlignLeft className="mr-1 size-3" /> Tự động tách đoạn &amp; xuống dòng
          </button>
        </div>

        <div
          ref={editorRef}
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-label={label}
          aria-multiline="true"
          onFocus={ensureParagraphSeparator}
          onInput={() => onContentChange?.()}
          onPaste={handlePaste}
          data-placeholder={placeholder}
          style={{ minHeight }}
          className={`${compactSpacing ? 'rich-content-compact' : 'rich-content'} max-h-[300px] overflow-y-auto break-words px-4 py-3 text-sm leading-relaxed text-slate-800 outline-none [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky-400 [&:empty]:before:text-slate-400 [&:empty]:before:content-[attr(data-placeholder)]`}
        />
      </div>

      {uploadError && (
        <p role="alert" className="rounded-md bg-rose-50 px-2.5 py-1.5 text-xs text-rose-700">
          {uploadError}
        </p>
      )}
    </div>
  )
}

export function AIParseTestModal({
  open,
  onClose,
  onSaved,
}: {
  open: boolean
  onClose: () => void
  onSaved: (passageId: string) => void
}) {
  const [targetPart, setTargetPart] = useState<1 | 2 | 3>(1)
  const [passageTitle, setPassageTitle] = useState('')
  const [selectedTopics, setSelectedTopics] = useState<PassageTopic[]>([])
  const [durationMinutes, setDurationMinutes] = useState(20)
  const [questionCount, setQuestionCount] = useState(13)
  const [autoDetectTypes, setAutoDetectTypes] = useState(true)
  const [questionTypes, setQuestionTypes] = useState<string[]>([])

  const [savedPassageId, setSavedPassageId] = useState<string | null>(null)

  const passageEditorRef = useRef<HTMLDivElement>(null)
  const questionsEditorRef = useRef<HTMLDivElement>(null)
  const answersEditorRef = useRef<HTMLDivElement>(null)

  const [savingPassage, setSavingPassage] = useState(false)
  const [passageDone, setPassageDone] = useState(false)

  const [parsingQuestions, setParsingQuestions] = useState(false)
  const [questionsDone, setQuestionsDone] = useState(false)
  const [parsedGroups, setParsedGroups] = useState<ParsedGroup[]>([])

  const [parsingAnswers, setParsingAnswers] = useState(false)
  const [answersDone, setAnswersDone] = useState(false)
  const [matchedAnswersCount, setMatchedAnswersCount] = useState(0)

  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setError(null)
    setNotice(null)
  }, [open])

  const resetModalState = () => {
    setTargetPart(1)
    setPassageTitle('')
    setSelectedTopics([])
    setDurationMinutes(20)
    setQuestionCount(13)
    setAutoDetectTypes(true)
    setQuestionTypes([])
    setSavedPassageId(null)
    setPassageDone(false)
    setQuestionsDone(false)
    setParsedGroups([])
    setAnswersDone(false)
    setMatchedAnswersCount(0)
    setError(null)
    setNotice(null)
    if (passageEditorRef.current) passageEditorRef.current.innerHTML = ''
    if (questionsEditorRef.current) questionsEditorRef.current.innerHTML = ''
    if (answersEditorRef.current) answersEditorRef.current.innerHTML = ''
  }

  const handleCloseModal = () => {
    resetModalState()
    onClose()
  }

  const toggleTopic = (topicItem: PassageTopic) => {
    setPassageDone(false)
    setSelectedTopics((current) => {
      if (current.includes(topicItem)) {
        return current.filter((t) => t !== topicItem)
      }
      if (current.length >= MAX_PASSAGE_TOPICS) {
        return current
      }
      return [...current, topicItem]
    })
  }

  const toggleType = (type: string) => {
    setQuestionTypes((current) =>
      current.includes(type) ? current.filter((t) => t !== type) : [...current, type],
    )
  }

  const handleSavePassage = async (): Promise<string | null> => {
    setError(null)
    setNotice(null)

    const rawHtml = passageEditorRef.current?.innerHTML ?? ''
    const plainText = passageEditorRef.current?.innerText?.trim() ?? ''
    const hasImage = Boolean(passageEditorRef.current?.querySelector('img'))

    if (plainText.length < 20 && !hasImage) {
      setError('Phần 1 (Bài đọc): Vui lòng nhập nội dung bài đọc hoặc chèn hình ảnh.')
      return null
    }

    const derivedTitle =
      passageTitle.trim() ||
      plainText.split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 120) ||
      `Passage ${targetPart}`

    setSavingPassage(true)
    try {
      const basePayload = {
        title: derivedTitle,
        content: sanitizeHtml(rawHtml),
        passage_part: targetPart,
        is_test_only: false,
        time_limit: Math.max(1, Number(durationMinutes) || 20),
      }
      const fullPayload = {
        ...basePayload,
        topic: formatPassageTopics(selectedTopics),
      }

      if (savedPassageId) {
        let updateRes = await supabase
          .from('passages')
          .update(fullPayload)
          .eq('id', savedPassageId)

        if (updateRes.error && updateRes.error.message?.toLowerCase().includes('topic')) {
          updateRes = await supabase
            .from('passages')
            .update(basePayload)
            .eq('id', savedPassageId)

          if (!updateRes.error) {
            setPassageTitle(derivedTitle)
            setPassageDone(true)
            setNotice(
              'Đã cập nhật bài đọc, nhưng bảng passages trên Supabase chưa có cột "topic". Hãy chạy SQL: alter table passages add column topic text;',
            )
            return savedPassageId
          }
        }

        if (updateRes.error) {
          setError('Không thể cập nhật bài đọc. Kiểm tra quyền admin.')
          return null
        }
        setPassageTitle(derivedTitle)
        setPassageDone(true)
        setNotice(
          selectedTopics.length
            ? `Đã cập nhật Phần 1 (Bài đọc) với chủ đề: ${selectedTopics.join(', ')}.`
            : 'Đã cập nhật nội dung Phần 1 (Bài đọc) lên hệ thống.',
        )
        return savedPassageId
      } else {
        let insertRes = await supabase
          .from('passages')
          .insert({ ...fullPayload, question_count: 0 })
          .select('id')
          .single()

        if (insertRes.error && insertRes.error.message?.toLowerCase().includes('topic')) {
          insertRes = await supabase
            .from('passages')
            .insert({ ...basePayload, question_count: 0 })
            .select('id')
            .single()

          if (!insertRes.error && insertRes.data) {
            setSavedPassageId(insertRes.data.id)
            setPassageTitle(derivedTitle)
            setPassageDone(true)
            setNotice(
              'Đã lưu bài đọc, nhưng bảng passages trên Supabase chưa có cột "topic". Hãy chạy SQL: alter table passages add column topic text;',
            )
            return insertRes.data.id
          }
        }

        if (insertRes.error || !insertRes.data) {
          setError('Không thể lưu bài đọc mới. Kiểm tra kết nối Supabase và quyền admin.')
          return null
        }
        setSavedPassageId(insertRes.data.id)
        setPassageTitle(derivedTitle)
        setPassageDone(true)
        setNotice(
          selectedTopics.length
            ? `Đã lưu xong Phần 1 (Bài đọc · Chủ đề: ${selectedTopics.join(', ')}). Bạn có thể tiếp tục Phần 2 hoặc Phần 3.`
            : 'Đã lưu xong Phần 1 (Bài đọc). Bạn có thể tiếp tục Phần 2 hoặc Phần 3.',
        )
        return insertRes.data.id
      }
    } finally {
      setSavingPassage(false)
    }
  }

  const postParseWithRetry = async (payload: Record<string, unknown>, maxAttempts = 2) => {
    let lastRes: Response | null = null
    let lastData: Record<string, unknown> = {}

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt > 1) {
        setNotice(`Máy chủ AI đang bận, tự động thử lại lần ${attempt}/${maxAttempts}...`)
        await new Promise((r) => setTimeout(r, 800))
      }
      const res = await fetch('/api/ai-parse-test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await res.json().catch(() => ({}))
      lastRes = res
      lastData = data

      if (res.ok) {
        return { res, data }
      }
      // Không retry ở client nếu đã bị timeout (504) hoặc lỗi 4xx
      if (![429, 502, 503].includes(res.status)) {
        return { res, data }
      }
    }

    return { res: lastRes!, data: lastData }
  }

  const handleExtractQuestions = async () => {
    setError(null)
    setNotice(null)

    const qHtml = questionsEditorRef.current?.innerHTML ?? ''
    const qText = questionsEditorRef.current?.innerText?.trim() ?? ''
    const hasImage = Boolean(questionsEditorRef.current?.querySelector('img'))

    if (qText.length < 15 && !hasImage) {
      setError('Phần 2 (Câu hỏi): Vui lòng dán nội dung câu hỏi vào ô số 2.')
      return
    }

    let activePassageId = savedPassageId
    if (!activePassageId) {
      activePassageId = await handleSavePassage()
      if (!activePassageId) return
    }

    setParsingQuestions(true)
    try {
      const { res, data } = await postParseWithRetry({
        mode: 'questions',
        questionContent: sanitizeHtml(qHtml),
        passageTitle,
        questionTypes: autoDetectTypes ? [] : questionTypes,
        questionCount,
      })
      if (!res.ok) {
        setError(data.error || 'Không thể phân tích câu hỏi.')
        return
      }

      const result = data.result as ParsedQuestionsResponse
      const groups = Array.isArray(result.question_groups) ? result.question_groups : []
      if (!groups.length) {
        setError('AI không tìm thấy nhóm câu hỏi nào. Hãy kiểm tra lại nội dung ô Câu hỏi.')
        return
      }

      const passageUpdates: Record<string, unknown> = {}
      if (!passageTitle.trim() && result.passageTitle?.trim()) {
        setPassageTitle(result.passageTitle.trim())
        passageUpdates.title = result.passageTitle.trim()
      }

      let appliedTopics = selectedTopics
      if (selectedTopics.length === 0 && Array.isArray(result.suggested_topics) && result.suggested_topics.length > 0) {
        const aiTopics = parsePassageTopics(result.suggested_topics.join(', '))
        if (aiTopics.length > 0) {
          setSelectedTopics(aiTopics)
          appliedTopics = aiTopics
          passageUpdates.topic = formatPassageTopics(aiTopics)
        }
      }

      if (Object.keys(passageUpdates).length > 0) {
        await supabase
          .from('passages')
          .update(passageUpdates)
          .eq('id', activePassageId)
      }

      await Promise.all([
        supabase.from('questions').delete().eq('passage_id', activePassageId),
        supabase.from('question_groups').delete().eq('passage_id', activePassageId),
      ])

      const groupPayloads = groups.map((group, gi) => ({
        passage_id: activePassageId,
        group_order: gi + 1,
        instruction: sanitizeHtml(group.instruction ?? ''),
        question_category: group.question_category,
        input_type: group.input_type,
        shared_content: group.shared_content ? sanitizeHtml(group.shared_content) : null,
        shared_options: group.shared_options ?? null,
      }))

      const { data: insertedGroups, error: groupError } = await supabase
        .from('question_groups')
        .insert(groupPayloads)
        .select('id, group_order')

      if (groupError || !insertedGroups || insertedGroups.length !== groups.length) {
        setError('Lỗi khi lưu các nhóm câu hỏi vào Supabase.')
        return
      }

      const groupIdByOrder = new Map<number, string>()
      for (const row of insertedGroups) {
        groupIdByOrder.set(row.group_order, row.id)
      }

      const allQuestionRows: Array<Record<string, unknown>> = []
      let totalInserted = 0

      groups.forEach((group, gi) => {
        const groupId = groupIdByOrder.get(gi + 1)
        if (!groupId) return
        for (const q of group.questions ?? []) {
          allQuestionRows.push({
            passage_id: activePassageId,
            group_id: groupId,
            question_number: q.question_number,
            question_text: q.question_text ? sanitizeHtml(q.question_text) : null,
            options: q.options ?? null,
            accepted_answers: Array.isArray(q.accepted_answers) ? q.accepted_answers : [],
            explanation: q.explanation ? sanitizeHtml(q.explanation) : null,
          })
          totalInserted += getQuestionSpan(group, q)
        }
      })

      if (allQuestionRows.length > 0) {
        const { error: qError } = await supabase.from('questions').insert(allQuestionRows)
        if (qError) {
          setError('Lỗi khi lưu danh sách câu hỏi vào Supabase.')
          return
        }
      }

      await supabase
        .from('passages')
        .update({ question_count: totalInserted })
        .eq('id', activePassageId)

      setParsedGroups(groups)
      setQuestionsDone(true)
      setAnswersDone(false)
      setNotice(
        appliedTopics.length > 0
          ? `Đã trích xuất và lưu ${totalInserted} câu hỏi (Chủ đề: ${appliedTopics.join(', ')}). Tiếp tục nhập Phần 3 (Đáp án & Giải thích).`
          : `Đã trích xuất và lưu ${totalInserted} câu hỏi cho Phần 2. Tiếp tục nhập Phần 3 (Đáp án & Giải thích).`,
      )
    } catch {
      setError('Lỗi kết nối tới server khi phân tích câu hỏi.')
    } finally {
      setParsingQuestions(false)
    }
  }

  const handleExtractAnswers = async () => {
    setError(null)
    setNotice(null)

    if (!savedPassageId || !parsedGroups.length) {
      setError('Vui lòng hoàn thành Phần 2 (Trích xuất & Lưu câu hỏi) trước khi khớp đáp án.')
      return
    }

    const aHtml = answersEditorRef.current?.innerHTML ?? ''
    const aText = answersEditorRef.current?.innerText?.trim() ?? ''
    const hasImage = Boolean(answersEditorRef.current?.querySelector('img'))

    if (aText.length < 5 && !hasImage) {
      setError('Phần 3 (Đáp án & Giải thích): Vui lòng dán nội dung đáp án vào ô số 3.')
      return
    }

    const existingQuestions = parsedGroups.flatMap((g, groupIndex) => {
      const chooseMatch = (g.instruction ?? '').match(/choose\s+(two|three|four|five|2|3|4|5)\b/i)
      const wordToNum: Record<string, number> = {
        two: 2,
        three: 3,
        four: 4,
        five: 5,
        '2': 2,
        '3': 3,
        '4': 4,
        '5': 5,
      }
      const fallbackCount = chooseMatch ? (wordToNum[chooseMatch[1].toLowerCase()] ?? 2) : 1

      return g.questions.map((q) => ({
        question_number: q.question_number,
        group_index: groupIndex,
        question_category: g.question_category,
        input_type: g.input_type,
        expected_count: g.input_type === 'check_box' ? (q.expected_count ?? fallbackCount) : 1,
        question_text: q.question_text,
        options: q.options ?? g.shared_options,
      }))
    })

    setParsingAnswers(true)
    try {
      const { res, data } = await postParseWithRetry({
        mode: 'answers',
        answerContent: sanitizeHtml(aHtml),
        existingQuestions,
      })
      if (!res.ok) {
        setError(data.error || 'Không thể phân tích đáp án & giải thích.')
        return
      }

      const result = data.result as ParsedAnswersResponse
      const answerItems = Array.isArray(result.answers) ? result.answers : []
      if (!answerItems.length) {
        setError('AI không trích xuất được đáp án nào từ nội dung ô số 3.')
        return
      }

      const answerMap = new Map<number, { accepted_answers: string[]; explanation: string | null }>()

      const updateResults = await Promise.all(
        answerItems.map(async (item) => {
          const cleanAnswers = Array.isArray(item.accepted_answers)
            ? item.accepted_answers.map((a) => String(a).trim()).filter(Boolean)
            : []
          const cleanExplanation = item.explanation ? sanitizeHtml(item.explanation) : null

          const { error: updateErr } = await supabase
            .from('questions')
            .update({
              accepted_answers: cleanAnswers,
              explanation: cleanExplanation,
            })
            .eq('passage_id', savedPassageId)
            .eq('question_number', item.question_number)

          if (!updateErr) {
            answerMap.set(item.question_number, {
              accepted_answers: cleanAnswers,
              explanation: cleanExplanation,
            })
            return true
          }
          return false
        }),
      )

      const updatedCount = updateResults.filter(Boolean).length

      setParsedGroups((prev) =>
        prev.map((group) => ({
          ...group,
          questions: group.questions.map((q) => {
            const matched = answerMap.get(q.question_number)
            return matched
              ? {
                  ...q,
                  accepted_answers: matched.accepted_answers,
                  explanation: matched.explanation,
                }
              : q
          }),
        })),
      )

      setMatchedAnswersCount(updatedCount)
      setAnswersDone(true)
      const nextGroups = parsedGroups.map((group) => ({
        ...group,
        questions: group.questions.map((q) => {
          const matched = answerMap.get(q.question_number)
          return matched
            ? {
                ...q,
                accepted_answers: matched.accepted_answers,
                explanation: matched.explanation,
              }
            : q
        }),
      }))
      const finalEffectiveTotal = nextGroups.reduce(
        (sum, g) => sum + g.questions.reduce((s, q) => s + getQuestionSpan(g, q), 0),
        0,
      )
      await supabase
        .from('passages')
        .update({ question_count: finalEffectiveTotal })
        .eq('id', savedPassageId)

      setNotice(`Hoàn tất! Đã cập nhật đáp án & giải thích cho ${updatedCount}/${existingQuestions.length} mục (${finalEffectiveTotal} câu hỏi).`)
    } catch {
      setError('Lỗi kết nối tới server khi phân tích đáp án (có thể do mạng chậm hoặc server timeout). Vui lòng thử lại.')
    } finally {
      setParsingAnswers(false)
    }
  }

  const handleFinish = () => {
    const createdId = savedPassageId
    resetModalState()
    if (createdId) {
      onSaved(createdId)
    }
    onClose()
  }

  if (!open) return null

  const totalExtractedQuestions = parsedGroups.reduce((sum, g) => sum + g.questions.reduce((s, q) => s + getQuestionSpan(g, q), 0), 0)
  const reachedMaxTopics = selectedTopics.length >= MAX_PASSAGE_TOPICS

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleCloseModal()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="ai-parse-title"
        className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
          <div className="flex items-center gap-3">
            <span className="flex size-9 items-center justify-center rounded-lg bg-gradient-to-br from-sky-500 to-blue-600 text-white shadow-xs">
              <Sparkles className="size-5" />
            </span>
            <div>
              <h2 id="ai-parse-title" className="text-lg font-bold text-slate-900">
                AI Tự Động Tạo Đề (3 Phần Độc Lập)
              </h2>
              <p className="text-xs text-slate-500">
                Nhập từng phần Bài đọc · Câu hỏi · Đáp án &amp; Giải thích — hỗ trợ gán tối đa 2 Topic và chèn hình ảnh
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleCloseModal}
            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            aria-label="Đóng"
          >
            <X className="size-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-6 overflow-y-auto bg-slate-50/60 p-5">
          {/* Thanh cấu hình chung + Chọn tối đa 2 Topic */}
          <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="grid gap-4 sm:grid-cols-4">
              <label className="text-xs font-semibold text-slate-600">
                Gán Passage
                <select
                  value={targetPart}
                  onChange={(e) => {
                    setTargetPart(Number(e.target.value) as 1 | 2 | 3)
                    setPassageDone(false)
                  }}
                  className="mt-1.5 h-10 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm outline-none focus:border-sky-400"
                >
                  <option value={1}>Passage 1</option>
                  <option value={2}>Passage 2</option>
                  <option value={3}>Passage 3</option>
                </select>
              </label>

              <label className="text-xs font-semibold text-slate-600 sm:col-span-2">
                Tiêu đề bài đọc
                <input
                  type="text"
                  value={passageTitle}
                  onChange={(e) => {
                    setPassageTitle(e.target.value)
                    setPassageDone(false)
                  }}
                  placeholder="Ví dụ: The History of Glass (để trống sẽ tự lấy dòng đầu)"
                  className="mt-1.5 h-10 w-full rounded-lg border border-slate-200 px-3 text-sm outline-none focus:border-sky-400"
                />
              </label>

              <div className="grid grid-cols-2 gap-2">
                <label className="text-xs font-semibold text-slate-600">
                  Số câu hỏi
                  <input
                    type="number"
                    min={1}
                    max={40}
                    value={questionCount}
                    onChange={(e) =>
                      setQuestionCount(Math.max(1, Math.min(40, Number(e.target.value) || 13)))
                    }
                    className="mt-1.5 h-10 w-full rounded-lg border border-slate-200 px-3 text-sm outline-none focus:border-sky-400"
                  />
                </label>
                <label className="text-xs font-semibold text-slate-600">
                  Phút
                  <input
                    type="number"
                    min={1}
                    max={90}
                    value={durationMinutes}
                    onChange={(e) => {
                      setDurationMinutes(Math.max(1, Math.min(90, Number(e.target.value) || 20)))
                      setPassageDone(false)
                    }}
                    className="mt-1.5 h-10 w-full rounded-lg border border-slate-200 px-3 text-sm outline-none focus:border-sky-400"
                  />
                </label>
              </div>
            </div>

            {/* Bộ chọn Chủ đề (Tối đa 2 Topic) */}
            <div className="space-y-2 border-t border-slate-100 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                    <Tag className="size-3.5 text-sky-600" />
                    Chủ đề bài đọc (Topic)
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                      reachedMaxTopics
                        ? 'bg-sky-100 text-sky-800'
                        : 'bg-slate-100 text-slate-600'
                    }`}
                  >
                    Đã chọn {selectedTopics.length}/{MAX_PASSAGE_TOPICS}
                  </span>
                </div>

                <div className="flex items-center gap-3">
                  <span className="text-[11px] text-slate-400">
                    {selectedTopics.length === 0
                      ? 'Có thể chọn tối đa 2 chủ đề hoặc để AI tự gợi ý'
                      : reachedMaxTopics
                        ? 'Đã đạt tối đa 2 chủ đề (bấm vào thẻ đang chọn để bỏ)'
                        : 'Có thể chọn thêm 1 chủ đề nữa'}
                  </span>
                  {selectedTopics.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedTopics([])
                        setPassageDone(false)
                      }}
                      className="text-[11px] font-semibold text-rose-600 hover:text-rose-700"
                    >
                      Xóa chọn
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {PASSAGE_TOPICS.map((topicItem) => {
                  const isSelected = selectedTopics.includes(topicItem)
                  const isDisabled = !isSelected && reachedMaxTopics
                  return (
                    <button
                      key={topicItem}
                      type="button"
                      disabled={isDisabled}
                      aria-pressed={isSelected}
                      onClick={() => toggleTopic(topicItem)}
                      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                        isSelected
                          ? 'border-sky-600 bg-sky-600 text-white shadow-xs'
                          : isDisabled
                            ? 'cursor-not-allowed border-slate-200 bg-slate-50 text-slate-400 opacity-50'
                            : 'border-slate-200 bg-white text-slate-700 hover:border-sky-300 hover:bg-sky-50/70 hover:text-sky-700'
                      }`}
                    >
                      <Tag className="size-3" />
                      {topicItem}
                      {isSelected && <X className="ml-0.5 size-3" />}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>

          {/* PHẦN 1: BÀI ĐỌC */}
          <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <span className="flex size-7 items-center justify-center rounded-lg bg-sky-100 text-xs font-bold text-sky-700">
                  1
                </span>
                <div>
                  <h3 className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
                    <BookOpen className="size-4 text-sky-600" />
                    Phần 1: Nội dung Bài đọc (Passage)
                  </h3>
                  <p className="text-xs text-slate-500">
                    Dán văn bản bài đọc, định dạng B/I/U, chèn bảng hoặc hình minh họa vào bài đọc
                  </p>
                </div>
              </div>

              {passageDone && (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700">
                  <CheckCircle2 className="size-3.5" /> Đã lưu bài đọc
                </span>
              )}
            </div>

            <RichFormatTextBox
              label="Nội dung Bài đọc"
              placeholder="Dán nội dung bài đọc (Passage) vào đây hoặc dán/tải hình ảnh..."
              editorRef={passageEditorRef}
              minHeight={180}
              onContentChange={() => setPassageDone(false)}
            />

            <div className="flex items-center justify-between pt-1">
              <span className="text-xs text-slate-400">
                Mẹo: Có thể dán ảnh chụp màn hình trực tiếp bằng Ctrl+V.
              </span>
              <Button
                type="button"
                onClick={() => void handleSavePassage()}
                disabled={savingPassage}
                className="h-9 rounded-lg bg-sky-600 px-4 text-xs font-semibold text-white hover:bg-sky-700"
              >
                {savingPassage ? (
                  <LoaderCircle className="mr-1.5 size-3.5 animate-spin" />
                ) : (
                  <Save className="mr-1.5 size-3.5" />
                )}
                {savingPassage ? 'Đang lưu bài đọc...' : passageDone ? 'Cập nhật bài đọc' : 'Lưu bài đọc'}
              </Button>
            </div>
          </section>

          {/* PHẦN 2: CÂU HỎI */}
          <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <span className="flex size-7 items-center justify-center rounded-lg bg-blue-100 text-xs font-bold text-blue-700">
                  2
                </span>
                <div>
                  <h3 className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
                    <HelpCircle className="size-4 text-blue-600" />
                    Phần 2: Nội dung Câu hỏi (Questions)
                  </h3>
                  <p className="text-xs text-slate-500">
                    Dán toàn bộ câu hỏi (Questions 1–13...), có thể chèn thêm hình sơ đồ/bảng biểu
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-3">
                <label className="flex items-center gap-1.5 text-xs font-medium text-slate-600">
                  <input
                    type="checkbox"
                    checked={autoDetectTypes}
                    onChange={(e) => setAutoDetectTypes(e.target.checked)}
                    className="size-3.5 rounded border-slate-300 text-sky-600"
                  />
                  Tự nhận diện dạng câu hỏi
                </label>

                {questionsDone && (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700">
                    <CheckCircle2 className="size-3.5" /> Đã lưu {totalExtractedQuestions} câu hỏi
                  </span>
                )}
              </div>
            </div>

            {!autoDetectTypes && (
              <div className="flex flex-wrap gap-1.5 rounded-lg bg-slate-50 p-2.5">
                {QUESTION_TYPES.map((type) => {
                  const active = questionTypes.includes(type)
                  return (
                    <button
                      key={type}
                      type="button"
                      onClick={() => toggleType(type)}
                      className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                        active
                          ? 'border-sky-300 bg-sky-50 text-sky-700'
                          : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'
                      }`}
                    >
                      {type}
                    </button>
                  )
                })}
              </div>
            )}

            <RichFormatTextBox
              label="Nội dung Câu hỏi"
              placeholder="Dán danh sách câu hỏi (Questions 1–13...) vào đây..."
              editorRef={questionsEditorRef}
              minHeight={180}
            />

            <div className="flex items-center justify-between pt-1">
              <span className="text-xs text-slate-400">
                AI sẽ tự chia nhóm câu hỏi, bảng điền từ và giữ nguyên hình ảnh đính kèm.
              </span>
              <Button
                type="button"
                onClick={() => void handleExtractQuestions()}
                disabled={parsingQuestions || savingPassage}
                className="h-9 rounded-lg bg-blue-600 px-4 text-xs font-semibold text-white hover:bg-blue-700"
              >
                {parsingQuestions ? (
                  <LoaderCircle className="mr-1.5 size-3.5 animate-spin" />
                ) : (
                  <Sparkles className="mr-1.5 size-3.5" />
                )}
                {parsingQuestions ? 'AI đang trích xuất câu hỏi...' : 'AI trích xuất & Lưu câu hỏi'}
              </Button>
            </div>
          </section>

          {/* PHẦN 3: ĐÁP ÁN & GIẢI THÍCH */}
          <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <span className="flex size-7 items-center justify-center rounded-lg bg-emerald-100 text-xs font-bold text-emerald-700">
                  3
                </span>
                <div>
                  <h3 className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
                    <KeyRound className="size-4 text-emerald-600" />
                    Phần 3: Đáp án &amp; Giải thích (Answer Keys &amp; Explanations)
                  </h3>
                  <p className="text-xs text-slate-500">
                    Dán đáp án và lời giải chi tiết (có thể chèn hình ảnh dẫn chứng trong bài)
                  </p>
                </div>
              </div>

              {answersDone && (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700">
                  <CheckCircle2 className="size-3.5" /> Đã khớp {matchedAnswersCount} đáp án
                </span>
              )}
            </div>

            <RichFormatTextBox
              label="Nội dung Đáp án & Giải thích"
              placeholder="Dán Answer Key & Giải thích chi tiết cho các câu hỏi vào đây..."
              editorRef={answersEditorRef}
              minHeight={160}
              stripBullets
              compactSpacing
            />

            <div className="flex items-center justify-between pt-1">
              <span className="text-xs text-slate-400">
                AI tự đối chiếu số thứ tự câu hỏi từ Phần 2 để gán đáp án &amp; giải thích chính xác.
              </span>
              <Button
                type="button"
                onClick={() => void handleExtractAnswers()}
                disabled={parsingAnswers || parsingQuestions || !questionsDone}
                className="h-9 rounded-lg bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {parsingAnswers ? (
                  <LoaderCircle className="mr-1.5 size-3.5 animate-spin" />
                ) : (
                  <Sparkles className="mr-1.5 size-3.5" />
                )}
                {parsingAnswers ? 'AI đang khớp đáp án...' : 'AI khớp đáp án & Lưu giải thích'}
              </Button>
            </div>
          </section>

          {/* Xem trước nhanh kết quả đã trích xuất */}
          {parsedGroups.length > 0 && (
            <section className="space-y-3 rounded-xl border border-sky-100 bg-sky-50/40 p-4">
              <h4 className="text-xs font-bold uppercase tracking-wide text-sky-800">
                Xem trước câu hỏi &amp; đáp án đã lưu ({totalExtractedQuestions} câu)
              </h4>
              <div className="space-y-3">
                {parsedGroups.map((group, gi) => {
                  const firstQuestionNum = group.questions[0]?.question_number
                  const groupEffectiveCount = group.questions.reduce((s, q) => s + getQuestionSpan(group, q), 0)
                  return (
                    <div key={gi} className="rounded-lg border border-slate-200 bg-white p-3">
                      <div className="mb-1.5 flex items-center justify-between">
                        <span className="rounded bg-sky-50 px-2 py-0.5 text-[11px] font-bold text-sky-700">
                          {group.question_category}
                        </span>
                        <span className="text-xs text-slate-500">
                          {group.input_type} · {groupEffectiveCount} câu
                        </span>
                      </div>
                      <ul className="space-y-1.5">
                        {group.questions.map((q, qIdx) => {
                          const isSharedCheckBoxFollower =
                            group.input_type === 'check_box' && !q.question_text && qIdx > 0
                          const span = getQuestionSpan(group, q)
                          const badgeLabel =
                            span > 1 ? `${q.question_number}–${q.question_number + span - 1}` : String(q.question_number)
                          return (
                            <li key={q.question_number} className="flex items-start gap-2 text-xs">
                              <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-slate-100 px-1.5 font-bold text-slate-700">
                                {badgeLabel}
                              </span>
                              <div className="min-w-0 flex-1">
                                {q.question_text ? (
                                  <div
                                    className="question-rich-content text-slate-800"
                                    dangerouslySetInnerHTML={{ __html: sanitizeHtml(q.question_text) }}
                                  />
                                ) : isSharedCheckBoxFollower ? (
                                  <p className="italic text-slate-500">
                                    (Dùng chung đề bài &amp; danh sách lựa chọn với Câu {firstQuestionNum})
                                  </p>
                                ) : null}
                                <p className="font-semibold text-emerald-700">
                                  Đáp án:{' '}
                                  {q.accepted_answers.length
                                    ? q.accepted_answers.join(' / ')
                                    : '(Chưa có — nhập ở Phần 3)'}
                                </p>
                                {q.explanation && (
                                  <div
                                    className="rich-content mt-0.5 text-slate-600"
                                    dangerouslySetInnerHTML={{ __html: sanitizeHtml(q.explanation) }}
                                  />
                                )}
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          {error && (
            <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-800">
              {error}
            </p>
          )}

          {notice && (
            <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-800">
              {notice}
            </p>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 border-t border-slate-100 px-5 py-3">
          <span className="text-xs text-slate-500">
            {savedPassageId
              ? 'Dữ liệu đã được lưu tự động sau mỗi bước.'
              : 'Lưu Phần 1 trước hoặc bấm trực tiếp nút xử lý ở từng phần.'}
          </span>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" onClick={handleCloseModal} className="rounded-lg">
              Đóng
            </Button>
            {savedPassageId && (
              <Button
                type="button"
                onClick={handleFinish}
                className="rounded-lg bg-sky-600 text-white hover:bg-sky-700"
              >
                <CheckCircle2 className="mr-1.5 size-4" /> Hoàn tất &amp; Mở bài đọc
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
