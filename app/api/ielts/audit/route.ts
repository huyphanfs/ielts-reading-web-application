import { NextRequest, NextResponse } from 'next/server'
import { callGeminiJson, extractJsonObject } from '@/lib/gemini'

export const maxDuration = 60

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 200, headers: corsHeaders })
}

const AUDIT_SYSTEM_PROMPT = `You are a strict IELTS Chief Examiner performing Quality Assurance on a machine-generated IELTS Academic Reading test (passage + question groups with official answers).

Audit the test on these axes:

1. Ambiguity & Double-Answer Check: Could any question reasonably have TWO valid answers? Is any wording vague or open to misinterpretation? Check distractors in Multiple Choice and headings/options in Matching tasks.
2. Strict Textual Evidence: Is each official answer 100% undeniably supported by the passage? Pay special attention to True/False/Not Given and Yes/No/Not Given logic: an answer of FALSE/NO requires the passage to explicitly contradict the statement; NOT GIVEN requires the passage to genuinely not address it. Verify every evidence_quote actually appears in the passage and actually proves the answer.
3. Answer-key sanity: For completion/short-answer groups, do answers respect the word limit stated in the group instruction? Are letters (A/B/C...) consistent with the options offered?
4. Spec compliance: Count the ACTUAL word count of the passage and judge whether it matches the target band for its level, and estimate the C1-C2 vocabulary percentage.

Severity rules:
- "critical": the answer is wrong/unsupported, a question has two defensible answers, an answer key contradicts the options, or the passage is far outside the required length.
- "warning": borderline paraphrasing, slightly weak evidence, minor length/vocabulary drift, or formatting inconsistencies.

Return JSON with this EXACT schema:
{
  "overall_status": "PASS" or "FAIL",
  "word_count": number (actual passage word count),
  "estimated_c1_c2_percent": "string like '18%'",
  "issues": [
    {
      "question_number": number or null (null for passage-level issues),
      "severity": "critical" or "warning",
      "reason": "precise description of the problem",
      "suggested_fix": "a concrete instruction for how to fix this question/passage"
    }
  ]
}

Rules:
- PASS is only allowed when there are ZERO critical issues (warnings alone may still PASS).
- If the passage has critical problems (wrong length band, fabricated incoherent content), use question_number: null.
- Be genuinely strict: a test with a single ambiguous question must FAIL.
- Output ONLY valid JSON, no markdown.`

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

    const passageHtml = typeof body?.passageHtml === 'string' ? body.passageHtml.trim() : ''
    const questionGroups = Array.isArray(body?.questionGroups) ? body.questionGroups : []
    const passageLevel = [1, 2, 3].includes(Number(body?.passageLevel)) ? Number(body.passageLevel) : 1

    if (!passageHtml || !questionGroups.length) {
      return NextResponse.json(
        { error: 'Missing passage or questions to audit.' },
        { status: 400, headers: corsHeaders },
      )
    }

    const lengthTarget = { 1: '700-750 words', 2: '750-850 words', 3: '850-900 words' }[
      passageLevel as 1 | 2 | 3
    ]

    const fullPrompt = `${AUDIT_SYSTEM_PROMPT}

--- SPEC TARGETS FOR THIS TEST ---
- This is IELTS Reading Passage ${passageLevel}. Required length: ${lengthTarget}.

--- PASSAGE (HTML) ---
${passageHtml}

--- QUESTION GROUPS WITH OFFICIAL ANSWERS ---
${JSON.stringify(questionGroups, null, 2)}`

    const aiRes = await callGeminiJson(apiKey, fullPrompt, {
      temperature: 0.1,
      timeoutMs: 55000,
      maxOutputTokens: 8000,
    })
    if (!aiRes.ok) {
      return NextResponse.json(
        { error: `Audit API error (${aiRes.status}): ${aiRes.errorText.slice(0, 240)}` },
        { status: 502, headers: corsHeaders },
      )
    }

    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(extractJsonObject(aiRes.text)) as Record<string, unknown>
    } catch {
      return NextResponse.json(
        { error: 'The audit AI returned invalid JSON. Please try again.' },
        { status: 502, headers: corsHeaders },
      )
    }

    const status = parsed.overall_status === 'PASS' ? 'PASS' : 'FAIL'
    const issues = Array.isArray(parsed.issues) ? parsed.issues : []

    return NextResponse.json(
      {
        result: {
          overall_status: status,
          word_count: Number(parsed.word_count) || 0,
          estimated_c1_c2_percent: typeof parsed.estimated_c1_c2_percent === 'string' ? parsed.estimated_c1_c2_percent : '—',
          issues: issues.map((issue) => ({
            question_number: typeof (issue as { question_number?: unknown })?.question_number === 'number'
              ? (issue as { question_number: number }).question_number
              : null,
            severity: (issue as { severity?: unknown })?.severity === 'warning' ? 'warning' : 'critical',
            reason: String((issue as { reason?: unknown })?.reason ?? ''),
            suggested_fix: String((issue as { suggested_fix?: unknown })?.suggested_fix ?? ''),
          })),
        },
      },
      { headers: corsHeaders },
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    return NextResponse.json(
      { error: `Audit failed: ${message}` },
      { status: 500, headers: corsHeaders },
    )
  }
}
