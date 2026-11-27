import { handleUpdate, telegramEnabled, webhookSecret, type Update } from '@/lib/telegram'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

// POST /api/telegram — Telegram webhook. The update is handled before answering (Telegram waits up to a minute),
// so a failure is logged and shows up in Telegram's webhook info instead of vanishing.
export async function POST(req: Request) {
  if (!telegramEnabled() || req.headers.get('x-telegram-bot-api-secret-token') !== webhookSecret()) return new Response('Forbidden', { status: 403 })
  const update = (await req.json().catch(() => null)) as Update | null
  if (!update) return Response.json({ ok: true })
  try {
    await handleUpdate(update)
    return Response.json({ ok: true })
  } catch (e) {
    console.error('telegram update failed', e)
    // 200 so Telegram does not resend it forever; the reason is in the body and the logs
    return Response.json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 300) })
  }
}
