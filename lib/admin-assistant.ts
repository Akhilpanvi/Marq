import 'server-only'
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Types } from 'mongoose'
import { aiJson } from './ai'
import { assertStudentAccess, audit, can, studentScope, type Me } from './auth'
import { Invalid } from './form'
import { notifyStudents } from './notify'
import { APP_STATUSES, appKey, driveChoice, driveLocked, EDIT_MINUTES, movesForward } from './placement'
import { Application, Company, Job, Student } from '@/models'

/* ───────────── MARQ Assistant (staff) ─────────────
   Staff type small jobs in plain words ("unlock Krishna's NCR status", "mark 2300031234 as in the HR round for Nvidia").
   The AI only turns the words into tasks. MARQ then finds the real student and drive and shows a proposal;
   nothing changes until the staff member taps "Do it". Each proposal is signed (user + 15-minute expiry),
   permissions and student access are checked again when it runs, and every change is audited. */

export type Proposal = { token: string; title: string; detail: string }
export type Turn = { role: 'user' | 'assistant'; text: string }
type Task = { kind: 'reopen' | 'set_status' | 'show_student' | 'none'; student: string; company: string; status: string; note: string }
type Plan = { k: 'reopen'; a: string } | { k: 'set'; s: string; a?: string; j?: string; st: string; n?: string }

const SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string', description: 'Short, friendly answer to the staff member (1–2 sentences).' },
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['reopen', 'set_status', 'show_student', 'none'] },
          student: { type: 'string', description: 'Registration number or name exactly as the staff member wrote it (or as named earlier in the chat)' },
          company: { type: 'string', description: 'Company name as written, or "" for all' },
          status: { type: 'string', enum: [...APP_STATUSES, ''] },
          note: { type: 'string', description: 'Optional remark to save with a status change' },
        },
        required: ['kind', 'student', 'company', 'status', 'note'],
      },
    },
  },
  required: ['reply', 'tasks'],
}

const HELP = 'I can unlock a student’s drive status for 10 minutes, change a student’s status for a drive, or show a student’s drive statuses.'
const PROMPT = (history: Turn[], text: string) => `You are the MARQ Assistant for the placement staff of a university programme. Turn the staff member's request into tasks.
Tasks you can do (nothing else):
- reopen: let a student change their locked drive status freely again ("unlock", "reopen", "let him edit", "he can't update").
- set_status: change a student's status for a company drive. Pick the closest status from the list. Plain words:
  applied/no reply → "Applied - No Response"; wrote the test/online exam → "Written Test Completed"; failed the test → "Written Test Rejected";
  technical round/TR → "Technical Interview Scheduled"; rejected in TR → "Technical Round Rejected"; HR round/cleared TR → "HR Interview Completed";
  rejected in HR → "HR Rejected"; selected/offer → "Offered"; accepted → "Accepted"; declined → "Declined"; did not apply → "Not Applied".
- show_student: show a student's drive statuses ("what is Krishna's status", "show 2300031234").
Rules: one task per student + company. Use names and numbers exactly as written; use earlier chat turns to resolve "him/her/that student".
Never invent a student, company or status. If the request is unclear or not one of these, return no tasks and ask a short question, or say: ${HELP}
The reply must not claim anything was done — the staff member still confirms each change.

CHAT SO FAR:
${history.slice(-6).map(t => `${t.role === 'user' ? 'Staff' : 'Assistant'}: ${t.text.slice(0, 500)}`).join('\n') || '(none)'}

STAFF: """${text.slice(0, 1000)}"""`

const rx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const KEY = () => process.env.SESSION_SECRET ?? ''
function sign(me: Me, p: Plan) {
  const body = Buffer.from(JSON.stringify({ ...p, u: String(me._id), x: Date.now() + 15 * 60_000 })).toString('base64url')
  return `${body}.${createHmac('sha256', KEY()).update(`assistant:${body}`).digest('base64url')}`
}
function verify(me: Me, token: string): Plan {
  const [body, mac] = token.split('.')
  const good = body && mac ? createHmac('sha256', KEY()).update(`assistant:${body}`).digest('base64url') : ''
  if (!good || good.length !== mac.length || !timingSafeEqual(Buffer.from(good), Buffer.from(mac))) throw new Invalid('That action is not valid any more. Ask again.')
  const p = JSON.parse(Buffer.from(body, 'base64url').toString()) as Plan & { u: string; x: number }
  if (p.u !== String(me._id) || p.x < Date.now()) throw new Invalid('That action has expired. Ask again.')
  return p
}

