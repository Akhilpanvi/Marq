import 'server-only'
import type { Types } from 'mongoose'
import { ACTIVE_DRIVES, answerGroup, answersFor } from './drives'
import { appUrl } from './mail'
import { xlsx } from './sheet'
import { esc, groupActive, groupTarget, tg, tgFile } from './telegram'
import { Application, AuditLog, Job, Setting, Student } from '@/models'

/* ───────────── Telegram: scheduled posts in the group ─────────────
   Every 15 min (cron-job.org / GitHub) plus daily Vercel backups → /api/cron/telegram. Each post goes out once:
   • Morning (8:30–10:00 IST) — only when something is due: drives closing in 1–3 days, or "any news?" 3 days after a deadline.
   • Evening (7:30–9:30 IST) — 🆕 Fill-up Reminder for today's new drives (company by company), or 📊 Status Reminder
     with the pending companies + the Excel when there are no new drives, or nothing when everyone has answered.
   • Last call — on a drive's deadline day around midday, if anyone still hasn't answered.
   • Sunday evening — weekly wins (only numbers above zero).
   Deadlines are dates only (no time of day). Counts only — never names in the text. Drives everyone answered drop out. */

const IST = 5.5 * 3600_000
const istNow = (t = Date.now()) => new Date(t + IST) // read with getUTC*
const dayKey = (t = Date.now()) => istNow(t).toISOString().slice(0, 10)
const istMidnight = (t = Date.now()) => new Date(Date.parse(`${dayKey(t)}T00:00:00+05:30`))
const fmtDay = (d: Date | string) => new Date(d).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' })
const daysLeft = (d: Date | string) => Math.round((+istMidnight(+new Date(d)) - +istMidnight()) / 86_400_000)
const leftText = (d: Date | string) => { const n = daysLeft(d); return n <= 0 ? 'closes today' : n === 1 ? 'closes tomorrow' : `${n} days left` }
const pick = <T,>(xs: T[], salt = 0) => xs[(Number(dayKey().replace(/-/g, '')) + salt) % xs.length]

type Drive = { _id: Types.ObjectId; role: string; company?: { name: string }; deadline?: Date | null; ctcText?: string; ctc?: number | null; createdAt: Date }
const activeDrives = async () => (await Job.find(ACTIVE_DRIVES).populate<{ company: { name: string } }>('company', 'name').select('role company deadline ctcText ctc createdAt').lean()) as unknown as Drive[]

/** Per drive: applied (any answer except "didn't apply"), not applied, not answered — over active students. */
async function driveCounts(ids: Types.ObjectId[]) {
  const students = await Student.countDocuments({ status: 'active' })
  const rows = await Application.aggregate<{ _id: Types.ObjectId; applied: number; skipped: number }>([
    { $match: { job: { $in: ids }, student: { $in: await Student.find({ status: 'active' }).distinct('_id') } } },
    { $group: { _id: '$job', applied: { $sum: { $cond: [{ $eq: ['$status', 'Not Applied'] }, 0, 1] } }, skipped: { $sum: { $cond: [{ $eq: ['$status', 'Not Applied'] }, 1, 0] } } } },
  ])
  const m = new Map(rows.map(r => [String(r._id), r]))
  return (id: Types.ObjectId) => { const r = m.get(String(id)); const a = r?.applied ?? 0, s = r?.skipped ?? 0; return { applied: a, skipped: s, waiting: Math.max(students - a - s, 0) } }
}
async function overall(drives: Drive[]) {
  const { total, rows } = await answersFor(drives.map(d => d._id), {})
  const all = rows.filter(r => total && r.n >= total).length, part = rows.filter(r => r.n > 0 && r.n < total).length, none = rows.length - all - part
  return { total, rows, all, part, none, students: rows.length, pct: rows.length ? Math.round((all / rows.length) * 100) : 0 }
}
const pkg = (d: Drive) => d.ctcText || (d.ctc ? `${d.ctc} LPA` : '')
const cta = () => `<i>${pick(['Update your status', 'Set your status (takes 30 seconds)', 'Answer each drive on MARQ'])}:</i> ${appUrl()}/me/jobs`

/** Evening line: progress can always be updated (forward any time, one correction a day). */
const PROGRESS = '<i>Any progress today — online test, interview, offer? Update it on MARQ. Made a mistake earlier? You can correct each drive once a day.</i>'
const company = (d: Drive) => esc(d.company?.name ?? '')
const deadlineLine = (d: Drive) => [pkg(d) && esc(pkg(d)), d.deadline && `Apply by <b>${fmtDay(d.deadline)}</b> (${leftText(d.deadline)})`].filter(Boolean).join(' · ')
const names = (ds: Drive[]) => [...new Set(ds.map(d => d.company?.name ?? ''))].map(esc).join(', ')

