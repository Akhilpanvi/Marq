import { db } from '@/lib/db'
import { telegramEnabled } from '@/lib/telegram'
import { tick } from '@/lib/telegram-digest'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

// Every ~15 min (GitHub Actions, .github/workflows/telegram-tick.yml): post the morning / evening / weekly / last-call
// messages in the Telegram group when they are due. Each post goes out once.
export async function GET(req: Request) {
  const auth = req.headers.get('authorization')
  const ok = [process.env.TELEGRAM_TICK_SECRET, process.env.CRON_SECRET].some(s => s && auth === `Bearer ${s}`)
  if (!ok) return new Response('Unauthorized', { status: 401 })
  if (!telegramEnabled()) return Response.json({ skipped: 'telegram not set up' })
  await db()
  return Response.json(await tick())
}
