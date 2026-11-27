'use client'
import { useRef, useState } from 'react'
import { FileSpreadsheet, X } from 'lucide-react'

type Opt = { id: string; label: string; archived: boolean; when: string }

/** Pick the companies (all, active only, or any ticked) and download the colour-coded drive analytics workbook. */
export function DriveAnalyticsDownload({ options }: { options: Opt[] }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [picked, setPicked] = useState<string[]>(() => options.filter(o => !o.archived).map(o => o.id))
  const all = picked.length === options.length
  const href = `/api/drive-analytics?drives=${all ? 'all' : encodeURIComponent(picked.join(','))}`
  const toggle = (id: string) => setPicked(p => (p.includes(id) ? p.filter(x => x !== id) : [...p, id]))
  const group = (archived: boolean) => options.filter(o => o.archived === archived)
  const list = (title: string, xs: Opt[]) => xs.length > 0 && (
    <div>
      <p className="mb-1 text-xs font-semibold tracking-wide text-muted uppercase">{title}</p>
      <div className="grid gap-1 sm:grid-cols-2">
        {xs.map(o => (
          <label key={o.id} className="flex min-h-10 cursor-pointer items-center gap-2 rounded-lg px-2 text-sm hover:bg-subtle">
            <input type="checkbox" checked={picked.includes(o.id)} onChange={() => toggle(o.id)} className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate" title={o.label}>{o.label}</span>
          </label>
        ))}
      </div>
    </div>
  )
  return (
    <>
      <button type="button" className="btn-primary" onClick={() => ref.current?.showModal()}><FileSpreadsheet className="size-4" />Drive analytics (Excel)</button>
      <dialog ref={ref} className="card m-auto w-[calc(100%-2rem)] max-w-2xl p-0 text-fg backdrop:backdrop-blur-[1px]" onClick={e => e.target === ref.current && ref.current.close()}>
        <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
          <h2 className="font-semibold">Drive analytics — choose companies</h2>
          <button type="button" className="btn-ghost px-2" aria-label="Close" onClick={() => ref.current?.close()}><X className="size-4" /></button>
        </div>
        <div className="max-h-[65vh] space-y-4 overflow-y-auto p-5 text-left whitespace-normal">
          <p className="text-sm text-muted">The Excel has a <b className="text-fg">Final analytics</b> sheet (all chosen companies side by side), a <b className="text-fg">Students × drives</b> sheet and <b className="text-fg">one sheet per company</b> — all colour-coded.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-outline py-1.5 text-xs" onClick={() => setPicked(options.map(o => o.id))}>Select all ({options.length})</button>
            <button type="button" className="btn-outline py-1.5 text-xs" onClick={() => setPicked(group(false).map(o => o.id))}>Active only ({group(false).length})</button>
            <button type="button" className="btn-ghost py-1.5 text-xs" onClick={() => setPicked([])}>Clear</button>
          </div>
          {list('Active drives', group(false))}
          {list('Archived drives', group(true))}
          {!options.length && <p className="text-sm text-muted">No drives yet.</p>}
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-line px-5 py-3">
          <span className="text-sm text-muted">{picked.length} of {options.length} selected</span>
          <a href={href} className={`btn-primary ${picked.length ? '' : 'pointer-events-none opacity-50'}`} aria-disabled={!picked.length} onClick={() => setTimeout(() => ref.current?.close(), 300)}><FileSpreadsheet className="size-4" />Download Excel</a>
        </div>
      </dialog>
    </>
  )
}
