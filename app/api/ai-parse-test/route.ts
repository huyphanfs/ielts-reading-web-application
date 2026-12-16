import { NextRequest, NextResponse } from 'next/server'
import { PASSAGE_TOPICS, parsePassageTopics } from '@/lib/types'
import { callGeminiJson, extractJsonObject, getGeminiApiKeys } from '@/lib/gemini'

export const maxDuration = 60

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
}

type NormalizedQuestionItem = {
  n: number
  t: string
  groupId?: number
  range?: string
  count?: number
}

function compactHtmlForAI(html: string): { cleaned: string; images: string[] } {
  const images: string[] = []
  let cleaned = html.replace(/<img\b[^>]*>/gi, (match) => {
    const idx = images.length
    images.push(match)
    return `[[IMG_${idx}]]`
  })

  cleaned = cleaned
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<(?:p|div)\b[^>]*>/gi, '')
    .replace(/\s+(?:style|class|id|dir|lang|data-[\w-]+)=("[^"]*"|'[^']*')/gi, '')
    .replace(/<\/?(?:span|font)\b[^>]*>/gi, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return { cleaned, images }
}

function compactAnswerTextForAI(html: string): {
  compactText: string
  richLines: string[]
  images: string[]
} {
  const images: string[] = []
  const withImgTokens = html.replace(/<img\b[^>]*>/gi, (match) => {
    const idx = images.length
    images.push(match)
    return `[[IMG_${idx}]]`
  })

  const normalizedBlocks = withImgTokens
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s+(?:style|class|id|dir|lang|data-[\w-]+)=("[^"]*"|'[^']*')/gi, '')
    .replace(/<\/?(?:span|font)\b[^>]*>/gi, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<(?:p|div|li|ul|ol|h[1-6]|blockquote)\b[^>]*>/gi, '')
    .replace(/[ \t]{2,}/g, ' ')

  const richLines = normalizedBlocks
    .split('\n')
    .map((line) => line.replace(/^[•·▪●]\s*/, '').trim())
    .filter(Boolean)

  const compactText = richLines
    .map((line) =>
      line
        .replace(/<\/?(?:strong|b|em|i|u|s|sub|sup)\b[^>]*>/gi, '')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .trim(),
    )
    .filter(Boolean)
    .join('\n')

  return { compactText, richLines, images }
}

/**
 * Trích xuất dải số câu hỏi từ tiêu đề nhóm (VD: "Questions 25–26" -> [25, 26])
 */
function parseQuestionRangeFromInstruction(instruction: string): number[] | null {
  const match = instruction.match(/questions?\s+(\d{1,2})\s*(?:[–\-&,]|\band\b)\s*(\d{1,2})/i)
  if (!match) return null
  const start = Number(match[1])
  const end = Number(match[2])
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > 15) {
    return null
  }
  const nums: number[] = []
  for (let n = start; n <= end; n++) nums.push(n)
  return nums
}

