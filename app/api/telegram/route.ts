import { after } from 'next/server'
import { handleUpdate, telegramEnabled, webhookSecret, type Update } from '@/lib/telegram'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

// POST /api/telegram — Telegram webhook. Answer at once; read the post with AI after the response.
export async function POST(req: Request) {
  if (!telegramEnabled() || req.headers.get('x-telegram-bot-api-secret-token') !== webhookSecret()) return new Response('Forbidden', { status: 403 })
  const update = (await req.json().catch(() => null)) as Update | null
  if (update) after(() => handleUpdate(update).catch(e => console.error('telegram update failed', e)))
  return Response.json({ ok: true })
}
