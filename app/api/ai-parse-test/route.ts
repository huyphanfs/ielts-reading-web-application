import { NextRequest, NextResponse } from 'next/server'
import { callGeminiJson, extractJsonObject } from '@/lib/gemini'
import { PASSAGE_TOPICS } from '@/lib/types'

export const maxDuration = 60

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 200, headers: corsHeaders })
}

const QUESTION_CATEGORIES = [
  'True/False/Not Given',
  'Yes/No/Not Given',
  'Multiple Choice',
  'Matching Headings',
  'Matching Information to a Paragraph',
  'Matching Features',
  'Summary Completion',
  'Sentence Completion',
  'Short Answer',
] as const

const LEVEL_PRESETS: Record<1 | 2 | 3, { style: string; length: string; vocab: string; difficulty: string }> = {
  1: {
    style: 'Authentic IELTS Academic Reading style: descriptive and factual (like real Passage 1).',
    length: 'Strictly 700-750 words.',
    vocab: 'C1-C2 vocabulary density around 10-15%.',
    difficulty: 'Questions use concise, varied paraphrasing; straightforward factual retrieval from the text.',
  },
  2: {
    style: 'Authentic IELTS Academic Reading style: discursive and analytical (like real Passage 2).',
    length: 'Strictly 750-850 words.',
    vocab: 'C1-C2 vocabulary density around 15-25%.',
    difficulty: 'Questions use concise, varied paraphrasing; moderate synthesis across sentences required.',
  },
  3: {
    style: 'Authentic IELTS Academic Reading style: complex, argumentative and abstract (like real Passage 3).',
    length: 'Strictly 850-900 words.',
    vocab: 'C1-C2 vocabulary density around 20-35%.',
    difficulty:
      'Questions use complex, tricky paraphrasing; require inference, writer attitude analysis and critical thinking. Avoid direct keyword matching between questions and the passage.',
  },
}

function buildSystemPrompt(level: 1 | 2 | 3): string {
  const preset = LEVEL_PRESETS[level]
  return `You are a senior IELTS exam writer producing an authentic IELTS Academic Reading passage plus question groups, as machine-readable JSON.

Write an ORIGINAL passage (do not copy the source text verbatim; use it as factual grounding) and question groups that fully satisfy these presets:

- Style: ${preset.style}
- Passage length: ${preset.length}
- Vocabulary: ${preset.vocab}
- Question difficulty: ${preset.difficulty}

Allowed question_category values (use exactly): ${QUESTION_CATEGORIES.join(', ')}.

Return JSON with this EXACT schema:
{
  "passageTitle": "string - academic title for the passage",
  "suggested_topics": ["1-2 topics strictly from: ${PASSAGE_TOPICS.join(', ')}"],
  "duration_minutes": 20,
  "passage_html": "the full passage as simple HTML paragraphs (<p>...</p>). Plain prose paragraphs only - no headings, no bullet lists, no images.",
  "question_groups": [
    {
      "instruction": "string - ONLY the task rubric (e.g. 'Questions 14-19 ... Write the correct number, i-ix, in boxes 14-19 on your answer sheet.'). NEVER include the actual list of headings or list of people/scientists/features inside instruction.",
      "question_category": "one of the allowed categories",
      "input_type": "'combo_box' (single answer) | 'check_box' (multi-answer) | 'text_box' (typed answer)",
      "shared_content": "string or null - ONLY for Summary/Sentence Completion: HTML content with inline <strong>[number]</strong> placeholders for each gap",
      "shared_options": ["i. ...", "ii. ..."] or ["A. ...", "B. ..."] or null - ONLY for Matching Headings / Matching Features (put the full list of headings i-ix or people/scientists A-F here, and NEVER in instruction). For Multiple Choice put per-question options in each question's options field instead.",
      "questions": [
        {
          "question_number": number,
          "question_text": "string or null (for completion groups with shared_content, use a short statement of what to fill)",
          "options": ["A. ...", "B. ...", "C. ...", "D. ..."] or null (Multiple Choice only),
          "accepted_answers": ["TRUE"] or ["B"] or ["exactly the words for the gap"],
          "evidence_quote": "the EXACT sentence copied from passage_html that proves the answer",
          "explanation": "concise explanation of why the answer is correct (may be in Vietnamese)"
        }
      ]
    }
  ]
}

Critical rules:
- Number ALL questions continuously from 1 to ${'${questionCount}'} across groups, matching the ranges stated in instructions.
- True/False/Not Given and Yes/No/Not Given: input_type 'combo_box', shared_options null, accepted_answers like ["TRUE"], ["FALSE"], ["NOT GIVEN"], ["YES"], ["NO"].
- Matching Headings: shared_options contains ALL headings normalized as "i. ...", "ii. ..." etc. Extra headings beyond the number of questions are allowed and encouraged. Do NOT put the heading list inside instruction.
- Matching Features: shared_options contains ALL options normalized as "A. ...", "B. ..." etc. Do NOT put the List of Scientists/People/Features inside instruction.
- Matching Information to a Paragraph: shared_options null; answers are paragraph letters like ["A"], ["C"]; the passage_html must use clearly identifiable paragraphs and the instruction lists the letters.
- Summary/Sentence Completion: use shared_content with <strong>[number]</strong> placeholders; accepted_answers must respect the instruction's word limit (e.g. 'ONE WORD AND/OR A NUMBER').
- Short Answer: input_type 'text_box', respect the word-limit stated in the instruction.
- Multiple Choice: input_type 'combo_box', options normalized "A. ...", accepted_answers like ["C"].
- Every question MUST have an evidence_quote that appears VERBATIM in passage_html, and an explanation.
- Do NOT create ambiguous questions: each question must have exactly ONE defensible answer. Ensure False vs Not Given distinctions are airtight.
- Output ONLY valid JSON, no markdown.`
}

