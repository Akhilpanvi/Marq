'use client'
import { useEffect, useRef, useState, useTransition } from 'react'
import { Send, Sparkles } from 'lucide-react'
import { assistantAsk, assistantRun } from '@/app/actions/assistant'

type Proposal = { token: string; title: string; detail: string; state?: 'done' | 'skipped' | 'error'; result?: string }
type Msg = { role: 'user' | 'assistant'; text: string; proposals?: Proposal[] }

const EXAMPLES = ['Unlock Krishna’s NCR status', 'Show 2300031234’s drive statuses', 'Mark 2300031234 as in the HR round for Nvidia']

export function AssistantChat() {
  const [msgs, setMsgs] = useState<Msg[]>([{ role: 'assistant', text: 'Hi! Tell me a small job in plain words — unlock a student’s drive status, change a status, or show a student’s statuses. I’ll show you exactly what will change before anything happens.' }])
  const [text, setText] = useState('')
  const [pending, start] = useTransition()
  const [busy, setBusy] = useState('')
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => end.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }), [msgs, pending])

  const ask = (t: string) => {
    const q = t.trim()
    if (!q || pending) return
    const history = msgs.slice(1).map(m => ({ role: m.role, text: m.text }))
    setMsgs(m => [...m, { role: 'user', text: q }])
    setText('')
    start(async () => {
      const fd = new FormData()
      fd.set('text', q)
      fd.set('history', JSON.stringify(history))
      const r = await assistantAsk(null, fd)
      setMsgs(m => [...m, r?.error ? { role: 'assistant', text: `⚠️ ${r.error}` } : { role: 'assistant', text: r?.ok ?? '', proposals: (r?.data as Proposal[] | undefined) ?? [] }])
    })
  }
  const setP = (token: string, patch: Partial<Proposal>) => setMsgs(m => m.map(x => ({ ...x, proposals: x.proposals?.map(p => (p.token === token ? { ...p, ...patch } : p)) })))
  const run = async (p: Proposal) => {
    setBusy(p.token)
    const fd = new FormData()
    fd.set('token', p.token)
    const r = await assistantRun(null, fd)
    setBusy('')
    setP(p.token, r?.error ? { state: 'error', result: r.error } : { state: 'done', result: r?.ok })
  }

  return (
    <div className="card flex h-[calc(100dvh-12rem)] min-h-[28rem] flex-col p-0">
      <div className="flex-1 space-y-3 overflow-y-auto p-4" aria-live="polite">
        {msgs.map((m, i) => (
          <div key={i} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
            <div className={`max-w-[85%] space-y-2 rounded-2xl px-3.5 py-2.5 text-sm ${m.role === 'user' ? 'bg-accent text-white' : 'border border-line bg-subtle/60'}`}>
              {m.text && <p className="whitespace-pre-line">{m.text}</p>}
              {m.proposals?.map(p => (
                <div key={p.token} className="rounded-xl border border-line bg-bg p-3" data-testid="assistant-proposal">
                  <p className="font-semibold">{p.title}</p>
                  <p className="mt-1 whitespace-pre-line text-xs text-muted">{p.detail}</p>
                  {p.state ? (
                    <p className={`mt-2 text-xs font-medium ${p.state === 'error' ? 'text-red-600 dark:text-red-400' : p.state === 'done' ? 'text-emerald-700 dark:text-emerald-400' : 'text-muted'}`}>{p.state === 'skipped' ? 'Skipped.' : p.result}</p>
                  ) : (
                    <div className="mt-2 flex gap-2">
                      <button type="button" className="btn-primary min-h-9 py-1 text-xs" disabled={!!busy} onClick={() => run(p)}>{busy === p.token ? 'Working…' : 'Do it'}</button>
                      <button type="button" className="btn-outline min-h-9 py-1 text-xs" disabled={!!busy} onClick={() => setP(p.token, { state: 'skipped' })}>Skip</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        ))}
        {pending && <p className="flex items-center gap-1.5 text-sm text-muted"><Sparkles className="size-4 animate-pulse" aria-hidden /> Thinking…</p>}
        <div ref={end} />
      </div>
      {msgs.length === 1 && (
        <div className="flex flex-wrap gap-2 px-4 pb-2">
          {EXAMPLES.map(e => <button key={e} type="button" className="rounded-full border border-line px-3 py-1 text-xs hover:bg-subtle" onClick={() => setText(e)}>{e}</button>)}
        </div>
      )}
      <form className="flex gap-2 border-t border-line p-3" onSubmit={e => { e.preventDefault(); ask(text) }}>
        <input value={text} onChange={e => setText(e.target.value)} maxLength={1000} placeholder="e.g. Unlock Krishna’s NCR status" aria-label="Message the MARQ Assistant" className="input min-h-11 flex-1" />
        <button className="btn-primary min-h-11 px-3" disabled={pending || !text.trim()} aria-label="Send"><Send className="size-4" /></button>
      </form>
    </div>
  )
}