/** Morning Update — only when something is due: drives closing in the next 1–3 days (still not answered by everyone),
    and "any news?" for drives whose deadline was 3 days ago. Nothing due → no morning post. */
export async function morningPost() {
  const drives = await activeDrives()
  if (!drives.length) return null
  const count = await driveCounts(drives.map(d => d._id))
  const soon = drives.filter(d => d.deadline && daysLeft(d.deadline) >= 1 && daysLeft(d.deadline) <= 3 && count(d._id).waiting > 0).sort((a, b) => +new Date(a.deadline!) - +new Date(b.deadline!))
  const news = drives.filter(d => d.deadline && daysLeft(d.deadline) === -3 && count(d._id).applied > 0)
  if (!soon.length && !news.length) return null
  const parts = [`☀️ <b>MARQ · Morning Update</b>\n<i>${fmtDay(new Date())}</i>`]
  if (soon.length) parts.push(`<b><u>Closing soon</u></b>\n${soon.slice(0, 8).map((d, i) => `${i + 1}. <b>${company(d)}</b> — <i>${esc(d.role)}</i>\n   <b>${leftText(d.deadline!)}</b> (${fmtDay(d.deadline!)}) · <i>Yet to answer</i> <b><u>${count(d._id).waiting}</u></b>`).join('\n')}`)
  if (news.length) parts.push(`<b><u>Any news?</u></b>\n${news.slice(0, 6).map(d => `• <b>${company(d)}</b> — <i>${esc(d.role)}</i> closed on ${fmtDay(d.deadline!)}. Had your online test or interview? <i>Update your progress.</i>`).join('\n')}`)
  parts.push(`<i>${soon.length ? 'Set your status' : 'Update your progress'}:</i> ${appUrl()}/me/jobs`)
  return parts.join('\n\n')
}

/** Drive news since IST midnight: new drives, and updates to older ones (from the audit log). */
async function todaysNews(drives: Drive[]) {
  const from = istMidnight()
  const created = drives.filter(d => +new Date(d.createdAt) >= +from)
  const logs = await AuditLog.find({ action: 'job.update', at: { $gte: from }, target: { $in: drives.filter(d => !created.includes(d)).map(d => String(d._id)) } }).select('target after').sort({ at: 1 }).lean()
  const upd = new Map<string, string[]>()
  for (const l of logs) {
    const a = (l.after ?? {}) as Record<string, unknown>
    const notes = upd.get(l.target!) ?? []
    if (a.deadline) notes.push(`deadline now <b>${fmtDay(a.deadline as string)}</b>`)
    if (a.ctcText) notes.push(`package: <b>${esc(String(a.ctcText))}</b>`)
    if (a.location) notes.push(`location: ${esc(String(a.location))}`)
    if (a.eligibility) notes.push('eligibility updated')
    if (a.link) notes.push('apply link updated')
    upd.set(l.target!, [...new Set(notes)])
  }
  const updated = drives.filter(d => (upd.get(String(d._id)) ?? []).length).map(d => ({ d, notes: upd.get(String(d._id))! }))
  return { created, updated }
}

/** Evening — one of three:
    • new drives today → 🆕 Fill-up Reminder, company by company (no overall block, no Excel);
    • no new drives, some drives still waiting for answers → 📊 Status Reminder with the pending companies + Excel;
    • everything answered and nothing new → no post. Drives everyone has answered never appear in reminders. */
