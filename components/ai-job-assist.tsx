'use client'
import { useRef, useState, useTransition } from 'react'
import { Sparkles } from 'lucide-react'
import { aiDraftJob } from '@/app/actions/placement'
import { toast } from './toast'

type Draft = { role: string; description: string; skills: string[]; eligibility: string; process: string; location: string; type: string; stipend: string; ctc: string; ctcLpa: number | null; deadline: string; notFound: string[]; model: string }
const LABEL: Record<string, string> = { role: 'Job role', description: 'Job description', skills: 'Skills', eligibility: 'Eligibility', process: 'Recruitment process', location: 'Location', type: 'Job type', ctcText: 'Package details', ctc: 'Package (LPA)', deadline: 'Deadline' }

/** Inside the job form: paste the job post (or use the link field) → AI fills the form as a draft to review. */
export function AiJobAssist() {
  const box = useRef<HTMLDivElement>(null)
  const [text, setText] = useState('')
  const [pending, start] = useTransition()
  const [used, setUsed] = useState(false) // kept in state: a DOM-only value is reset when this box re-renders
  const [report, setReport] = useState<{ filled: string[]; missing: string[]; error?: string } | null>(null)

  const run = () => start(async () => {
    const form = box.current?.closest('form')
    if (!form) return
    const get = (n: string) => (form.elements.namedItem(n) as HTMLInputElement | null)?.value ?? ''
    const fd = new FormData()
    for (const n of ['id', 'company', 'role', 'link']) fd.set(n, get(n))
    fd.set('aiText', text)
    const r = await aiDraftJob(null, fd)
    if (r?.error) { setReport({ filled: [], missing: [], error: r.error }); toast(r.error, 'error'); return }
    const d = r!.data as Draft
    const pkg = [d.stipend && `Stipend ${d.stipend}`, d.ctc && `CTC ${d.ctc}`].filter(Boolean).join(' · ')
    const values: Record<string, string> = {
      role: d.role, description: d.description, skills: d.skills.join(', '), eligibility: d.eligibility, process: d.process,
      location: d.location, type: d.type, ctcText: pkg, ctc: d.ctcLpa ? String(d.ctcLpa) : '', deadline: d.deadline,
    }
    const filled: string[] = []
    for (const [n, v] of Object.entries(values)) {
      const el = form.elements.namedItem(n) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null
      if (!el || !v) continue // nothing in the post → keep what is there
      el.value = v
      el.dataset.ai = '1' // highlighted until edited
      el.addEventListener('input', () => delete el.dataset.ai, { once: true })
      filled.push(LABEL[n] ?? n)
    }
    setUsed(true)
    setReport({ filled, missing: d.notFound.map(m => LABEL[m] ?? m) })
    toast(r!.ok ?? 'Filled')
  })

  return (
    <div ref={box} className="rounded-xl border border-accent/40 bg-accent-soft/50 p-3 sm:col-span-2" data-testid="ai-assist">
      <input type="hidden" name="aiUsed" value={used ? '1' : ''} readOnly />
      <p className="flex items-center gap-1.5 text-sm font-semibold text-accent"><Sparkles className="size-4" />Fill with AI</p>
      <p className="mt-0.5 text-xs text-muted">Paste the job description below — or leave it empty to read the <b>Application link</b>. The AI only copies facts from the post and leaves the rest blank. Check everything before saving.</p>
      <textarea value={text} onChange={e => setText(e.target.value)} rows={3} maxLength={30000} placeholder="Paste the job post / JD here (optional if the link is filled)…" className="input mt-2" aria-label="Job description for AI" />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" className="btn-outline" disabled={pending} onClick={run}><Sparkles className="size-4" />{pending ? 'Reading the post…' : 'Fill with AI'}</button>
        {pending && <span className="text-xs text-muted">This usually takes 5–20 seconds.</span>}
      </div>
      {report && !report.error && (
        <p className="mt-2 text-xs" role="status">
          <b className="text-emerald-700 dark:text-emerald-300">Filled:</b> {report.filled.join(', ') || 'nothing new'}
          {report.missing.length > 0 && <> · <b className="text-amber-700 dark:text-amber-300">Not in the post (left blank):</b> {report.missing.join(', ')}</>}
          . Highlighted fields came from AI — check them before saving.
        </p>
      )}
      {report?.error && <p className="mt-2 text-xs text-red-600" role="alert">{report.error}</p>}
    </div>
  )
}