function stripDuplicatedOptionListFromInstruction(instruction: string, sharedOptions: unknown): string {
  if (!instruction || !Array.isArray(sharedOptions) || sharedOptions.length === 0) {
    return instruction
  }
  const listHeaderPattern =
    /(?:<[^>]+>\s*)*(?:List\s+of\s+(?:Headings|Scientists|People|Researchers|Authors|Theories|Countries|Dates|Events|Features|Statements|Options))\s*:?(?:\s*<\/[^>]+>)*/i
  const match = instruction.match(listHeaderPattern)
  if (match && typeof match.index === 'number') {
    return instruction.slice(0, match.index).trim()
  }
  return instruction
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const apiKey = process.env.GEMINI_API_KEY
    if (!apiKey) {
      return NextResponse.json(
        { error: 'GEMINI_API_KEY is not configured in environment variables.' },
        { status: 500, headers: corsHeaders },
      )
    }

    const sourceText = typeof body?.sourceText === 'string' ? body.sourceText.trim() : ''
    if (sourceText.length < 100) {
      return NextResponse.json(
        { error: 'Source text is missing or too short. Run the research step first.' },
        { status: 400, headers: corsHeaders },
      )
    }

    const level = [1, 2, 3].includes(Number(body?.passageLevel)) ? (Number(body.passageLevel) as 1 | 2 | 3) : 1
    const rawCount = Number(body?.questionCount)
    const questionCount = Number.isFinite(rawCount) ? Math.min(15, Math.max(5, Math.floor(rawCount))) : 13
    const requestedTypes: string[] = Array.isArray(body?.questionTypes)
      ? body.questionTypes.filter((t: unknown): t is string => typeof t === 'string').slice(0, 3)
      : []
    const fixIssues: Array<{ question_number?: number; reason?: string; suggested_fix?: string }> = Array.isArray(
      body?.fixIssues,
    )
      ? body.fixIssues
      : []
    const isFixMode = fixIssues.length > 0 && typeof body?.existingTest === 'object' && body?.existingTest !== null

    const systemPrompt = buildSystemPrompt(level)

    let fullPrompt: string
    if (isFixMode) {
      const existing = body.existingTest
      fullPrompt = `${systemPrompt.replace("${'${questionCount}'}", String(questionCount))}

--- TASK: FIX ISSUES FOUND BY QA AUDIT ---
Regenerate the FULL test (passage + all question groups) keeping everything that passed, but FIX ONLY these issues:
${fixIssues
  .map(
    (issue, i) =>
      `${i + 1}. Question ${issue.question_number ?? '?'}: ${issue.reason ?? ''}${issue.suggested_fix ? `\n   Suggested fix: ${issue.suggested_fix}` : ''}`,
  )
  .join('\n')}

Keep the overall passage topic, style and the question types that were fine. Ensure the fixed questions are unambiguous and fully supported by the passage.

--- CURRENT TEST (TO FIX) ---
${JSON.stringify(existing, null, 2)}

--- ORIGINAL SOURCE MATERIAL ---
${sourceText.slice(0, 12000)}`
    } else {
      fullPrompt = `${systemPrompt.replace("${'${questionCount}'}", String(questionCount))}

--- REQUIREMENTS ---
- Total questions: exactly ${questionCount}.
- Question types to include (you may split ${questionCount} questions among these groups as IELTS convention dictates): ${requestedTypes.length ? requestedTypes.join(' ; ') : 'choose a natural IELTS-appropriate mix'}.
- IELTS Reading Passage ${level}. Keep paragraph letters (A, B, C...) implicit in paragraph order; for Matching Information to a Paragraph, refer to paragraphs as A-first-letter-of-paragraph convention OR explicitly letter them in the instruction.

--- SOURCE MATERIAL (facts to ground the passage) ---
${sourceText.slice(0, 15000)}`
    }

    const aiRes = await callGeminiJson(apiKey, fullPrompt, {
      temperature: isFixMode ? 0.2 : 0.6,
      timeoutMs: 55000,
      maxOutputTokens: 16000,
    })
    if (!aiRes.ok) {
      return NextResponse.json(
        { error: `Generation API error (${aiRes.status}): ${aiRes.errorText.slice(0, 240)}` },
        { status: 502, headers: corsHeaders },
      )
    }

    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(extractJsonObject(aiRes.text)) as Record<string, unknown>
    } catch {
      return NextResponse.json(
        { error: 'The generation AI returned invalid JSON. Please try again.' },
        { status: 502, headers: corsHeaders },
      )
    }

    if (Array.isArray(parsed.suggested_topics)) {
      const validSet = new Set<string>(PASSAGE_TOPICS)
      parsed.suggested_topics = parsed.suggested_topics
        .map(String)
        .map((t) => t.trim())
        .filter((t) => validSet.has(t))
        .slice(0, 2)
    }

    const groups = Array.isArray(parsed.question_groups) ? parsed.question_groups : []
    if (!groups.length || typeof parsed.passage_html !== 'string' || !parsed.passage_html.trim()) {
      return NextResponse.json(
        { error: 'The AI did not return a complete test. Please try again.' },
        { status: 502, headers: corsHeaders },
      )
    }

    for (const rawGroup of groups) {
      if (rawGroup && typeof rawGroup === 'object') {
        const g = rawGroup as Record<string, unknown>
        if (typeof g.instruction === 'string') {
          g.instruction = stripDuplicatedOptionListFromInstruction(g.instruction, g.shared_options)
        }
      }
    }

    return NextResponse.json({ result: parsed }, { headers: corsHeaders })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    return NextResponse.json(
      { error: `Generation failed: ${message}` },
      { status: 500, headers: corsHeaders },
    )
  }
}
