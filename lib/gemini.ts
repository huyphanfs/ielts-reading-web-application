export const RETRYABLE_STATUSES = new Set([404, 408, 429, 500, 502, 503, 504])

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export type GeminiResult =
  | { ok: true; text: string; modelUsed: string }
  | { ok: false; status: number; errorText: string }

export type GeminiOptions = {
  systemInstruction?: string
  temperature?: number
  maxOutputTokens?: number
  tools?: Array<Record<string, unknown>>
  timeoutMs?: number
  totalBudgetMs?: number
  preferredModels?: string[]
  retryRounds?: number
}

export function getGeminiApiKeys(): string[] {
  const multi = process.env.GEMINI_API_KEYS?.split(',')
    .map((k) => k.trim())
    .filter(Boolean)
  if (multi && multi.length > 0) return multi

  const single = process.env.GEMINI_API_KEY?.trim()
  return single ? [single] : []
}

export async function callGeminiJson(
  apiKeyOrKeys: string | string[],
  prompt: string,
  options: GeminiOptions = {},
): Promise<GeminiResult> {
  const apiKeys = Array.isArray(apiKeyOrKeys)
    ? apiKeyOrKeys.filter(Boolean)
    : [apiKeyOrKeys].filter(Boolean)

  if (apiKeys.length === 0) {
    return { ok: false, status: 500, errorText: 'Missing GEMINI_API_KEY' }
  }

  const configuredModel = process.env.GEMINI_MODEL?.trim()
  const defaultOrder = options.preferredModels?.length
    ? options.preferredModels
    : ['gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.0-flash']

  const models =
    !options.preferredModels?.length && configuredModel
      ? [configuredModel, ...defaultOrder.filter((m) => m !== configuredModel)]
      : defaultOrder

  const retryRounds = options.retryRounds ?? 1
  const perAttemptTimeout = options.timeoutMs ?? 20000
  const totalBudgetMs = options.totalBudgetMs ?? 45000
  const deadline = Date.now() + totalBudgetMs

  let lastStatus = 502
  let lastErrorText = ''

  for (let round = 0; round < retryRounds; round++) {
    if (Date.now() >= deadline) break
    if (round > 0) {
      await sleep(300 * round)
    }

    for (const model of models) {
      for (const apiKey of apiKeys) {
        const remaining = deadline - Date.now()
        if (remaining < 2000) {
          return {
            ok: false,
            status: 504,
            errorText: lastErrorText || 'Hết thời gian chờ (timeout budget exceeded).',
          }
        }

        const attemptTimeout = Math.min(perAttemptTimeout, remaining)
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`

        const generationConfig: Record<string, unknown> = {
          responseMimeType: 'application/json',
          temperature: options.temperature ?? 0,
        }
        if (options.maxOutputTokens) {
          generationConfig.maxOutputTokens = options.maxOutputTokens
        }
        if (model.startsWith('gemini-2.5')) {
          generationConfig.thinkingConfig = { thinkingBudget: 0 }
        }

        const payload: Record<string, unknown> = {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig,
        }
        if (options.systemInstruction) {
          payload.systemInstruction = {
            parts: [{ text: options.systemInstruction }],
          }
        }
        if (options.tools) {
          payload.tools = options.tools
        }

        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(attemptTimeout),
          })

          if (response.ok) {
            const data = await response.json()
            const text = data?.candidates?.[0]?.content?.parts?.[0]?.text
            if (text) return { ok: true, text, modelUsed: model }
            lastStatus = 502
            lastErrorText = 'Gemini returned no content.'
          } else {
            lastStatus = response.status
            lastErrorText = await response.text()
            if (!RETRYABLE_STATUSES.has(response.status)) {
              return { ok: false, status: lastStatus, errorText: lastErrorText }
            }
          }
        } catch (err) {
          lastStatus = 504
          lastErrorText = err instanceof Error ? err.message : 'Gemini request timeout'
        }
      }
    }
  }

  return { ok: false, status: lastStatus, errorText: lastErrorText }
}

export function stripMarkdownFences(text: string): string {
  return text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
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
