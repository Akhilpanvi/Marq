import 'server-only'
import type { Types } from 'mongoose'
import { audit } from './auth'
import { notifyStudents } from './notify'
import { JOB_TYPES, type FoundDrive } from './job-ai'
import { Company, Job, Student } from '@/models'

/* ───────────── AI import: compare found drives with MARQ, then save ─────────────
   Used by the Jobs page "AI import" and by the Telegram bot, so both follow exactly the same matching rules. */

const OID = /^[a-f0-9]{24}$/i
const coKey = (n: string) => n.toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\b(careers?|carrers?|jobs|hiring|pvt|private|ltd|limited|inc|llc|llp|corp|corporation|technologies|technology|group|india)\b/g, ' ').replace(/careers?$|carrers?$/, '').replace(/\s+/g, '')
const roleWords = (r: string) => new Set(r.toLowerCase().replace(/[^a-z0-9+]+/g, ' ').split(' ').filter(w => w && !['the', 'a', 'an', 'and', 'of', '-'].includes(w)))
const roleKey = (r: string) => r.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
/** Same drive only when the role is the same (case, spaces and punctuation ignored): "SDE", "SDE I Intern" and "SDE II" are different drives. */
const sameRole = (a: string, b: string) => roleKey(a) === roleKey(b)
/** Close but not the same (one contains the other, or most words shared) — offered to staff as "update that instead?", never applied on its own. */
function similarRole(a: string, b: string) {
  const x = roleKey(a), y = roleKey(b)
  if (x.includes(y) || y.includes(x)) return true
  const A = roleWords(a), B = roleWords(b), both = [...A].filter(w => B.has(w)).length
  return both / Math.min(A.size, B.size) >= 0.75
}
export type Diff = { field: string; from: string; to: string }
export type PlanItem = {
  key: string; company: string; companyId?: string; newCompany: boolean; role: string; jobId?: string; action: 'create' | 'update' | 'same'
  set: Record<string, unknown>; changes: Diff[]
  similar?: { jobId: string; role: string; set: Record<string, unknown>; changes: Diff[] } // a close existing drive staff may choose to update instead
}
const show = (v: unknown) => (v == null || v === '' ? '—' : v instanceof Date ? v.toISOString().slice(0, 10) : Array.isArray(v) ? v.join(', ') : String(v))

/** Compare what the AI found with MARQ. Nothing is saved. */
export async function planDrives(found: FoundDrive[]): Promise<PlanItem[]> {
  const companies = await Company.find().select('name').lean()
  const jobs = await Job.find({ status: { $in: ['open', 'closed', 'draft'] } }).lean()
  return found.map((d, i) => {
    const co = companies.find(c => coKey(c.name) === coKey(d.company)) ?? companies.find(c => coKey(c.name).length >= 3 && (coKey(d.company).startsWith(coKey(c.name)) || coKey(c.name).startsWith(coKey(d.company))))
    const job = co ? jobs.find(j => String(j.company) === String(co._id) && sameRole(j.role, d.role)) : undefined
    const near = !job && co ? jobs.find(j => String(j.company) === String(co._id) && similarRole(j.role, d.role)) : undefined
    // a package without an amount ("Paid internship", "as per norms") is treated as not given
    const amt = (v: string) => (/\d/.test(v) ? v : '')
    const pkg = [amt(d.stipend) && `Stipend ${d.stipend}`, amt(d.ctc) && `CTC ${d.ctc}`].filter(Boolean).join(' · ')
    // only what the text actually says; an existing drive keeps everything the text doesn't mention
    const fields: Record<string, unknown> = { ctcText: pkg, ctc: d.ctcLpa ?? undefined, deadline: d.deadline ? new Date(`${d.deadline}T23:59:00+05:30`) : undefined, location: d.location, skills: d.skills.length ? d.skills : undefined, eligibility: d.eligibility, process: d.process, description: d.description, link: d.link }
    const given = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== ''))
    const diff = (j: Record<string, unknown>) => {
      const changes = Object.entries(given).filter(([k, v]) => show(j[k]) !== show(v)).map(([k, v]) => ({ field: k, from: show(j[k]), to: show(v) }))
      return { changes, set: Object.fromEntries(changes.map(c => [c.field, given[c.field]])) }
    }
    if (!job) return {
      key: String(i), company: co?.name ?? d.company, companyId: co ? String(co._id) : undefined, newCompany: !co, role: d.role, action: 'create' as const, set: { ...given, type: d.type || 'Full-time' }, changes: [],
      ...(near ? { similar: { jobId: String(near._id), role: near.role, ...diff(near as Record<string, unknown>) } } : {}),
    }
    const { changes, set } = diff(job as Record<string, unknown>)
    return { key: String(i), company: co!.name, companyId: String(co!._id), newCompany: false, role: job.role, jobId: String(job._id), action: changes.length ? 'update' as const : 'same' as const, set, changes }
  })
}

