import 'server-only'
import type { Types } from 'mongoose'
import { ACTIVE_DRIVES, answerGroup, answersFor } from './drives'
import { appUrl } from './mail'
import { xlsx } from './sheet'
import { esc, groupActive, groupTarget, tg, tgFile } from './telegram'
import { Application, AuditLog, Job, Setting, Student } from '@/models'

/* ───────────── Telegram: scheduled posts in the group ─────────────
   Runs every ~15 min (GitHub Actions → /api/cron/telegram). Each post goes out once:
   • Morning (8:30–10:00 IST) — drives closing soon + how many answered.
   • Evening (7:30–9:30 IST) — today's new / updated drives with their counts, or (no drive news today) the
     overall answered status; the colour-coded Excel then goes privately to the approvers.
   • Sunday evening — weekly wins (only numbers above zero).
   • Last call — on a drive's deadline day around midday (only drives that have a deadline), if anyone still hasn't answered.
     Deadlines are dates only, so no time of day is ever shown or assumed.
   Within a window the post goes out when the group is active, else at the end of the window.
   Counts only — never names in the group. */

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
const countLine = (c: { applied: number; skipped: number; waiting: number }) => `   <i>Applied</i> <b>${c.applied}</b> · <i>Not applying</i> <b>${c.skipped}</b> · <i>Yet to answer</i> <b><u>${c.waiting}</u></b>`
const statusBlock = (o: Awaited<ReturnType<typeof overall>>) =>
  o.part + o.none === 0
    ? `<b><u>Overall</u></b>\nAll <b>${o.students}</b> students have answered every drive. <i>Well done!</i>`
    : `<b><u>Overall</u></b>\n<b>${o.all}</b> of <b>${o.students}</b> students have answered every drive.\n<b><u>${o.part + o.none}</u></b> still need to update <i>(${o.part} partly, ${o.none} not yet)</i>.`
const cta = () => `<i>${pick(['Update your status', 'Set your status (takes 30 seconds)', 'Answer each drive on MARQ'])}:</i> ${appUrl()}/me/jobs`

export async function morningPost() {
  const drives = await activeDrives()
  if (!drives.length) return null
  const soon = drives.filter(d => d.deadline && daysLeft(d.deadline) >= 0 && daysLeft(d.deadline) <= 3).sort((a, b) => +new Date(a.deadline!) - +new Date(b.deadline!))
  const count = await driveCounts(soon.map(d => d._id))
  const o = await overall(drives)
  const head = '☀️ <b>MARQ · Morning Update</b>'
  const parts = [`${head}\n<i>${fmtDay(new Date())}</i>`]
  if (soon.length) parts.push(`<b><u>Closing soon</u></b>\n${soon.slice(0, 8).map((d, i) => `${i + 1}. <b>${esc(d.company?.name ?? '')}</b> — <i>${esc(d.role)}</i>\n   <b>${leftText(d.deadline!)}</b> (${fmtDay(d.deadline!)}) · <i>Yet to answer</i> <b><u>${count(d._id).waiting}</u></b>`).join('\n')}`)
  parts.push(statusBlock(o))
  parts.push(cta())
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

export async function eveningPost(): Promise<{ text: string; excel: boolean } | null> {
  const drives = await activeDrives()
  if (!drives.length) return null
  const { created, updated } = await todaysNews(drives)
  const o = await overall(drives)
  if (!created.length && !updated.length) {
    const head = '🌙 <b>MARQ · Evening Digest</b>'
    return { text: [`${head}\n<i>${fmtDay(new Date())}</i>`, `<i>No new drives today.</i>${o.part + o.none ? ' Please make sure your status is updated for every active drive.' : ''}`, statusBlock(o), cta()].join('\n\n'), excel: true }
  }
  const count = await driveCounts([...created, ...updated.map(u => u.d)].map(d => d._id))
  const parts = [`🌙 <b>MARQ · Evening Digest</b>\n<i>${fmtDay(new Date())} · today's updates</i>`]
  const line = (d: Drive) => [pkg(d) && esc(pkg(d)), d.deadline && `Apply by <b>${fmtDay(d.deadline)}</b> (${leftText(d.deadline)})`].filter(Boolean).join(' · ')
  if (created.length) parts.push(`<b><u>New drives (${created.length})</u></b>\n${created.slice(0, 10).map((d, i) => [
    `${i + 1}. <b>${esc(d.company?.name ?? '')}</b> — <i>${esc(d.role)}</i>`,
    line(d) && `   ${line(d)}`,
    countLine(count(d._id)),
  ].filter(Boolean).join('\n')).join('\n\n')}`)
  if (updated.length) parts.push(`<b><u>Updated (${updated.length})</u></b>\n${updated.slice(0, 10).map((u, i) => `${i + 1}. <b>${esc(u.d.company?.name ?? '')}</b> — <i>${esc(u.d.role)}</i>\n   ${u.notes.join(' · ').replace(/^./, c => c.toUpperCase())}\n${countLine(count(u.d._id))}`).join('\n\n')}`)
  parts.push(statusBlock(o))
  parts.push(cta())
  return { text: parts.join('\n\n'), excel: false }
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
  return `🏆 <b>MARQ · This week's wins</b>\n\n<b><u>Last 7 days</u></b>\n${lines.map(l => `• ${l}`).join('\n')}\n\n<i>${pick(['Keep going, team!', 'Well done, everyone.', 'Let’s make next week even better.'])}</i>`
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
export type Slot = 'morning' | 'evening' | 'lastcall'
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
    // with every evening post, in the group (no placement mail IDs in it)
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
    await post(force ? `test:${Date.now()}:e` : `${day}:evening`, async () => (await eveningPost())?.text ?? null, () => sendExcel().catch(e => console.error('telegram excel failed', e)))
  }
  if (force === 'weekly' || (!force && t.getUTCDay() === 0 && due(WINDOWS.evening, 'evening'))) await post(force ? `test:${Date.now()}:w` : `${day}:weekly`, weeklyWins)
  // last call: on the deadline day, around midday (11:00–13:30: when the group is active, else about 1:10 PM)
  if (force === 'lastcall' || (!force && due([11 * 60, 13 * 60 + 30] as const, 'lastcall'))) {
    for (const c of await lastCalls()) if (c.waiting > 0) await post(force ? `test:${Date.now()}:${c.key}` : c.key, async () => c.text)
  }
  return { done }
}
