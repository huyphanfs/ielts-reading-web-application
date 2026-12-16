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

  const allRelevantNums = new Set<number>(normalizedQuestions.map((q) => q.n))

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

  // Gom đáp án chung cho các câu thuộc cùng một nhóm check_box (VD: 25 và 26 đều nhận ["B", "E"])
  const checkBoxGroupAnswers = new Map<number, string[]>()
  for (const q of normalizedQuestions) {
    if (q.t === 'check_box' && q.groupId !== undefined) {
      const existing = checkBoxGroupAnswers.get(q.groupId) ?? []
      const ans = rawAnswerMap.get(q.n) ?? []
      for (const a of ans) {
        if (!existing.includes(a)) existing.push(a)
      }
      checkBoxGroupAnswers.set(q.groupId, existing)
    }
  }

  const results = normalizedQuestions.map((q) => {
    const finalAns =
      q.t === 'check_box' && q.groupId !== undefined
        ? (checkBoxGroupAnswers.get(q.groupId) ?? rawAnswerMap.get(q.n) ?? [])
        : (rawAnswerMap.get(q.n) ?? [])

    const lines = expBuckets.get(q.n) ?? []
    const html = lines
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
    return value.replace(/\[\[IMG_(\d+)\]\]/g, (_, idx) => images[Number(idx)] ?? '') as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => restoreImagesInObject(item, images)) as T
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = restoreImagesInObject(v, images)
    }
    return out as T
  }
  return value
}

const QUESTIONS_SYSTEM_PROMPT = `Extract IELTS Reading question groups into compact valid JSON.

Schema:
{
  "passageTitle": "string (empty if absent)",
  "suggested_topics": ["up to 2 from: ${PASSAGE_TOPICS.join(', ')}"],
  "duration_minutes": 20,
  "question_groups": [
    {
      "instruction": "string (preserve HTML / [[IMG_n]])",
      "question_category": "one of: 'Matching Information to a Paragraph', 'Matching Headings', 'Matching Features', 'True/False/Not Given', 'Yes/No/Not Given', 'Multiple Choice', 'Summary Completion', 'Note Completion', 'Table Completion', 'Short Answer'",
      "input_type": "'combo_box' | 'check_box' | 'text_box'",
      "shared_content": "string or null (HTML with <strong>[number]</strong> placeholders)",
      "shared_options": ["A. ...", "B. ..."] or null,
      "questions": [
        {
          "question_number": number,
          "question_text": "string or null",
          "options": ["A. ...", "B. ..."] or null
        }
      ]
    }
  ]
}

Rules:
- Extract EVERY question group and EVERY numbered question.
- Preserve all [[IMG_n]] tokens.
- MULTI-ANSWER MULTIPLE CHOICE ("Choose TWO", "Choose THREE", e.g., "Questions 25–26"):
  - Set question_category: "Multiple Choice", input_type: "check_box".
  - Put all options (A–E or A–G) in "shared_options".
  - Create SEPARATE question objects for EVERY number in the range (e.g., question_number: 25 AND question_number: 26), with the prompt text on question 25 and null (or same prompt) on 26.
- Completion (Summary/Note/Table/Diagram): shared_content with <strong>[number]</strong>, input_type "text_box" (word/option box -> shared_options).
- Matching Headings/Features: input_type "combo_box", options in shared_options ("i.", "ii." or "A.", "B.").
- Matching Information / T-F-NG / Y-N-NG: input_type "combo_box", shared_options null.
- Output ONLY valid JSON.`

const FAST_ANSWERS_SYSTEM_PROMPT = `Extract IELTS Reading answer keys as compact JSON.

Schema:
{
  "answers": [
    {
      "n": number,
      "a": ["TRUE"],
      "e": "optional short explanation ONLY if input has NO explanation at all, otherwise empty string"
    }
  ]
}

Rules:
- Match every question number in QUESTIONS.
- Split alternative answers separated by "/" or "OR" into "a" (e.g. ["colour", "color"]).
- If the input already contains explanations, set "e": "" (do NOT repeat explanations).
- Output ONLY compact valid JSON.`