async function findStudents(me: Me, q: string) {
  const t = q.trim()
  if (!t) return []
  const words = t.split(/\s+/).filter(w => w.length > 1).slice(0, 4)
  const or = [{ regNo: t.toUpperCase() }, ...(words.length ? [{ $and: words.map(w => ({ name: { $regex: rx(w), $options: 'i' } })) }] : [])]
  return Student.find({ $and: [{ $or: or }, await studentScope(me)] }).select('name regNo').sort({ regNo: 1 }).limit(6).lean()
}
const who = (s: { name: string; regNo: string }) => `${s.name} (${s.regNo})`
const companyRx = (c: string) => ({ $regex: rx(c.trim()), $options: 'i' })
const label = (st: string) => driveChoice(st)?.summary ?? st

/** Read the request and return a reply plus proposals to confirm. Nothing is changed here. */
export async function askAssistant(me: Me, text: string, history: Turn[]): Promise<{ reply: string; proposals: Proposal[] }> {
  const { data } = await aiJson<{ reply: string; tasks: Task[] }>(PROMPT(history, text), SCHEMA, { budgetMs: 40_000, perTryMs: 20_000 })
  const tasks = (Array.isArray(data?.tasks) ? data.tasks : []).filter(t => t.kind !== 'none').slice(0, 5)
  if (!tasks.length) return { reply: String(data?.reply || HELP).slice(0, 600), proposals: [] }

  const proposals: Proposal[] = [], notes: string[] = []
  for (const t of tasks) {
    const found = await findStudents(me, t.student)
    if (!found.length) { notes.push(`I couldn’t find a student matching “${t.student}”.`); continue }
    if (found.length > 1) { notes.push(`“${t.student}” matches ${found.length === 6 ? 'many' : found.length} students: ${found.map(who).join(', ')}. Which one? (the registration number is easiest)`); continue }
    const s = found[0]
    const apps = await Application.find({ student: s._id, ...(t.company ? { company: companyRx(t.company) } : {}) }).select('company role status job editUntil updatedAt').sort({ updatedAt: -1 }).limit(t.kind === 'show_student' ? 30 : 4).lean()

    if (t.kind === 'show_student') {
      notes.push(apps.length
        ? `${who(s)}:\n${apps.map(a => `• ${a.company} — ${a.role}: ${label(a.status)}${driveLocked(a) ? ' 🔒' : ''}`).join('\n')}`
        : `${who(s)} has no drive statuses${t.company ? ` for “${t.company}”` : ''} yet.`)
      continue
    }
    if (t.kind === 'reopen') {
      const drives = apps.filter(a => a.job)
      if (!drives.length) { notes.push(`${who(s)} has no drive status${t.company ? ` for “${t.company}”` : ''} to unlock.`); continue }
      for (const a of drives) proposals.push({
        token: sign(me, { k: 'reopen', a: String(a._id) }),
        title: `Unlock ${s.name}’s status for ${a.company}`,
        detail: `${who(s)} · ${a.company} — ${a.role}\nNow: ${label(a.status)}${driveLocked(a) ? ' (locked)' : ' (not locked yet)'}\nThey can change it freely for ${EDIT_MINUTES} minutes and get a notification.`,
      })
      continue
    }
    // set_status
    if (!(APP_STATUSES as readonly string[]).includes(t.status)) { notes.push(`Which status should ${s.name} get? (e.g. technical interview, HR round, offer)`); continue }
    if (!t.company) { notes.push(`For which company should ${s.name} be set to “${label(t.status)}”?`); continue }
    if (apps.length) {
      for (const a of apps) proposals.push({
        token: sign(me, { k: 'set', s: String(s._id), a: String(a._id), st: t.status, n: t.note }),
        title: `Set ${s.name}’s ${a.company} status`,
        detail: `${who(s)} · ${a.company} — ${a.role}\n${label(a.status)} → ${label(t.status)}${a.status !== t.status && !movesForward(a.status, t.status) ? '\n⚠️ This goes back from their current answer.' : ''}${t.note ? `\nNote: ${t.note}` : ''}`,
      })
      continue
    }
    const cos = await Company.find({ name: companyRx(t.company) }).distinct('_id')
    const jobs = await Job.find({ company: { $in: cos }, status: { $ne: 'draft' } }).populate<{ company: { name: string } }>('company', 'name').select('role company').limit(4).lean()
    if (!jobs.length) { notes.push(`I couldn’t find a drive for “${t.company}” on MARQ.`); continue }
    for (const j of jobs) proposals.push({
      token: sign(me, { k: 'set', s: String(s._id), j: String(j._id), st: t.status, n: t.note }),
      title: `Set ${s.name}’s ${j.company.name} status`,
      detail: `${who(s)} · ${j.company.name} — ${j.role}\nNot answered yet → ${label(t.status)}${t.note ? `\nNote: ${t.note}` : ''}`,
    })
  }
  const head = proposals.length ? (proposals.length === 1 ? 'Here’s what I’ll do — tap Do it to confirm.' : 'Here’s what I found — tap Do it on each one you want.') : ''
  const reply = [head, ...notes].filter(Boolean).join('\n\n')
  return { reply: reply || String(data?.reply || HELP).slice(0, 600), proposals }
}

