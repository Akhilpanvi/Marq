'use client'
import { useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Sparkles, X } from 'lucide-react'
import { aiImportApply, aiImportPlan } from '@/app/actions/placement'
import { toast } from './toast'

type Diff = { field: string; from: string; to: string }
type Item = { key: string; company: string; newCompany: boolean; role: string; jobId?: string; action: 'create' | 'update' | 'same'; changes: Diff[]; set: Record<string, unknown>; similar?: { jobId: string; role: string; set: Record<string, unknown>; changes: Diff[] } }
/** dates as YYYY-MM-DD, lists joined, long text shortened */
const short = (v: unknown) => {
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) return v.slice(0, 10)
  const t = Array.isArray(v) ? v.join(', ') : String(v ?? '')
  return t.length > 70 ? `${t.slice(0, 70)}…` : t
}
const FIELD: Record<string, string> = { ctcText: 'Package', ctc: 'CTC (LPA)', deadline: 'Deadline', location: 'Location', skills: 'Skills', eligibility: 'Eligibility', process: 'Process', description: 'Description', link: 'Link', type: 'Type' }

/** Paste any text (email, JD, table of companies) → AI finds every company + drive → preview → one click creates / updates them. */
export function AiImport() {
  const router = useRouter()
  const ref = useRef<HTMLDialogElement>(null)
  const [text, setText] = useState('')
  const [items, setItems] = useState<Item[] | null>(null)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [instead, setInstead] = useState<Set<string>>(new Set()) // items staff chose to apply to the similar existing drive
  const [error, setError] = useState('')
  const [pending, start] = useTransition()
  const reset = () => { setItems(null); setPicked(new Set()); setInstead(new Set()); setError('') }
  /** what will actually be saved for an item: itself, or an update of the similar drive if staff ticked that */
  const final = (it: Item): Item => (instead.has(it.key) && it.similar ? { ...it, action: it.similar.changes.length ? 'update' : 'same', jobId: it.similar.jobId, role: it.similar.role, set: it.similar.set, changes: it.similar.changes, newCompany: false } : it)

  const read = () => start(async () => {
    setError('')
    const fd = new FormData(); fd.set('text', text)
    const r = await aiImportPlan(null, fd)
    if (r?.error) { setError(r.error); return }
    const list = (r!.data as { items: Item[] }).items
    setItems(list)
    setPicked(new Set(list.filter(i => i.action !== 'same').map(i => i.key)))
  })
  const save = () => start(async () => {
    const fd = new FormData(); fd.set('items', JSON.stringify(items!.filter(i => picked.has(i.key)).map(final)))
    const r = await aiImportApply(null, fd)
    if (r?.error) { setError(r.error); toast(r.error, 'error'); return }
    toast(r!.ok!)
    ref.current?.close(); setText(''); reset(); router.refresh()
  })
  const toggle = (k: string) => setPicked(p => { const n = new Set(p); n.has(k) ? n.delete(k) : n.add(k); return n })
  const badge = (it: Item) => it.action === 'same'
    ? <span className="rounded-full bg-zinc-500/15 px-2 py-0.5 text-xs text-muted">No change</span>
    : it.action === 'update' ? <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-semibold text-amber-700 dark:text-amber-300">Update</span>
    : <>{it.newCompany && <span className="rounded-full bg-indigo-500/15 px-2 py-0.5 text-xs font-semibold text-indigo-700 dark:text-indigo-300">New company</span>}<span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">New drive</span></>
  const n = { create: items?.map(final).filter(i => i.action === 'create' && picked.has(i.key)).length ?? 0, update: items?.map(final).filter(i => i.action === 'update' && picked.has(i.key)).length ?? 0 }

  return (
    <>
      <button type="button" className="btn-primary" onClick={() => { reset(); ref.current?.showModal() }}><Sparkles className="size-4" />Add / update with AI</button>
      <dialog ref={ref} aria-labelledby="ai-import-t" className="card m-auto w-[calc(100%-1rem)] max-w-3xl p-0 text-fg backdrop:backdrop-blur-[1px]" onClick={e => e.target === ref.current && !pending && ref.current.close()}>
        <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
          <h2 id="ai-import-t" className="flex items-center gap-2 font-semibold"><Sparkles className="size-4 text-accent" />Add / update drives with AI</h2>
          <button type="button" className="btn-ghost px-2" aria-label="Close" onClick={() => ref.current?.close()}><X className="size-4" /></button>
        </div>
        <div className="max-h-[70vh] space-y-4 overflow-y-auto p-5 text-left whitespace-normal">
          {!items ? (
            <>
              <p className="text-sm text-muted">Paste anything — a mail from a company, a job description, or a list / table of companies with roles, stipend and CTC. The AI finds every company and drive, matches them with MARQ, and shows you what it will <b className="text-fg">create</b> or <b className="text-fg">update</b>. Nothing changes until you press Save.</p>
              <textarea value={text} onChange={e => setText(e.target.value)} rows={10} maxLength={30000} className="input font-mono text-xs" aria-label="Text with companies and drives" placeholder={'e.g.\n1  Google   Associate Product Manager        19L to 21L\n   Student Researcher   80K to 1.2L   50L\n2  Amazon   SDE Intern   1.3L   44L to 48L'} />
              {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
              <div className="flex items-center gap-3">
                <button type="button" className="btn-primary" disabled={pending || text.trim().length < 15} onClick={read}><Sparkles className="size-4" />{pending ? 'Reading…' : 'Read with AI'}</button>
                {pending && <span className="text-xs text-muted">Usually 10–30 seconds for a long list.</span>}
              </div>
            </>
          ) : (
            <>
              <p className="text-sm text-muted">Untick anything you don’t want. Only what the text says is used — existing drives keep everything else.</p>
              <ul className="space-y-2" data-testid="ai-import-plan">
                {items.map(orig => { const it = final(orig); return (
                  <li key={it.key} className={`rounded-xl border p-3 ${picked.has(it.key) ? 'border-accent/50 bg-accent-soft/30' : 'border-line'}`}>
                    <div className="flex items-start gap-3">
                      <input type="checkbox" className="mt-1 size-4 shrink-0" checked={picked.has(it.key)} disabled={it.action === 'same'} onChange={() => toggle(it.key)} aria-label={`${it.company} — ${it.role}`} />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2"><b>{it.company}</b><span className="text-muted">·</span><span>{it.role}</span>{badge(it)}</span>
                        {it.action === 'update' && <span className="mt-1 block text-xs text-muted">{it.changes.map(c => <span key={c.field} className="mr-3 inline-block">{FIELD[c.field] ?? c.field}: <s>{c.from}</s> → <b className="text-fg">{c.to}</b></span>)}</span>}
                        {orig.similar && (
                          <span className="mt-1.5 flex flex-wrap items-center gap-2 rounded-lg bg-amber-500/10 px-2 py-1 text-xs" data-testid="ai-similar">
                            <span>Similar existing drive: <b>{orig.similar.role}</b>.</span>
                            <label className="flex items-center gap-1.5 font-medium"><input type="checkbox" className="size-3.5" checked={instead.has(it.key)} onChange={() => setInstead(p => { const n = new Set(p); n.has(it.key) ? n.delete(it.key) : n.add(it.key); return n })} />Update “{orig.similar.role}” instead</label>
                          </span>
                        )}
                        {it.action === 'create' && <span className="mt-1 block text-xs text-muted">{Object.entries(it.set).filter(([k]) => k !== 'type').map(([k, v]) => `${FIELD[k] ?? k}: ${short(v)}`).join(' · ') || 'Only the company and role were in the text.'}</span>}
                      </span>
                    </div>
                  </li>
                ) })}
              </ul>
              {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
            </>
          )}
        </div>
        {items && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-5 py-3">
            <button type="button" className="btn-ghost" disabled={pending} onClick={reset}>← Paste different text</button>
            <button type="button" className="btn-primary" disabled={pending || !(n.create + n.update)} onClick={save}>{pending ? 'Saving…' : `Save — ${n.create} new, ${n.update} update${n.update === 1 ? '' : 's'}`}</button>
          </div>
        )}
      </dialog>
    </>
  )
}