function tryFastLocalAnswerParse(
  richLines: string[],
  normalizedQuestions: NormalizedQuestionItem[],
): Array<{ question_number: number; accepted_answers: string[]; explanation: string | null }> | null {
  if (!richLines.length || !normalizedQuestions.length) return null

  const allRelevantNums = new Set<number>()
  for (const q of normalizedQuestions) {
    allRelevantNums.add(q.n)
    if (q.t === 'check_box' && (q.count ?? 1) > 1) {
      for (let k = 1; k < (q.count ?? 1); k++) {
        allRelevantNums.add(q.n + k)
      }
    }
  }

  const headerRegex =
    /^(?:Questions?\s+|Câu\s+)?(\d{1,2})(?:\s*(?:[–\-&,]|\band\b)\s*(\d{1,2}))?(?:\s*[.):\-–]\s*|\s+)(.+)$/i
  const groupBannerRegex = /^(?:Part\s*\d+|Questions?\s+\d+\s*[–\-]\s*\d+\s*:|Section\s*\d+|Passage\s*\d+)/i

  const rawAnswerMap = new Map<number, string[]>()
  const expBuckets = new Map<number, string[]>()
  let activeQ: number | null = null

  for (const rawLine of richLines) {
    const plainLine = rawLine.replace(/<[^>]+>/g, '').trim()
    if (!plainLine) continue

    if (
      groupBannerRegex.test(plainLine) &&
      !/^(?:Câu\s+)?\d{1,2}(?:\s*[–\-&,]\s*\d{1,2})?(?:\s*[.):\-–]|\s+)/i.test(plainLine)
    ) {
      activeQ = null
      continue
    }

    const match = plainLine.match(headerRegex)
    if (match) {
      const startNum = Number(match[1])
      const endNum = match[2] ? Number(match[2]) : null
      if (allRelevantNums.has(startNum)) {
        activeQ = startNum
        if (!expBuckets.has(activeQ)) expBuckets.set(activeQ, [])

        const tail = match[3].trim()
        const splitExp = tail.match(
          /^(.+?)(?:\s*(?:[–—]|\s\-\s|\(|Giải thích|Vị trí|Phân tích|Dẫn chứng)\s*(.*))$/i,
        )
        const answerPart = (splitExp ? splitExp[1] : tail).trim()
        const inlineExp = splitExp && splitExp[2] ? splitExp[2].replace(/\)$/, '').trim() : ''

        const tokens = answerPart
          .split(/\s*(?:\/|\bOR\b|,|&|\band\b)\s*/i)
          .map((t) => t.replace(/^[.(]+|[.)]+$/g, '').trim())
          .filter(Boolean)

        if (tokens.length > 0 && tokens.every((t) => t.length <= 50)) {
          if (endNum && endNum > startNum) {
            for (let n = startNum; n <= endNum; n++) {
              rawAnswerMap.set(n, tokens)
            }
          } else {
            rawAnswerMap.set(startNum, tokens)
          }
        }

        if (inlineExp.length > 0) {
          expBuckets.get(activeQ)!.push(inlineExp)
        }
        continue
      }
    }

    if (activeQ !== null) {
      expBuckets.get(activeQ)!.push(rawLine)
    }
  }

  const results = normalizedQuestions.map((q) => {
    let finalAns: string[] = []
    const combinedLines: string[] = []

    if (q.t === 'check_box' && (q.count ?? 1) > 1) {
      const span = q.count ?? 2
      for (let offset = 0; offset < span; offset++) {
        const subNum = q.n + offset
        const subAns = rawAnswerMap.get(subNum) ?? []
        for (const a of subAns) {
          if (!finalAns.includes(a)) finalAns.push(a)
        }
        const subLines = expBuckets.get(subNum) ?? []
        if (subLines.length) {
          if (offset > 0 && expBuckets.has(q.n)) {
            combinedLines.push(`<strong>Câu ${subNum}:</strong>`)
          }
          combinedLines.push(...subLines)
        }
      }
    } else {
      finalAns = rawAnswerMap.get(q.n) ?? []
      combinedLines.push(...(expBuckets.get(q.n) ?? []))
    }

    const html = combinedLines
      .map((line) => {
        let formattedLine = line
        if (!/<strong>/i.test(formattedLine)) {
          formattedLine = formattedLine.replace(
            /^((?:Vị trí thông tin|Vị trí dẫn chứng|Giải thích|Phân tích đối chiếu|Phân tích|Paraphrase|Từ khóa|Dẫn chứng)\s*:)/i,
            '<strong>$1</strong>',
          )
        }
        return `<p>${formattedLine}</p>`
      })
      .join('')

    return {
      question_number: q.n,
      accepted_answers: finalAns,
      explanation: cleanExplanationHtml(html || null),
    }
  })

  const allMatched = results.every((r, idx) => {
    if (normalizedQuestions[idx].t === 'check_box') {
      return r.accepted_answers.length >= (normalizedQuestions[idx].count ?? 2)
    }
    return r.accepted_answers.length >= 1
  })

  return allMatched ? results : null
}

