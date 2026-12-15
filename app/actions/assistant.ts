'use server'
import { revalidatePath } from 'next/cache'
import { guard, rateLimit } from '@/lib/auth'
import { aiEnabled } from '@/lib/ai'
import { askAssistant, runProposal, type Turn } from '@/lib/admin-assistant'
import { attempt, Invalid, str, type State } from '@/lib/form'

/** Staff chat: read the request and return proposals (nothing is changed). */
export async function assistantAsk(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const me = await guard('applications.edit')
    if (!aiEnabled()) throw new Invalid('AI is not set up on this server.')
    if (!(await rateLimit(`assistant:${me._id}`, 40, 600))) throw new Invalid('Too many requests — try again in a few minutes.')
    const text = str(fd, 'text', 1000)
    if (!text) throw new Invalid('Type what you need.')
    let history: Turn[] = []
    try { history = (JSON.parse(str(fd, 'history', 8000) || '[]') as Turn[]).filter(t => (t.role === 'user' || t.role === 'assistant') && typeof t.text === 'string') } catch { history = [] }
    const r = await askAssistant(me, text, history)
    return { ok: r.reply, data: r.proposals }
  })
}

/** Staff tapped "Do it" on a proposal. */
export async function assistantRun(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const me = await guard('applications.edit')
    const ok = await runProposal(me, str(fd, 'token', 4000))
    for (const p of ['/applications', '/me/jobs', '/me/applications', '/placement']) revalidatePath(p)
    return { ok }
  })
}
