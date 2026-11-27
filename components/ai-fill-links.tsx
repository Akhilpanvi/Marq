'use client'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Sparkles } from 'lucide-react'
import { aiFillFromLinks } from '@/app/actions/placement'
import { toast } from './toast'

/** Bulk: fill the empty fields of drives from their official job pages, in short batches with progress. */
export function AiFillLinks({ count }: { count: number }) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [progress, setProgress] = useState('')
  if (!count) return null
  const run = () => {
    if (!confirm(`Let AI read the job pages of ${count} drive${count === 1 ? '' : 's'} and fill only their EMPTY fields (description, skills, eligibility, process…)? Filled drives are marked “AI-filled — review”.`)) return
    start(async () => {
      let filled = 0
      const failed: string[] = []
      for (let i = 0; i < 30; i++) {
        const r = await aiFillFromLinks(null, new FormData())
        if (r?.error) { toast(r.error, 'error'); break }
        const d = r!.data as { filled: number; failed: string[]; remaining: number }
        filled += d.filled; failed.push(...d.failed)
        setProgress(`Filled ${filled} of ${count}…`)
        if (!d.remaining || (!d.filled && !d.failed.length)) break
      }
      setProgress('')
      toast(`AI filled ${filled} drive${filled === 1 ? '' : 's'} — check the ones marked “AI-filled”.${failed.length ? ` ${failed.length} couldn’t be read (paste their JD in Edit): ${failed.slice(0, 3).join('; ')}` : ''}`, failed.length && !filled ? 'error' : 'ok')
      router.refresh()
    })
  }
  return <button type="button" className="btn-outline" disabled={pending} onClick={run}><Sparkles className="size-4" />{pending ? progress || 'Reading job pages…' : `Fill ${count} drive${count === 1 ? '' : 's'} from links (AI)`}</button>
}