function extractLocalExplanationsByQuestion(
  richLines: string[],
  questionNumbers: number[],
): Map<number, string> {
  const result = new Map<number, string>()
  if (!richLines.length || !questionNumbers.length) return result

  const sortedNums = [...new Set(questionNumbers)].sort((a, b) => a - b)
  const qSet = new Set(sortedNums)

  const headerRegex =
    /^(?:<strong>)?(?:Questions?\s+)?(\d{1,2})(?:\s*[–\-&,]\s*(\d{1,2}))?\s*[.):\-–]\s*(.*)$/i
  const groupBannerRegex = /^(?:<strong>)?(?:Part\s*\d+|Questions?\s+\d+\s*[–\-]\s*\d+\s*:)/i

  const buckets = new Map<number, string[]>()
  let activeQ: number | null = null

  for (const rawLine of richLines) {
    const plainLine = rawLine.replace(/<[^>]+>/g, '').trim()
    if (!plainLine) continue

    if (groupBannerRegex.test(plainLine) && !/^\d{1,2}\s*[.):\-]/.test(plainLine)) {
      activeQ = null
      continue
    }

    const match = plainLine.match(headerRegex)
    if (match) {
      const startNum = Number(match[1])
      if (qSet.has(startNum)) {
        activeQ = startNum
        if (!buckets.has(activeQ)) buckets.set(activeQ, [])

        const restAfterDash = match[3]?.match(
          /^(?:TRUE|FALSE|NOT GIVEN|YES|NO|[A-Z](?:\s*,\s*[A-Z])*|[ivxlcdm]+)\s*[–\-:]\s*(.+)$/i,
        )
        if (restAfterDash && restAfterDash[1].trim().length > 8) {
          buckets.get(activeQ)!.push(restAfterDash[1].trim())
        }
        continue
      }
    }

    if (activeQ !== null) {
      buckets.get(activeQ)!.push(rawLine)
    }
  }

  for (const [qNum, lines] of buckets.entries()) {
    if (!lines.length) continue
    const formatted = lines
      .map((line) => {
        let formattedLine = line
        if (!/<strong>/i.test(formattedLine)) {
          formattedLine = formattedLine.replace(
            /^((?:Vị trí thông tin|Vị trí dẫn chứng|Giải thích|Phân tích đối chiếu|Phân tích|Paraphrase|Từ khóa|Dẫn chứng)\s*:)/i,
            '<strong>$1</strong>',
          )
        }
        return `<p>${formattedLine}</p>`
      })
      .join('')
    result.set(qNum, formatted)
  }

  return result
}

function cleanExplanationHtml(html: string | null): string | null {
  if (!html || typeof html !== 'string') return null
  const cleaned = html
    .replace(/<(?:li|p|div)\b[^>]*>(?:\s|<br\s*\/?>|[•·▪●])+<\/(?:li|p|div)>/gi, '')
    .replace(/<li\b[^>]*>\s*<\/li>/gi, '')
    .replace(/<(?:ul|ol)\b[^>]*>\s*<\/(?:ul|ol)>/gi, '')
    .replace(/<(?:p|div)\b[^>]*>\s*<\/(?:p|div)>/gi, '')
    .replace(/(?:<br\s*\/?>\s*){2,}/gi, '<br>')
    .replace(
      /^(?:<p[^>]*>\s*)?(?:<strong>)?Questions?\s+\d+\s*[–-]\s*\d+[^<\n]*(?:<\/strong>)?\s*(?:<\/p>|<br\s*\/?>|\n)/i,
      '',
    )
    .replace(
      /^(?:<p[^>]*>\s*)?(?:<strong>)?\d+\.\s*(?:TRUE|FALSE|NOT GIVEN|YES|NO|[A-Z]{1,3}|[ivxlcdmIVXLCDM]+|[A-Z0-9\s/-]{1,30})(?:<\/strong>)?\s*(?:<\/p>|<br\s*\/?>|\n)/,
      '',
    )
    .trim()

  return cleaned || null
}

function restoreImagesInObject<T>(value: T, images: string[]): T {
  if (images.length === 0) return value
  if (typeof value === 'string') {
    return value.replace(/