export async function OPTIONS() {
  return new NextResponse(null, { status: 200, headers: corsHeaders })
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const apiKeys = getGeminiApiKeys()
    if (apiKeys.length === 0) {
      return NextResponse.json(
        { error: 'Chưa cấu hình GEMINI_API_KEY hoặc GEMINI_API_KEYS trong biến môi trường.' },
        { status: 500, headers: corsHeaders },
      )
    }

    const mode: 'questions' | 'answers' = body?.mode === 'answers' ? 'answers' : 'questions'

    if (mode === 'answers') {
      const rawAnswerContent = typeof body?.answerContent === 'string' ? body.answerContent.trim() : ''
      const existingQuestions = Array.isArray(body?.existingQuestions) ? body.existingQuestions : []

      if (rawAnswerContent.length < 2) {
        return NextResponse.json(
          { error: 'Vui lòng nhập nội dung đáp án & giải thích.' },
          { status: 400, headers: corsHeaders },
        )
      }

      const { compactText, richLines, images } = compactAnswerTextForAI(rawAnswerContent)

      const normalizedQuestions: NormalizedQuestionItem[] = existingQuestions.map(
        (q: Record<string, unknown>) => ({
          n: Number(q.question_number),
          t: String(q.input_type ?? q.type ?? 'combo_box'),
          ...(q.group_index !== undefined ? { groupId: Number(q.group_index) } : {}),
          ...(q.expected_count ? { count: Number(q.expected_count) } : {}),
        }),
      )

      // 1. Khớp cục bộ 0ms
      const instantMatched = tryFastLocalAnswerParse(richLines, normalizedQuestions)
      if (instantMatched) {
        const restored = restoreImagesInObject({ answers: instantMatched }, images)
        return NextResponse.json({ result: restored, fastPath: true }, { headers: corsHeaders })
      }

      // 2. Fallback gọi flash-lite siêu nhẹ
      const allRelevantNums = normalizedQuestions.map((q) => q.n)
      const localExplanations = extractLocalExplanationsByQuestion(richLines, allRelevantNums)

      const userPrompt = `QUESTIONS:${JSON.stringify(normalizedQuestions)}\n\nANSWER KEY INPUT:\n${compactText}`

      const aiRes = await callGeminiJson(apiKeys, userPrompt, {
        systemInstruction: FAST_ANSWERS_SYSTEM_PROMPT,
        temperature: 0,
        maxOutputTokens: 1536,
        timeoutMs: 12000,
        preferredModels: ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-3-flash-preview'],
      })

      if (!aiRes.ok) {
        return NextResponse.json(
          { error: `Lỗi Gemini API (${aiRes.status}): ${aiRes.errorText.slice(0, 240)}` },
          { status: aiRes.status === 429 || aiRes.status === 503 ? aiRes.status : 502, headers: corsHeaders },
        )
      }

      try {
        const rawParsed = JSON.parse(extractJsonObject(aiRes.text)) as {
          answers?: Array<{
            n?: number
            question_number?: number
            a?: string[]
            accepted_answers?: string[]
            e?: string | null
            explanation?: string | null
          }>
        }

        const aiItems = Array.isArray(rawParsed.answers) ? rawParsed.answers : []
        const aiMap = new Map<number, { answers: string[]; shortExp: string }>()
        for (const item of aiItems) {
          const qNum = Number(item.n ?? item.question_number)
          if (!Number.isFinite(qNum)) continue
          const ansList = Array.isArray(item.a ?? item.accepted_answers)
            ? (item.a ?? item.accepted_answers)!.map((x) => String(x).trim()).filter(Boolean)
            : []
          const shortExp =
            typeof (item.e ?? item.explanation) === 'string' ? (item.e ?? item.explanation)!.trim() : ''
          aiMap.set(qNum, { answers: ansList, shortExp })
        }

        // Gom đáp án chung cho nhóm check_box (VD: 25 & 26 đều nhận đủ ["B", "E"])
        const checkBoxGroupAnswers = new Map<number, string[]>()
        for (const q of normalizedQuestions) {
          if (q.t === 'check_box' && q.groupId !== undefined) {
            const list = checkBoxGroupAnswers.get(q.groupId) ?? []
            const entry = aiMap.get(q.n)
            if (entry?.answers.length) {
              for (const a of entry.answers) {
                if (!list.includes(a)) list.push(a)
              }
            }
            checkBoxGroupAnswers.set(q.groupId, list)
          }
        }

        const finalAnswers = normalizedQuestions.map((q) => {
          const aiEntry = aiMap.get(q.n)
          const mergedAnswers =
            q.t === 'check_box' && q.groupId !== undefined
              ? (checkBoxGroupAnswers.get(q.groupId) ?? aiEntry?.answers ?? [])
              : (aiEntry?.answers ?? [])

          const localExp = localExplanations.get(q.n)
          const combinedHtml = localExp
            ? localExp
            : aiEntry?.shortExp
              ? `<p>${aiEntry.shortExp}</p>`
              : null

          return {
            question_number: q.n,
            accepted_answers: mergedAnswers,
            explanation: cleanExplanationHtml(combinedHtml),
          }
        })

        const restored = restoreImagesInObject({ answers: finalAnswers }, images)
        return NextResponse.json({ result: restored }, { headers: corsHeaders })
      } catch {
        return NextResponse.json(
          { error: 'AI trả về JSON không hợp lệ cho phần đáp án. Vui lòng thử lại.' },
          { status: 502, headers: corsHeaders },
        )
      }
    }

    // Mode: 'questions'
    const rawQuestionContent =
      typeof body?.questionContent === 'string'
        ? body.questionContent.trim()
        : typeof body?.questionText === 'string'
          ? body.questionText.trim()
          : ''

    if (rawQuestionContent.length < 15) {
      return NextResponse.json(
        { error: 'Vui lòng dán nội dung câu hỏi (ít nhất 15 ký tự).' },
        { status: 400, headers: corsHeaders },
      )
    }

    const { cleaned: cleanedContent, images } = compactHtmlForAI(rawQuestionContent)

    const questionTypes: string[] = Array.isArray(body?.questionTypes) ? body.questionTypes : []
    const questionCount: number = typeof body?.questionCount === 'number' ? body.questionCount : 13
    const passageTitle = typeof body?.passageTitle === 'string' ? body.passageTitle.trim() : ''

    const metaParts: string[] = []
    if (passageTitle) metaParts.push(`Title: "${passageTitle}"`)
    if (questionTypes.length) metaParts.push(`Types: ${questionTypes.join(', ')}`)
    if (questionCount) metaParts.push(`Count: ~${questionCount}`)

    const userPrompt = metaParts.length
      ? `${metaParts.join(' | ')}\n\n${cleanedContent}`
      : cleanedContent

    const aiRes = await callGeminiJson(apiKeys, userPrompt, {
      systemInstruction: QUESTIONS_SYSTEM_PROMPT,
      temperature: 0,
      maxOutputTokens: 3072,
      timeoutMs: 15000,
      preferredModels: ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-3-flash-preview'],
    })

    if (!aiRes.ok) {
      if (aiRes.status === 503) {
        return NextResponse.json(
          { error: 'Máy chủ Gemini API đang quá tải tạm thời (503). Vui lòng đợi vài giây rồi thử lại.' },
          { status: 503, headers: corsHeaders },
        )
      }
      if (aiRes.status === 429) {
        return NextResponse.json(
          { error: 'API Key chạm giới hạn lượt gọi (429). Vui lòng đợi ít giây hoặc thêm key vào GEMINI_API_KEYS.' },
          { status: 429, headers: corsHeaders },
        )
      }
      return NextResponse.json(
        { error: `Gemini API trả về lỗi ${aiRes.status}: ${aiRes.errorText.slice(0, 240)}` },
        { status: 502, headers: corsHeaders },
      )
    }

    try {
      const parsed = restoreImagesInObject(
        JSON.parse(extractJsonObject(aiRes.text)) as {
          passageTitle?: string
          suggested_topics?: string[]
          duration_minutes?: number
          question_groups?: Array<{
            instruction?: string
            question_category?: string
            input_type?: string
            shared_content?: string | null
            shared_options?: string[] | null
            questions?: Array<{
              question_number: number
              question_text?: string | null
              options?: string[] | null
              accepted_answers?: string[]
              explanation?: string | null
            }>
          }>
        },
        images,
      )

      if (Array.isArray(parsed.question_groups)) {
        for (const group of parsed.question_groups) {
          const instr = group.instruction ?? ''
          const chooseMatch = instr.match(/choose\s+(two|three|four|five|2|3|4|5)\b/i)
          const rangeNums = parseQuestionRangeFromInstruction(instr)

          if ((chooseMatch || group.input_type === 'check_box') && Array.isArray(group.questions) && group.questions.length > 0) {
            group.input_type = 'check_box'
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
            const expectedSpan = chooseMatch
              ? (wordToNum[chooseMatch[1].toLowerCase()] ?? 2)
              : (rangeNums?.length ?? 2)

            const first = group.questions[0]
            const unifiedOptions =
              group.shared_options && group.shared_options.length > 0
                ? group.shared_options
                : first.options ?? null

            // Nếu AI lỡ gộp thành 1 câu (VD chỉ có 25 thay vì 25 và 26), tự động bung đủ các câu theo dải số
            if (group.questions.length === 1 && expectedSpan > 1) {
              const targetNums =
                rangeNums && rangeNums.length === expectedSpan
                  ? rangeNums
                  : Array.from({ length: expectedSpan }, (_, idx) => first.question_number + idx)

              group.shared_options = unifiedOptions
              group.questions = targetNums.map((num, idx) => ({
                question_number: num,
                question_text: idx === 0 ? (first.question_text ?? null) : null,
                options: idx === 0 ? unifiedOptions : null,
                accepted_answers: Array.isArray(first.accepted_answers) ? first.accepted_answers : [],
                explanation: null,
              }))
            } else {
              if (unifiedOptions && !group.shared_options) {
                group.shared_options = unifiedOptions
              }
              group.questions = group.questions.map((q) => ({
                ...q,
                accepted_answers: Array.isArray(q.accepted_answers) ? q.accepted_answers : [],
                explanation: q.explanation ?? null,
              }))
            }
          } else if (Array.isArray(group.questions)) {
            group.questions = group.questions.map((q) => ({
              ...q,
              accepted_answers: Array.isArray(q.accepted_answers) ? q.accepted_answers : [],
              explanation: q.explanation ?? null,
            }))
          }
        }
      }

      if (Array.isArray(parsed.suggested_topics)) {
        parsed.suggested_topics = parsePassageTopics(parsed.suggested_topics.map(String).join(', '))
      }
      return NextResponse.json({ result: parsed }, { headers: corsHeaders })
    } catch {
      return NextResponse.json(
        { error: 'AI trả về JSON không hợp lệ. Vui lòng kiểm tra định dạng câu hỏi và thử lại.' },
        { status: 502, headers: corsHeaders },
      )
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Lỗi không xác định'
    return NextResponse.json(
      { error: `Không thể xử lý yêu cầu: ${message}` },
      { status: 500, headers: corsHeaders },
    )
  }
}