export async function eveningPost(): Promise<{ text: string; excel: boolean } | null> {
  const drives = await activeDrives()
  if (!drives.length) return null
  const { created, updated } = await todaysNews(drives)
  const count = await driveCounts(drives.map(d => d._id))
  const students = await Student.countDocuments({ status: 'active' })
  const fresh = created.filter(d => count(d._id).waiting > 0)
  const updNote = (d: Drive) => updated.find(u => String(u.d._id) === String(d._id))?.notes.join(' · ')

  if (fresh.length) {
    const blocks = fresh.slice(0, 10).map(d => {
      const c = count(d._id)
      return [
        `<b>Yet to answer <u>${c.waiting}</u></b> for`,
        `<b><u>${company(d)}</u></b> — <i>${esc(d.role)}</i>`,
        deadlineLine(d),
        `<i>Answered</i> <b>${c.applied + c.skipped}/${students}</b>`,
      ].filter(Boolean).join('\n')
    })
    const upd = updated.filter(u => count(u.d._id).waiting > 0 || u.notes.length).slice(0, 5)
    return {
      text: [
        `🆕 <b>MARQ · Fill-up Reminder</b>\n<i>${fmtDay(new Date())}</i>`,
        ...blocks,
        upd.length ? `<b><u>Also updated today</u></b>\n${upd.map(u => `• <b>${company(u.d)}</b> — <i>${esc(u.d.role)}</i>: ${u.notes.join(' · ')}`).join('\n')}` : '',
        `<i>Set your status for ${names(fresh)}:</i> ${appUrl()}/me/jobs`,
        PROGRESS,
      ].filter(Boolean).join('\n\n'),
      excel: false,
    }
  }

  const pending = drives.filter(d => count(d._id).waiting > 0)
    .sort((a, b) => (a.deadline ? +new Date(a.deadline) : Infinity) - (b.deadline ? +new Date(b.deadline) : Infinity))
  if (!pending.length) return null // everyone has answered everything: a quiet day, no post
  const o = await overall(drives)
  return {
    text: [
      `📊 <b>MARQ · Status Reminder</b>\n<i>${fmtDay(new Date())} · no new drives today</i>`,
      `<b><u>Still pending</u></b>\n${pending.slice(0, 10).map((d, i) => `${i + 1}. <b>${company(d)}</b> — <i>${esc(d.role)}</i>\n   <i>Yet to answer</i> <b><u>${count(d._id).waiting}</u></b>${d.deadline && daysLeft(d.deadline) >= 0 ? ` · ${leftText(d.deadline)} (${fmtDay(d.deadline)})` : ''}${updNote(d) ? `\n   <i>Updated today:</i> ${updNote(d)}` : ''}`).join('\n')}${pending.length > 10 ? `\n… and ${pending.length - 10} more` : ''}`,
      `<b><u>Overall</u></b>\n<b>${o.all}</b> of <b>${o.students}</b> students have answered every drive.`,
      `<i>Update your status:</i> ${appUrl()}/me/jobs`,
      PROGRESS,
    ].join('\n\n'),
    excel: true,
  }
}

/** Sunday: the week's good news — lines with a zero are left out; nothing to say → no post. */
export async function weeklyWins() {
  const since = new Date(Date.now() - 7 * 86_400_000)
  const reached = (to: string[]) => Application.countDocuments({ history: { $elemMatch: { to: { $in: to }, at: { $gte: since } } } })
  const [offers, accepted, newDrives, answers] = await Promise.all([
    reached(['Offered']), reached(['Accepted']),
    Job.countDocuments({ ...ACTIVE_DRIVES, createdAt: { $gte: since } }),
    Application.countDocuments({ createdAt: { $gte: since }, status: { $ne: 'Not Applied' } }),
  ])
  const interviews = await reached(['Technical Interview Scheduled', 'HR Interview Completed'])
  const lines = [
    offers && `<b>${offers}</b> offer${offers === 1 ? '' : 's'} received`,
    accepted && `<b>${accepted}</b> offer${accepted === 1 ? '' : 's'} accepted`,
    interviews && `<b>${interviews}</b> interview round${interviews === 1 ? '' : 's'} reached`,
    answers && `<b>${answers}</b> applications made`,
    newDrives && `<b>${newDrives}</b> new drive${newDrives === 1 ? '' : 's'} added`,
  ].filter(Boolean)
  if (!lines.length) return null
  const range = `${fmtDay(since)} – ${fmtDay(new Date(Date.now() - 60_000))}`
  return `🏆 <b>MARQ · Weekly Update</b>\n<i>This week's wins · ${range}</i>\n\n<b><u>Last 7 days</u></b>\n${lines.map(l => `• ${l}`).join('\n')}\n\n<i>${pick(['Keep going, team!', 'Well done, everyone.', 'Let’s make next week even better.'])}</i>`
}

/** Deadlines are dates only (no time is ever stored or invented): the last call goes out on the deadline day itself. */
async function lastCalls() {
  const due = (await activeDrives()).filter(d => d.deadline && daysLeft(d.deadline) === 0)
  if (!due.length) return []
  const count = await driveCounts(due.map(d => d._id))
  return due.map(d => ({ key: `lastcall:${d._id}:${dayKey()}`, waiting: count(d._id).waiting, text: `🔔 <b>Last call · ${esc(d.company?.name ?? '')}</b> — <i>${esc(d.role)}</i>\n\nThe deadline is <b><u>today</u></b> (${fmtDay(d.deadline!)}). <i>Yet to answer</i> <b><u>${count(d._id).waiting}</u></b>\n\n${cta()}` }))
}

