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
 * Dọn HTML cho phần Đáp án & Giải thích:
 * Xóa các thẻ bullet/đoạn rỗng gây lỗi dấu chấm (•) nhưng giữ nguyên nội dung, chữ đậm/nghiêng và ảnh.
 */
function compactAnswerHtmlForAI(html: string): { cleaned: string; images: string[] } {
  const images: string[] = []
  let cleaned = html.replace(/<img\b[^>]*>/gi, (match) => {
    const idx = images.length
    images.push(match)
    return `[[IMG_${idx}]]`
  })

  cleaned = cleaned
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s+(?:style|class|id|dir|lang|data-[\w-]+)=("[^"]*"|'[^']*')/gi, '')
    .replace(/<\/?(?:span|font)\b[^>]*>/gi, '')
    .replace(/&nbsp;/gi, ' ')
    // Loại bỏ các thẻ li, p, div rỗng hoặc chỉ chứa dấu chấm bullet thừa
    .replace(/<(?:li|p|div)\b[^>]*>(?:\s|<br\s*\/?>|[•·▪●])+<\/(?:li|p|div)>/gi, '')
    .replace(/<li\b[^>]*>\s*<\/li>/gi, '')
    .replace(/<(?:ul|ol)\b[^>]*>\s*<\/(?:ul|ol)>/gi, '')
    .replace(/<(?:p|div)\b[^>]*>\s*<\/(?:p|div)>/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()

  return { cleaned, images }
}

/**
 * Hậu xử lý HTML giải thích sau khi AI trả về để đảm bảo trình bày sạch đẹp
 */
function cleanExplanationHtml(html: string | null): string | null {
  if (!html || typeof html !== 'string') return null
  const cleaned = html
    // Xóa thẻ rỗng và bullet thừa
    .replace(/<(?:li|p|div)\b[^>]*>(?:\s|<br\s*\/?>|[•·▪●])+<\/(?:li|p|div)>/gi, '')
    .replace(/<li\b[^>]*>\s*<\/li>/gi, '')
    .replace(/<(?:ul|ol)\b[^>]*>\s*<\/(?:ul|ol)>/gi, '')
    .replace(/<(?:p|div)\b[^>]*>\s*<\/(?:p|div)>/gi, '')
    .replace(/(?:<br\s*\/?>\s*){2,}/gi, '<br>')
    // Xóa tiêu đề nhóm câu hỏi nếu còn sót ở đầu (vd: "Questions 27–31: Yes / No / Not Given")
    .replace(
      /^(?:<p[^>]*>\s*)?(?:<strong>)?Questions?\s+\d+\s*[–-]\s*\d+[^<\n]*(?:<\/strong>)?\s*(?:<\/p>|<br\s*\/?>|\n)/i,
      '',
    )
    // Xóa dòng lặp lại số câu & đáp án ở đầu (vd: "27. NO")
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
      "input_type": "one of: 'combo_box' (single answer), 'check_box' (multiple answers like 'Choose TWO'), 'text_box' (fill in blank)",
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
- For "Choose TWO letters" covering e.g. Questions 11–12, create ONE question with question_number: 11 and input_type: "check_box".
- For Summary/Note/Table/Diagram Completion (with or without a word/option box), use shared_content with <strong>[number]</strong> placeholders and input_type "text_box" (if there is an option box like A-I, put those options in shared_options).
- For Matching Headings/Features/Information, use input_type "combo_box" with shared_options listing all options (e.g. ["A. ...", "B. ..."]).
- For Matching Information to a Paragraph, set shared_options to null.
- For Matching Headings, keep headings in shared_options ONLY (normalized "i.", "ii.", ...), do not duplicate in instruction.
- Normalize leading letters/numerals with a period ("A.", "B.", "i.", "ii.").
- For True/False/Not Given and Yes/No/Not Given, use input_type "combo_box" with shared_options null.
- Leave accepted_answers as [] and explanation as null unless an Answer Key section is explicitly included.
- Output ONLY valid JSON, no markdown.`

const ANSWERS_SYSTEM_PROMPT = `You are an expert IELTS Reading answer key & explanation parser. Match each answer and its FULL detailed explanation to its exact question_number, formatted cleanly in HTML.

Return JSON with this exact schema:
{
  "answers": [
    {
      "question_number": number,
      "accepted_answers": ["TRUE"],
      "explanation": "string or null - clean semantic HTML preserving 100% of the user's explanation text"
    }
  ]
}

Critical rules:
- Match every question_number provided in the existing questions list.
- KEEP 100% OF THE USER'S EXPLANATION CONTENT VERBATIM: Never summarize, shorten, paraphrase, or omit any sentence, quote, paragraph reference, or analysis.
- CLEAN FORMATTING:
  - Do NOT include group headers (e.g., "Questions 27–31: Yes / No / Not Given") or repeat the question number/answer header (e.g., "27. NO") inside the explanation field.
  - Format each section as clean paragraphs using <p>...</p>, bolding labels like <p><strong>Vị trí dẫn chứng:</strong> ...</p> and <p><strong>Phân tích đối chiếu:</strong> ...</p>, and italicizing English quotes with <em>"..."</em>.
  - Remove all stray or empty bullet points (<ul>, <li>•</li>). Only use <ul><li>...</li></ul> if there is a genuine multi-item list.
  - Preserve all [[IMG_n]] placeholders exactly in place.
- ONLY write a brief explanation yourself if the input contains bare answer keys with no explanation provided.
- Split alternative answers separated by "/" or "OR" into the accepted_answers array.
- For "Choose TWO/THREE letters" (e.g. "11-12: B, D"), map ["B", "D"] to the starting question_number (11).
- Output ONLY valid JSON, no markdown.`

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

      const { cleaned: answerContent, images } = compactAnswerHtmlForAI(rawAnswerContent)
      const compactQuestions = existingQuestions.map((q: Record<string, unknown>) => ({
        n: q.question_number,
        type: q.input_type,
      }))

      const userPrompt = `EXISTING QUESTIONS:\n${JSON.stringify(compactQuestions)}\n\nANSWER KEY & FULL EXPLANATIONS (KEEP COMPLETE CONTENT, CLEAN HTML FORMAT):\n${answerContent}`

      const aiRes = await callGeminiJson(apiKeys, userPrompt, {
        systemInstruction: ANSWERS_SYSTEM_PROMPT,
        timeoutMs: 45000,
      })

      if (!aiRes.ok) {
        return NextResponse.json(
          { error: `Lỗi Gemini API (${aiRes.status}): ${aiRes.errorText.slice(0, 240)}` },
          { status: aiRes.status === 429 || aiRes.status === 503 ? aiRes.status : 502, headers: corsHeaders },
        )
      }

      try {
        const parsed = restoreImagesInObject(
          JSON.parse(extractJsonObject(aiRes.text)) as {
            answers?: Array<{
              question_number: number
              accepted_answers: string[]
              explanation: string | null
            }>
          },
          images,
        )

        if (Array.isArray(parsed.answers)) {
          parsed.answers = parsed.answers.map((item) => ({
            ...item,
            explanation: cleanExplanationHtml(item.explanation),
          }))
        }

        return NextResponse.json({ result: parsed }, { headers: corsHeaders })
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
