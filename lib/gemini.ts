export const RETRYABLE_STATUSES = new Set([404, 408, 429, 500, 502, 503, 504])

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export type GeminiResult =
  | { ok: true; text: string }
  | { ok: false; status: number; errorText: string }

export type GeminiOptions = {
  temperature?: number
  maxOutputTokens?: number
  tools?: Array<Record<string, unknown>>
  timeoutMs?: number
}

export async function callGeminiJson(apiKey: string, prompt: string, options: GeminiOptions = {}): Promise<GeminiResult> {
  const configuredModel = process.env.GEMINI_MODEL?.trim()
  const primaryModel = configuredModel || 'gemini-2.5-flash'
  const fallbackModels = [
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-3-flash-preview',
  ].filter((model) => model !== primaryModel)

  const attempts: Array<{ model: string; delayBeforeMs: number }> = [
    { model: primaryModel, delayBeforeMs: 0 },
    { model: primaryModel, delayBeforeMs: 1200 },
    ...fallbackModels.map((model) => ({ model, delayBeforeMs: 400 })),
  ]

  let lastStatus = 502
  let lastErrorText = ''

  for (const attempt of attempts) {
    if (attempt.delayBeforeMs > 0) {
      await sleep(attempt.delayBeforeMs)
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${attempt.model}:generateContent`
    const generationConfig: Record<string, unknown> = {
      responseMimeType: 'application/json',
      temperature: options.temperature ?? 0.1,
    }
    if (options.maxOutputTokens) {
      generationConfig.maxOutputTokens = options.maxOutputTokens
    }
    if (attempt.model.startsWith('gemini-2.5')) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 }
    }

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig,
          ...(options.tools ? { tools: options.tools } : {}),
        }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 25000),
      })

      if (response.ok) {
        const data = await response.json()
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text
        if (text) return { ok: true, text }
        lastStatus = 502
        lastErrorText = 'Gemini returned no content.'
      } else {
        lastStatus = response.status
        lastErrorText = await response.text()
        if (!RETRYABLE_STATUSES.has(response.status)) break
      }
    } catch (err) {
      lastStatus = 504
      lastErrorText = err instanceof Error ? err.message : 'Gemini request timeout'
    }
  }

  return { ok: false, status: lastStatus, errorText: lastErrorText }
}

export function stripMarkdownFences(text: string): string {
  return text
    .replace(/^```(?:json)?\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .trim()
}

export function extractJsonObject(text: string): string {
  const cleaned = stripMarkdownFences(text)
  try {
    JSON.parse(cleaned)
    return cleaned
  } catch {
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start !== -1 && end > start) return cleaned.slice(start, end + 1)
    return cleaned
  }
}