/** The answered-status Excel (same colours as the report). The group copy has no placement mail IDs. */
async function answersExcel() {
  const drives = await activeDrives()
  const { total, rows } = await answersFor(drives.map(d => d._id), {})
  const info = new Map((await Student.find({ _id: { $in: rows.map(r => r.id) } }).select('batch').populate<{ batch: { name: string } | null }>('batch', 'name').lean()).map(s => [String(s._id), s]))
  return xlsx([
    { name: 'Answered drive status', columns: ['Group', 'Registration No', 'Name', 'Batch', 'Answered', 'Out of'], tones: { column: 'Group', map: { 'All answered': 'green', 'Partly answered': 'amber', 'Not answered yet': 'red' } }, rows: rows.map(r => [answerGroup(r.n, total), r.regNo, r.name, info.get(r.id)?.batch?.name ?? '', r.n, total]) },
    { name: 'Drives', columns: ['Company', 'Role', 'Deadline'], rows: drives.map(d => [d.company?.name ?? '', d.role, d.deadline ? fmtDay(d.deadline) : '']) },
  ])
}

/** Claim a post so it goes out once even if two ticks overlap. */
async function claim(key: string) {
  const r = await Setting.updateOne({ key: `telegram:sent:${key}` }, { $setOnInsert: { value: new Date() } }, { upsert: true })
  return r.upsertedCount === 1
}
const unclaim = (key: string) => Setting.deleteOne({ key: `telegram:sent:${key}` })

const WINDOWS = { morning: [8 * 60 + 30, 10 * 60], evening: [19 * 60 + 30, 21 * 60 + 30] } as const

/** One scheduler tick. `force` (testing) posts the named item now. */
export type Slot = 'morning' | 'evening' | 'lastcall' | 'weekly'
/** One scheduler tick. `force` (testing) posts the named item now without marking the day.
    `slot` (backup daily timer) posts that slot now unless it already went out today. */
export async function tick(force?: 'morning' | 'evening' | 'weekly' | 'lastcall' | 'excel', slot?: Slot) {
  const target = await groupTarget()
  if (!target) return { skipped: 'no group set — send /marq_here in the group' }
  const send = (text: string) => tg('sendMessage', { chat_id: target.chatId, ...(target.threadId ? { message_thread_id: target.threadId } : {}), text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } })
  const t = istNow(), mins = t.getUTCHours() * 60 + t.getUTCMinutes(), day = dayKey()
  const active = await groupActive(target.chatId)
  const inWindow = (w: readonly [number, number]) => mins >= w[0] && (active || mins >= w[1] - 20) && mins < w[1] + 60
  const due = (w: readonly [number, number], name: Slot) => slot === name || (!slot && inWindow(w))
  const done: string[] = []
  const sendExcel = async () => {
    // with the Status Reminder only, in the group (no placement mail IDs in it)
    await tgFile(target.chatId, `MARQ-drive-status-${day}.xlsx`, Buffer.from(await answersExcel()), `Answered drive status · ${fmtDay(new Date())} (active drives)`, target.threadId)
  }
  if (force === 'excel') { await sendExcel(); return { done: ['excel'] } }

  const post = async (key: string, make: () => Promise<string | null>, after?: () => Promise<void>) => {
    if (!(await claim(key))) return
    try {
      const text = await make()
      if (!text) return
      await send(text)
      done.push(key)
      await after?.()
    } catch (e) { await unclaim(key); throw e }
  }

  if (force === 'morning' || (!force && due(WINDOWS.morning, 'morning'))) await post(force ? `test:${Date.now()}` : `${day}:morning`, morningPost)
  if (force === 'evening' || (!force && due(WINDOWS.evening, 'evening'))) {
    let excel = false
    await post(force ? `test:${Date.now()}:e` : `${day}:evening`, async () => { const r = await eveningPost(); excel = !!r?.excel; return r?.text ?? null }, async () => { if (excel) await sendExcel().catch(e => console.error('telegram excel failed', e)) })
  }
  if (force === 'weekly' || slot === 'weekly' || (!force && t.getUTCDay() === 0 && due(WINDOWS.evening, 'evening'))) await post(force ? `test:${Date.now()}:w` : `${day}:weekly`, weeklyWins)
  // last call: on the deadline day, around midday (11:00–13:30: when the group is active, else about 1:10 PM)
  if (force === 'lastcall' || (!force && due([11 * 60, 13 * 60 + 30] as const, 'lastcall'))) {
    for (const c of await lastCalls()) if (c.waiting > 0) await post(force ? `test:${Date.now()}:${c.key}` : c.key, async () => c.text)
  }
  return { done }
}