/** Run one confirmed proposal. */
export async function runProposal(me: Me, token: string): Promise<string> {
  if (!can(me, 'applications.edit')) throw new Invalid('You do not have permission to do that.')
  const p = verify(me, token)
  const entry = (from: string | null, to: string, remarks?: string) => ({ from, to, by: me._id, byName: me.name, at: new Date(), remarks: remarks || 'Updated through the MARQ Assistant' })

  if (p.k === 'reopen') {
    const a = await Application.findById(p.a).lean()
    if (!a || !a.job) throw new Invalid('That drive status no longer exists.')
    await assertStudentAccess(me, a.student as Types.ObjectId)
    await Application.updateOne({ _id: a._id }, { $set: { editUntil: new Date(Date.now() + EDIT_MINUTES * 60_000) } }, { timestamps: false })
    await audit(me, 'applications', 'drive.reopened', a._id, undefined, { company: a.company, minutes: EDIT_MINUTES, via: 'assistant' })
    await notifyStudents([a.student as Types.ObjectId], { title: `You can update ${a.company} again`, body: `The placement team reopened your status for ${EDIT_MINUTES} minutes.`, link: '/me/jobs' })
    return `Done — ${a.company} is unlocked for ${EDIT_MINUTES} minutes and the student was notified.`
  }

  await assertStudentAccess(me, p.s)
  if (p.a) {
    const a = await Application.findOne({ _id: p.a, student: p.s }).lean()
    if (!a) throw new Invalid('That drive status no longer exists.')
    if (a.status === p.st) return `No change — it is already “${label(p.st)}”.`
    await Application.updateOne({ _id: a._id }, { $set: { status: p.st }, $unset: { nudgedAt: 1 }, $push: { history: entry(a.status, p.st, p.n) } })
    await audit(me, 'applications', 'application.status', a._id, { status: a.status }, { status: p.st, via: 'assistant' })
    await notifyStudents([a.student as Types.ObjectId], { title: `${a.company}: ${label(p.st)}`, body: 'Updated by the placement team.', link: '/me/applications' })
    return `Done — ${a.company} is now “${label(p.st)}”. The student was notified.`
  }
  const job = await Job.findById(p.j).populate<{ company: { name: string } }>('company', 'name').lean()
  if (!job) throw new Invalid('That drive no longer exists.')
  const key = appKey(job.company.name, job.role)
  if (await Application.exists({ student: p.s, $or: [{ job: job._id }, { key }] })) throw new Invalid('The student answered this drive meanwhile. Ask again to see their current status.')
  const a = await Application.create({ student: p.s, job: job._id, company: job.company.name, role: job.role, key, link: job.link, source: 'MARQ', status: p.st, appliedOn: p.st === 'Not Applied' ? undefined : new Date(), history: [entry(null, p.st, p.n)] })
  await audit(me, 'applications', 'application.create', a._id, undefined, { job: job._id, status: p.st, via: 'assistant' })
  await notifyStudents([p.s], { title: `${job.company.name}: ${label(p.st)}`, body: 'Updated by the placement team.', link: '/me/applications' })
  return `Done — ${job.company.name} — ${job.role} is now “${label(p.st)}”. The student was notified.`
}
