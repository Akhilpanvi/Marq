import { db } from '@/lib/db'
import { telegramEnabled } from '@/lib/telegram'
import { tick, type Slot } from '@/lib/telegram-digest'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

// Every 15 min (cron-job.org, and GitHub Actions as a spare): post the morning / evening / weekly / last-call messages
// in the Telegram group when they are due. Backup: Vercel's daily crons (vercel.json) call ?slot=morning|lastcall|evening
// to post that slot if it has not gone out yet today. Each post goes out once.
export async function GET(req: Request) {
  const auth = req.headers.get('authorization')
  const ok = [process.env.TELEGRAM_TICK_SECRET, process.env.CRON_SECRET].some(s => s && auth === `Bearer ${s}`)
  if (!ok) return new Response('Unauthorized', { status: 401 })
  if (!telegramEnabled()) return Response.json({ skipped: 'telegram not set up' })
  await db()
  const slot = new URL(req.url).searchParams.get('slot')
  return Response.json(await tick(undefined, ['morning', 'evening', 'lastcall'].includes(slot ?? '') ? (slot as Slot) : undefined))
}
