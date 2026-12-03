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

function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

async function fetchFromUrl(url: string): Promise<string> {
  const jina = await fetch(`https://r.jina.ai/${url}`, {
    headers: { Accept: 'text/plain' },
    signal: AbortSignal.timeout(30000),
  })
  if (jina.ok) {
    const text = await jina.text()
    if (text.trim().length > 200) return text.trim().slice(0, 30000)
  }

  // Fallback: fetch raw HTML and extract text
  const direct = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; IELTSGenerator/1.0)',
      Accept: 'text/html',
    },
    signal: AbortSignal.timeout(20000),
  })
  if (!direct.ok) {
    throw new Error(`Could not fetch URL (status ${direct.status}). Try another link.`)
  }
  const html = await direct.text()
  const text = stripTags(html)
  if (text.length < 200) {
    throw new Error('The page content was too short or could not be extracted.')
  }
  return text.slice(0, 30000)
}

const TOPIC_RESEARCH_PROMPT = `You are an academic research assistant preparing factual source material for an IELTS Academic Reading passage.

Research the given topic using up-to-date, factual, credible information (studies, historical facts, statistics, expert views, real examples).

Return JSON with this schema:
{
  "title": "a concise academic-style working title for this topic",
  "source_text": "a dense factual briefing (600-1000 words) covering: key facts, dates, numbers, named studies or researchers, competing viewpoints, and real-world examples. Written as plain paragraphs. Include specific concrete details that could support an IELTS reading passage and its answers."
}

Rules:
- Use only real, verifiable facts. Do not invent statistics or studies.
- Cover multiple angles so different question types can be written from it.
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

    const mode = body?.mode === 'topic' ? 'topic' : 'url'

    if (mode === 'url') {
      const rawUrl = typeof body?.url === 'string' ? body.url.trim() : ''
      if (!rawUrl) {
        return NextResponse.json({ error: 'Please enter an article URL.' }, { status: 400, headers: corsHeaders })
      }
      let parsedUrl: URL
      try {
        parsedUrl = new URL(rawUrl)
      } catch {
        return NextResponse.json({ error: 'That does not look like a valid URL.' }, { status: 400, headers: corsHeaders })
      }
      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        return NextResponse.json({ error: 'Only http(s) URLs are supported.' }, { status: 400, headers: corsHeaders })
      }

      try {
        const text = await fetchFromUrl(parsedUrl.toString())
        return NextResponse.json(
          {
            source_text: text,
            source_label: parsedUrl.hostname.replace(/^www\./, ''),
          },
          { headers: corsHeaders },
        )
      } catch (err) {
        return NextResponse.json(
          { error: err instanceof Error ? err.message : 'Failed to fetch the URL.' },
          { status: 502, headers: corsHeaders },
        )
      }
    }

    // mode === 'topic'
    const topic = typeof body?.topic === 'string' ? body.topic.trim() : ''
    if (topic.length < 3) {
      return NextResponse.json({ error: 'Please enter a topic or keyword (at least 3 characters).' }, { status: 400, headers: corsHeaders })
    }

    const prompt = `${TOPIC_RESEARCH_PROMPT}\n\n--- TOPIC TO RESEARCH ---\n${topic}`

    const aiRes = await callGeminiJson(apiKey, prompt, {
      tools: [{ google_search: {} }],
      timeoutMs: 45000,
      temperature: 0.3,
    })
    if (!aiRes.ok) {
      return NextResponse.json(
        { error: `Research API error (${aiRes.status}): ${aiRes.errorText.slice(0, 240)}` },
        { status: 502, headers: corsHeaders },
      )
    }

    try {
      const parsed = JSON.parse(extractJsonObject(aiRes.text)) as { title?: string; source_text?: string }
      const sourceText = (parsed.source_text ?? '').trim()
      if (sourceText.length < 200) {
        return NextResponse.json(
          { error: 'The research result was too short. Try a more specific topic.' },
          { status: 502, headers: corsHeaders },
        )
      }
      return NextResponse.json(
        { source_text: sourceText, source_label: parsed.title?.trim() || topic },
        { headers: corsHeaders },
      )
    } catch {
      return NextResponse.json(
        { error: 'The research AI returned invalid JSON. Please try again.' },
        { status: 502, headers: corsHeaders },
      )
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    return NextResponse.json(
      { error: `Research failed: ${message}` },
      { status: 500, headers: corsHeaders },
    )
  }
}