const clean = (set: Record<string, unknown>) => {
  const o: Record<string, unknown> = {}
  const t = (k: string, max: number) => { if (typeof set[k] === 'string' && set[k]) o[k] = (set[k] as string).trim().slice(0, max) }
  t('ctcText', 120); t('location', 160); t('eligibility', 2000); t('process', 2000); t('description', 5000)
  if (typeof set.link === 'string' && /^https?:\/\//.test(set.link)) o.link = set.link.slice(0, 500)
  if (typeof set.ctc === 'number' && set.ctc > 0 && set.ctc < 500) o.ctc = set.ctc
  if (set.deadline && !isNaN(+new Date(set.deadline as string))) o.deadline = new Date(set.deadline as string)
  if (Array.isArray(set.skills)) o.skills = (set.skills as unknown[]).map(String).map(x => x.trim().slice(0, 40)).filter(Boolean).slice(0, 15)
  if (typeof set.type === 'string' && (JOB_TYPES as readonly string[]).includes(set.type)) o.type = set.type
  return o
}

type Actor = { _id?: Types.ObjectId; name: string }

/** Save the plan: new companies, new drives (published) and updates to existing drives; students are notified of new drives. */
export async function applyDrives(me: Actor, items: PlanItem[], via: string) {
  const who = me as { _id: Types.ObjectId; name: string }
  let companies = 0, created = 0, updated = 0
  const newDrives: string[] = []
  for (const it of items.slice(0, 60)) {
    if (it.action === 'same') continue
    if (it.action === 'update' && it.jobId && OID.test(it.jobId)) {
      const before = await Job.findById(it.jobId).lean()
      if (!before) continue
      const set = clean(it.set)
      if (!Object.keys(set).length) continue
      await Job.updateOne({ _id: before._id }, { $set: set, $unset: { aiFields: 1 } })
      await audit(who, 'jobs', 'job.update', before._id, before, { ...set, aiImport: via })
      updated++
    } else if (it.action === 'create') {
      const name = String(it.company ?? '').trim().slice(0, 120), role = String(it.role ?? '').trim().slice(0, 120)
      if (!name || !role) continue
      let co = it.companyId && OID.test(it.companyId) ? await Company.findById(it.companyId).lean() : await Company.findOne({ name }).lean()
      if (!co) { co = (await Company.create({ name })).toObject(); companies++; await audit(who, 'companies', 'company.create', co._id, undefined, { name, aiImport: via }) }
      if (await Job.exists({ company: co._id, role })) continue // saved twice? never duplicate
      const job = await Job.create({ company: co._id, role, status: 'open', skills: [], ...clean(it.set) })
      await audit(who, 'jobs', 'job.create', job._id, undefined, { company: name, role, aiImport: via })
      newDrives.push(`${name} — ${role}`)
      created++
    }
  }
  if (newDrives.length) {
    const students = await Student.find({ status: 'active' }).distinct('_id')
    await notifyStudents(students, { title: newDrives.length === 1 ? `New opportunity: ${newDrives[0]}` : `${newDrives.length} new opportunities on MARQ`, body: newDrives.slice(0, 6).join(' · ') + (newDrives.length > 6 ? ' …' : '') + ' — set your status on each.', link: '/me/jobs' })
  }
  return { created, updated, companies, newDrives }
}
