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
  range?: string
  count?: number
}

/**
 * Dọn HTML cho phần Câu hỏi: tách <img> thành [[IMG_n]] và giữ dấu xuống dòng
 */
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

/**
 * Rút gọn tối đa HTML phần Đáp án & Giải thích thành văn bản thuần gọn nhẹ
 */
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
 * Tách nhanh đáp án & lời giải cục bộ (0ms) và giữ nguyên văn toàn bộ nội dung giải thích
 */
function tryFastLocalAnswerParse(
  richLines: string[],
  normalizedQuestions: NormalizedQuestionItem[],
): Array<{ question_number: number; accepted_answers: string[]; explanation: string | null }> | null {
  if (!richLines.length || !normalizedQuestions.length) return null

  const allRelevantNums = new Set<number>()
  for (const q of normalizedQuestions) {
    allRelevantNums.add(q.n)
    const span = q.count && q.count > 1 ? q.count : 1
    for (let offset = 1; offset < span; offset++) {
      allRelevantNums.add(q.n + offset)
    }
  }

  // Hỗ trợ: "1. TRUE", "1) FALSE", "1: NOT GIVEN", "1 - A", "1	TRUE", "1 TRUE", "Question 1: ...", "25-26. B, D", "25 & 26: B, D"
  const headerRegex =
    /^(?:Questions?\s+|Câu\s+)?(\d{1,2})(?:\s*(?:[–\-&,]|\band\b)\s*(\d{1,2}))?(?:\s*[.):\-–]\s*|\s+)(.+)$/i
  const groupBannerRegex = /^(?:Part\s*\d+|Questions?\s+\d+\s*[–\-]\s*\d+\s*:|Section\s*\d+|Passage\s*\d+)/i

  const rawAnswerMap = new Map<number, string[]>()
  const expBuckets = new Map<number, string[]>()
  let activeQ: number | null = null

  for (const rawLine of richLines) {
    const plainLine = rawLine.replace(/<[^>]+>/g, '').trim()
    if (!plainLine) continue

    if (groupBannerRegex.test(plainLine) && !/^(?:Câu\s+)?\d{1,2}(?:\s*[–\-&,]\s*\d{1,2})?(?:\s*[.):\-–]|\s+)/i.test(plainLine)) {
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

        // Tách phần đáp án trước dấu giải thích (–, —, -, :, (, Giải thích, Vị trí...)
        const tail = match[3].trim()
        const splitExp = tail.match(/^(.+?)(?:\s*(?:[–—]|\s\-\s|\(|Giải thích|Vị trí|Phân tích|Dẫn chứng)\s*(.*))$/i)
        const answerPart = (splitExp ? splitExp[1] : tail).trim()
        const inlineExp = splitExp && splitExp[2] ? splitExp[2].replace(/\)$/, '').trim() : ''

        // Tách các đáp án thay thế (A / B, colour OR color) hoặc nhiều đáp án (B, D)
        const tokens = answerPart
          .split(/\s*(?:\/|\bOR\b|,|&|\band\b)\s*/i)
          .map((t) => t.replace(/^[.(]+|[.)]+$/g, '').trim())
          .filter(Boolean)

        if (tokens.length > 0 && tokens.every((t) => t.length <= 50)) {
          if (endNum && endNum > startNum && tokens.length === endNum - startNum + 1) {
            tokens.forEach((tok, idx) => {
              rawAnswerMap.set(startNum + idx, [tok])
            })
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

  // Chỉ dùng fast-path nếu khớp đủ 100% số câu hỏi để đảm bảo không bỏ sót
  const results = normalizedQuestions.map((q) => {
    const span = q.count && q.count > 1 ? q.count : 1
    const mergedAnswers: string[] = []
    const mergedExplanations: string[] = []

    for (let offset = 0; offset < span; offset++) {
      const subNum = q.n + offset
      const ans = rawAnswerMap.get(subNum) ?? []
      for (const a of ans) {
        if (!mergedAnswers.includes(a)) mergedAnswers.push(a)
      }

      const lines = expBuckets.get(subNum) ?? []
      if (lines.length) {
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
        mergedExplanations.push(span > 1 ? `<p><strong>Câu ${subNum}:</strong></p>${html}` : html)
      }
    }

    return {
      question_number: q.n,
      accepted_answers: mergedAnswers,
      explanation: cleanExplanationHtml(mergedExplanations.join('') || null),
    }
  })

  const allMatched = results.every((r, idx) => {
    const expectedCount = normalizedQuestions[idx].count ?? 1
    if (normalizedQuestions[idx].t === 'check_box') {
      return r.accepted_answers.length >= expectedCount
    }
    return r.accepted_answers.length >= 1
  })

  return allMatched ? results : null
}

/**
 * Tự động trích xuất & định dạng HTML lời giải gốc theo từng câu từ richLines
 */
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

const QUESTIONS_SYSTEM_PROMPT = `You are an expert IELTS Reading test parser. Extract ALL structured question groups from the provided IELTS Reading questions content and return a valid JSON object.

Return JSON with this exact schema:
{
  "passageTitle": "string - title if found in header, otherwise empty string",
  "suggested_topics": ["up to 2 topics strictly from: ${PASSAGE_TOPICS.join(', ')}"],
  "duration_minutes": 20,
  "question_groups": [
    {
      "instruction": "string - the instruction text for this group (preserve HTML formatting or [[IMG_n]] if present)",
      "question_category": "one of: 'Matching Information to a Paragraph', 'Matching Headings', 'Matching Features', 'True/False/Not Given', 'Yes/No/Not Given', 'Multiple Choice', 'Summary Completion', 'Note Completion', 'Table Completion', 'Short Answer'",
      "input_type": "one of: 'combo_box' (single answer), 'check_box' (multiple answers like 'Choose TWO' or 'Choose THREE'), 'text_box' (fill in blank)",
      "shared_content": "string or null - HTML content with <strong>[number]</strong> placeholders for inline answers (preserve any [[IMG_n]] or <table> tags inside), or null",
      "shared_options": ["A. ...", "B. ..."] or null,
      "questions": [
        {
          "question_number": number,
          "question_text": "string or null (preserve [[IMG_n]] or basic formatting if present)",
          "options": ["A. ...", "B. ..."] or null,
          "accepted_answers": [],
          "explanation": null
        }
      ]
    }
  ]
}

Critical rules:
- You MUST extract every question group present in the input. Never return an empty question_groups array when numbered questions exist.
- Preserve all [[IMG_n]] tokens exactly where they belong.
- Support en-dash (–) and hyphen (-) in question ranges: "Questions 33–36", "Questions 37-40".
- MULTI-ANSWER MULTIPLE CHOICE ("Choose TWO letters", "Choose THREE letters", "Choose FOUR", etc.):
  - Set question_category: "Multiple Choice" and input_type: "check_box".
  - Create ONE single question object in "questions" using the STARTING question_number of the range (e.g., for "Questions 25–26" or "Questions 25 and 26", create ONE question with question_number: 25; for "Questions 11–13", create ONE question with question_number: 11).
  - Put ALL options (e.g. A through E, or A through G) into that question's "options" array (or "shared_options"). Do NOT split into separate questions 25 and 26.
- For Summary/Note/Table/Diagram Completion (with or without a word/option box), use shared_content with <strong>[number]</strong> placeholders and input_type "text_box" (if there is an option box like A-I, put those options in shared_options).
- For Matching Headings/Features/Information, use input_type "combo_box" with shared_options listing all options (e.g. ["A. ...", "B. ..."]).
- For Matching Information to a Paragraph, set shared_options to null.
- For Matching Headings, keep headings in shared_options ONLY (normalized "i.", "ii.", ...), do not duplicate in instruction.
- Normalize leading letters/numerals with a period ("A.", "B.", "i.", "ii.").
- For True/False/Not Given and Yes/No/Not Given, use input_type "combo_box" with shared_options null.
- Leave accepted_answers as [] and explanation as null unless an Answer Key section is explicitly included.
- Output ONLY valid JSON, no markdown.`

const FAST_ANSWERS_SYSTEM_PROMPT = `Extract IELTS Reading answer keys accurately and concisely as JSON.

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
- Match every question in EXISTING QUESTIONS.
- For check_box questions (e.g., n=25 covering 25-26 or 25-27): put ALL required option letters into "a" under the starting question number n (e.g., {"n": 25, "a": ["B", "E"], "e": ""}), even if the input lists them on separate lines like "25. B" and "26. E".
- Split alternative answers separated by "/" or "OR" into "a" (e.g. ["colour", "color"]).
- If the input already contains explanations, set "e": "" (do NOT repeat or rewrite the explanation).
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
        (q: Record<string, unknown>, idx: number) => {
          const num = Number(q.question_number)
          const inputType = String(q.input_type ?? q.type ?? 'combo_box')
          const nextNum =
            idx + 1 < existingQuestions.length
              ? Number((existingQuestions[idx + 1] as Record<string, unknown>).question_number)
              : null
          const span =
            inputType === 'check_box' && nextNum && nextNum > num + 1
              ? nextNum - num
              : inputType === 'check_box'
                ? Number(q.expected_count ?? 2)
                : 1

          return {
            n: num,
            t: inputType,
            ...(span > 1 ? { range: `${num}-${num + span - 1}`, count: span } : {}),
          }
        },
      )

      // 1. Thử khớp siêu tốc bằng bộ phân tích cục bộ (0ms, không tốn token AI)
      const instantMatched = tryFastLocalAnswerParse(richLines, normalizedQuestions)
      if (instantMatched) {
        const restored = restoreImagesInObject({ answers: instantMatched }, images)
        return NextResponse.json({ result: restored, fastPath: true }, { headers: corsHeaders })
      }

      // 2. Nếu định dạng phức tạp, gọi AI model nhẹ (flash-lite) để xử lý trong ~1.5-3s
      const allRelevantNums = new Set<number>()
      for (const q of normalizedQuestions) {
        allRelevantNums.add(q.n)
        if (q.count && q.count > 1) {
          for (let offset = 1; offset < q.count; offset++) {
            allRelevantNums.add(q.n + offset)
          }
        }
      }
      const localExplanations = extractLocalExplanationsByQuestion(richLines, Array.from(allRelevantNums))

      const userPrompt = `QUESTIONS:${JSON.stringify(normalizedQuestions)}\n\nANSWER KEY INPUT:\n${compactText}`

      const aiRes = await callGeminiJson(apiKeys, userPrompt, {
        systemInstruction: FAST_ANSWERS_SYSTEM_PROMPT,
        temperature: 0,
        maxOutputTokens: 1536,
        timeoutMs: 15000,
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
          const shortExp = typeof (item.e ?? item.explanation) === 'string' ? (item.e ?? item.explanation)!.trim() : ''
          aiMap.set(qNum, { answers: ansList, shortExp })
        }

        const finalAnswers = normalizedQuestions.map((q) => {
          const span = q.count && q.count > 1 ? q.count : 1
          const mergedAnswers: string[] = []
          const mergedExplanations: string[] = []

          for (let offset = 0; offset < span; offset++) {
            const subNum = q.n + offset
            const aiEntry = aiMap.get(subNum)
            if (aiEntry?.answers.length) {
              for (const ans of aiEntry.answers) {
                if (!mergedAnswers.includes(ans)) mergedAnswers.push(ans)
              }
            }

            const localExp = localExplanations.get(subNum)
            if (localExp) {
              mergedExplanations.push(span > 1 ? `<p><strong>Câu ${subNum}:</strong></p>${localExp}` : localExp)
            } else if (aiEntry?.shortExp) {
              mergedExplanations.push(`<p>${aiEntry.shortExp}</p>`)
            }
          }

          const combinedHtml = mergedExplanations.length ? mergedExplanations.join('') : null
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

    const rawOptionalAnswers = typeof body?.answerContent === 'string' ? body.answerContent.trim() : ''
    const combinedRaw = rawOptionalAnswers
      ? `${rawQuestionContent}\n\n--- ANSWER KEY ---\n${rawOptionalAnswers}`
      : rawQuestionContent

    const { cleaned: cleanedContent, images } = compactHtmlForAI(combinedRaw)

    const questionTypes: string[] = Array.isArray(body?.questionTypes) ? body.questionTypes : []
    const questionCount: number = typeof body?.questionCount === 'number' ? body.questionCount : 13
    const passageTitle = typeof body?.passageTitle === 'string' ? body.passageTitle.trim() : ''

    const metaParts: string[] = []
    if (passageTitle) metaParts.push(`Passage title: "${passageTitle}"`)
    if (questionTypes.length) metaParts.push(`Expected types: ${questionTypes.join(', ')}`)
    if (questionCount) metaParts.push(`Expected question count: ~${questionCount}`)

    const userPrompt = metaParts.length
      ? `${metaParts.join('\n')}\n\n--- QUESTIONS CONTENT ---\n${cleanedContent}`
      : `--- QUESTIONS CONTENT ---\n${cleanedContent}`

    const aiRes = await callGeminiJson(apiKeys, userPrompt, {
      systemInstruction: QUESTIONS_SYSTEM_PROMPT,
      timeoutMs: 35000,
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
          const instr = (group.instruction ?? '').toLowerCase()
          const chooseMatch = instr.match(/choose\s+(two|three|four|five|2|3|4|5)\b/i)
          if (chooseMatch && Array.isArray(group.questions) && group.questions.length > 0) {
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
            const expectedSpan = wordToNum[chooseMatch[1].toLowerCase()] ?? 2

            if (group.questions.length === expectedSpan) {
              const first = group.questions[0]
              const mergedOptions =
                first.options && first.options.length > 0
                  ? first.options
                  : group.shared_options ?? null
              const mergedAnswers = group.questions.flatMap((q) =>
                Array.isArray(q.accepted_answers) ? q.accepted_answers : [],
              )
              group.questions = [
                {
                  ...first,
                  options: mergedOptions,
                  accepted_answers: Array.from(new Set(mergedAnswers)),
                },
              ]
            }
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
