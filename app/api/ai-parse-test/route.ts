import { NextRequest, NextResponse } from 'next/server'
import { PASSAGE_TOPICS, parsePassageTopics } from '@/lib/types'
import { callGeminiJson, extractJsonObject, getGeminiApiKeys } from '@/lib/gemini'

export const maxDuration = 60

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
}

/**
 * Rút trích thẻ <img> thành placeholder [[IMG_0]] và dọn dẹp thuộc tính HTML thừa
 * để giảm tối đa lượng token gửi lên Gemini.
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
    .replace(/\s+(?:style|class|id|dir|lang|data-[\w-]+)=("[^"]*"|'[^']*')/gi, '')
    .replace(/<\/?(?:span|font|div)\b[^>]*>/gi, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return { cleaned, images }
}

/**
 * Khôi phục lại thẻ <img> gốc vào toàn bộ chuỗi trong object JSON trả về
 */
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

const QUESTIONS_SYSTEM_PROMPT = `Expert IELTS Reading parser. Extract question groups to strict JSON.
Schema:
{
  "passageTitle": "string (empty if none)",
  "suggested_topics": ["1-2 topics strictly from: ${PASSAGE_TOPICS.join(', ')}"],
  "duration_minutes": 20,
  "question_groups": [{
    "instruction": "string (keep HTML & [[IMG_n]])",
    "question_category": "Matching Information to a Paragraph|Matching Headings|Matching Features|True/False/Not Given|Yes/No/Not Given|Multiple Choice|Summary Completion|Note Completion|Table Completion|Short Answer",
    "input_type": "combo_box|check_box|text_box",
    "shared_content": "HTML with <strong>[n]</strong> placeholders or null",
    "shared_options": ["A. ..."] or null,
    "questions": [{
      "question_number": 1,
      "question_text": "string or null",
      "options": ["A. ..."] or null,
      "accepted_answers": [],
      "explanation": null
    }]
  }]
}
Rules:
- Keep all [[IMG_n]] tokens exactly where they belong.
- Support both – and - in ranges.
- "Choose TWO/THREE letters" (e.g. Q11-12): create ONE question with starting question_number (11) and input_type "check_box".
- Completion types: use shared_content with <strong>[n]</strong> and input_type "text_box".
- Matching Info to Paragraph / TFNG / YNNG: input_type "combo_box", shared_options null.
- Matching Headings: put headings in shared_options ONLY (normalized "i.", "ii.", ...), do not duplicate in instruction.
- Normalize option prefixes with a period ("A.", "B.", "i.", "ii.").
- If Answer Key is NOT provided, leave accepted_answers: [] and explanation: null. If Answer Key IS provided, fill accepted_answers (array of valid variations) and concise Vietnamese explanation.
- Output ONLY valid JSON.`

const ANSWERS_SYSTEM_PROMPT = `Expert IELTS Reading answer key parser. Match answers & explanations to the exact question_number list provided.
Schema:
{
  "answers": [{
    "question_number": 1,
    "accepted_answers": ["TRUE"],
    "explanation": "concise Vietnamese explanation (keep [[IMG_n]], <strong>, <em>) or null"
  }]
}
Rules:
- Match every question_number in the list.
- Split alternatives ("/" or "OR") into accepted_answers array.
- For "Choose TWO/THREE" (e.g. "11-12: B, D"), map ["B", "D"] to the starting question_number (11).
- Keep all [[IMG_n]] tokens in place.
- Output ONLY valid JSON.`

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

      if (rawAnswerContent.length < 5) {
        return NextResponse.json(
          { error: 'Vui lòng nhập nội dung đáp án & giải thích.' },
          { status: 400, headers: corsHeaders },
        )
      }

      const { cleaned: answerContent, images } = compactHtmlForAI(rawAnswerContent)

      // Nén danh sách câu hỏi hiện có để tiết kiệm token
      const compactQuestions = existingQuestions.map((q: Record<string, unknown>) => ({
        n: q.question_number,
        type: q.input_type,
      }))

      const userPrompt = `QUESTIONS: ${JSON.stringify(compactQuestions)}\n\nANSWER KEY:\n${answerContent}`

      const aiRes = await callGeminiJson(apiKeys, userPrompt, {
        systemInstruction: ANSWERS_SYSTEM_PROMPT,
      })

      if (!aiRes.ok) {
        return NextResponse.json(
          { error: `Lỗi Gemini API (${aiRes.status}): ${aiRes.errorText.slice(0, 240)}` },
          { status: aiRes.status === 429 || aiRes.status === 503 ? aiRes.status : 502, headers: corsHeaders },
        )
      }

      try {
        const parsed = restoreImagesInObject(JSON.parse(extractJsonObject(aiRes.text)), images)
        return NextResponse.json({ result: parsed }, { headers: corsHeaders })
      } catch {
        return NextResponse.json(
          { error: 'AI trả về JSON không hợp lệ cho phần đáp án. Vui lòng thử lại.' },
          { status: 502, headers: corsHeaders },
        )
      }
    }

    // Mode: 'questions' (có hỗ trợ gộp thêm answerContent nếu truyền vào để tiết kiệm 50% lượt gọi)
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
    if (passageTitle) metaParts.push(`Title: "${passageTitle}"`)
    if (questionTypes.length) metaParts.push(`Types: ${questionTypes.join(', ')}`)
    if (questionCount) metaParts.push(`Expected count: ~${questionCount}`)

    const userPrompt = metaParts.length
      ? `${metaParts.join(' | ')}\n\n${cleanedContent}`
      : cleanedContent

    const aiRes = await callGeminiJson(apiKeys, userPrompt, {
      systemInstruction: QUESTIONS_SYSTEM_PROMPT,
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
        JSON.parse(extractJsonObject(aiRes.text)) as Record<string, unknown>,
        images,
      )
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
