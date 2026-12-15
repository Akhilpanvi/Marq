import 'server-only'

/* ───────────── Gemini (Interactions API) ─────────────
   Plain REST, no SDK. The key lives only in the GEMINI_API_KEY environment variable (never in code or the database).
   Models are tried in order: a busy (503/429), missing (404) or slow model falls through to the next one.
   Each model has its own free-tier daily limit (gemini-3-flash-preview: only 20 a day), so the backups are the
   lite models that answer in ~10 s; 3.5/3.6/3.8-flash are left out because they hang on this key (checked Dec 2026). */

const BASE = () => (process.env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com').replace(/\/$/, '')
export const aiEnabled = () => !!process.env.GEMINI_API_KEY
const MODELS = () => (process.env.GEMINI_MODELS ?? 'gemini-3-flash-preview,gemini-3.5-flash-lite,gemini-flash-lite-latest,gemini-3.1-flash-lite,gemini-3.7-flash,gemini-flash-latest').split(',').map(m => m.trim()).filter(Boolean)

export class AiError extends Error {}

type Step = { type?: string; content?: { type?: string; text?: string }[] }

/** Ask for JSON that matches `schema`. Returns the parsed object and the model that answered. */
export async function aiJson<T>(input: string, schema: Record<string, unknown>, { budgetMs = 50_000, perTryMs = 25_000 } = {}): Promise<{ data: T; model: string }> {
  const key = process.env.GEMINI_API_KEY
  if (!key) throw new AiError('AI is not set up on this server (GEMINI_API_KEY is missing).')
  const t0 = Date.now()
  let last = 'No AI model answered.'
  for (const model of MODELS()) {
    const left = budgetMs - (Date.now() - t0)
    if (left < 4_000) break
    try {
      const res = await fetch(`${BASE()}/v1beta/interactions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key, 'api-revision': '2026-05-20' },
        body: JSON.stringify({ model, input, response_format: { type: 'text', mime_type: 'application/json', schema } }),
        signal: AbortSignal.timeout(Math.min(perTryMs, left)),
      })
      if (res.status === 503 || res.status === 429 || res.status === 404 || res.status >= 500) { last = `${model} is busy or unavailable (${res.status}).`; continue }
      const body = await res.json().catch(() => null)
      if (!res.ok) throw new AiError(body?.error?.message ? `AI request failed: ${body.error.message}` : `AI request failed (${res.status}).`)
      const text = ((body?.steps ?? []) as Step[]).filter(s => s.type === 'model_output').flatMap(s => s.content ?? []).filter(c => c.type === 'text').map(c => c.text ?? '').join('').trim()
      if (!text) { last = `${model} returned an empty answer.`; continue }
      try { return { data: JSON.parse(text) as T, model } } catch { last = `${model} returned malformed JSON.`; continue }
    } catch (e) {
      if (e instanceof AiError) throw e
      last = (e as Error)?.name === 'TimeoutError' ? `${model} took too long.` : `${model}: ${(e as Error)?.message ?? 'network error'}`
    }
  }
  throw new AiError(`The AI service is busy right now — please try again in a minute. (${last})`)
}
