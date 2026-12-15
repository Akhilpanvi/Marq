import 'server-only'
import { randomBytes } from 'node:crypto'
import type { Me } from './auth'
import { audit, rateLimit } from './auth'
import { aiEnabled, aiJson } from './ai'
import { driveOptions } from './drives'
import { appUrl } from './mail'
import { REPORTS, type Report } from './reports'
import { xlsx } from './sheet'
import { esc, groupTarget, tg, tgFile } from './telegram'
import { Batch, Setting } from '@/models'

/* ───────────── Telegram: reports on request ─────────────
   A main approver (TELEGRAM_APPROVERS) asks the bot in private chat in plain words. The AI picks the report(s) and
   filters (only from MARQ's own Reports list); MARQ builds the Excel exactly like the Reports page and the AI drafts
   a short message from the report's TOTALS only (it never sees names, phones or mail IDs).
   • Private: the message + full Excel come straight back to the approver.
   • Group: only the form-filling reports (Answered drive status, Drive status), always without contact columns.
     The approver first gets a preview with ✅ Send to group / ✏️ Change message / ❌ Cancel; nothing reaches the
     group until they tap Send. Every report sent is in the Audit Log. */

type Ask = { kind: string; batch: string; drives: string; from: string; to: string; category: string }
type Plan = { intent: 'reports' | 'drive_post' | 'other'; toGroup: boolean; reply: string; reports: Ask[] }
type Share = { by: string; chatId: number; previewId?: number; askId?: number; text: string; reports: { kind: string; params: Record<string, string> }[]; status: 'pending' | 'sent' | 'cancelled' }

/** Reports that may go to the group (form-filling status) — always the group-safe copy. */
const GROUP_OK = ['driveAnswers', 'drives']
const PRIVATE_COLS = ['Placement Mail ID', 'University Email', 'Mobile']
const MENU = Object.entries(REPORTS).map(([k, d]) => `- ${k}: ${d.title} — ${d.description}`).join('\n')

const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    intent: { type: 'string', enum: ['reports', 'drive_post', 'other'], description: 'reports = asks for MARQ reports/numbers; drive_post = the text is itself a job/drive announcement; other = anything else' },
    toGroup: { type: 'boolean', description: 'true only if they ask to send/post/share it to the group' },
    reply: { type: 'string', description: 'If intent is other or the request is unclear: a short question or answer. Otherwise ""' },
    reports: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: Object.keys(REPORTS) },
          batch: { type: 'string', description: 'Batch name if they name one, else ""' },
          drives: { type: 'string', description: 'For drive reports: company/role words they name, "all" for all drives incl. archived, or "" for the active drives' },
          from: { type: 'string', description: 'YYYY-MM-DD start date if they give a period, else ""' },
          to: { type: 'string', description: 'YYYY-MM-DD end date if they give a period, else ""' },
          category: { type: 'string', description: 'Assessment category if they name one, else ""' },
        },
        required: ['kind', 'batch', 'drives', 'from', 'to', 'category'],
      },
    },
  },
  required: ['intent', 'toGroup', 'reply', 'reports'],
}

const a2s = (rows: Report['rows']) => [...new Set(rows.map(x => String(x[0])))].slice(0, 3).join(', ')
/** When the AI can't be reached: simple keyword routing, so the common requests still work. */
const KEYWORDS: [RegExp, string][] = [[/form|fill|who (has|have)n.?t|answered|not answered/i, 'driveAnswers'], [/drive status|per company|stage/i, 'drives'], [/placement|placed|offer/i, 'placement'], [/company.?wise|recruit/i, 'companies'], [/attendance/i, 'attendance'], [/coding|leetcode|codechef/i, 'coding'], [/assessment|marks|test result/i, 'assessments'], [/roster|student list|contact/i, 'students'], [/application/i, 'applications'], [/mentor|evaluation/i, 'evaluations'], [/performance|readiness/i, 'performance']]
function keywordPlan(text: string): Plan | null {
  const kind = KEYWORDS.find(([re]) => re.test(text))?.[1]
  if (!kind) return null
  const company = kind === 'drives' ? (text.match(/\bfor\s+([A-Za-z0-9&. ]{2,40})/i)?.[1] ?? '').replace(/\b(the|group|to|in)\b.*$/i, '').trim() : ''
  return { intent: 'reports', toGroup: /\b(group|post|share)\b/i.test(text), reply: '', reports: [{ kind, batch: '', drives: company, from: '', to: '', category: '' }] }
}
const bot = (username: string) => ({ _id: undefined, name: `Telegram @${username}`, email: '', perms: ['*'], scope: 'all' }) as unknown as Me
const todayIst = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10)
const today = () => new Date().toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' })
/** Telegram HTML: keep only <b> <i> <u>, escape everything else. */
const safeHtml = (s: string) => esc(s.replace(/<br\s*\/?>/gi, '\n').replace(/\\n/g, '\n')).replace(/&lt;(\/?)(b|i|u)&gt;/g, '<$1$2>').slice(0, 3800)

/** Turn the AI's words into report parameters MARQ understands (real ids only). */
async function params(a: Ask) {
  const p: Record<string, string> = {}
  if (a.batch.trim()) {
    const b = await Batch.findOne({ name: { $regex: a.batch.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }).select('_id').lean()
    if (b) p.batch = String(b._id)
  }
  if (a.drives.trim()) {
    if (/^all$/i.test(a.drives.trim())) p.drives = 'all'
    else {
      const words = a.drives.toLowerCase().split(/[\s,·—-]+/).filter(w => w.length > 1)
      const hits = (await driveOptions()).filter(o => words.every(w => o.label.toLowerCase().includes(w)))
      if (hits.length) p.drives = hits.map(h => h.id).join(',')
      p.only = a.drives.trim()
    }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(a.from)) p.from = a.from
  if (/^\d{4}-\d{2}-\d{2}$/.test(a.to)) p.to = a.to
  if (a.category.trim()) p.category = a.category.trim()
  return p
}

async function build(by: string, kind: string, p: Record<string, string>, group: boolean) {
  let r = await REPORTS[kind].build(bot(by), new URLSearchParams(p))
  // "drive status for NCR": the Drive status report lists every drive, so keep only the rows they named
  if (kind === 'drives' && p.only) { const w = p.only.toLowerCase().split(/[\s,·—-]+/).filter(x => x.length > 1); const hit = r.rows.filter(row => w.every(x => `${row[0]} ${row[1]}`.toLowerCase().includes(x))); if (hit.length) r = { ...r, title: `${r.title} — ${a2s(hit)}`, rows: hit } }
  if (!group) return r
  const keep = r.columns.map((c, i) => (PRIVATE_COLS.includes(c) ? -1 : i)).filter(i => i >= 0)
  return { ...r, columns: keep.map(i => r.columns[i]), rows: r.rows.map(row => keep.map(i => row[i])) }
}

/** Totals only (no names, numbers or emails of students) — what the AI may see to write the message. */
function facts(kind: string, r: Report) {
  const out = [`${r.title}: ${r.rows.length} rows`]
  if (r.tones) {
    const i = r.columns.indexOf(r.tones.column), n = new Map<string, number>()
    for (const row of r.rows) n.set(String(row[i]), (n.get(String(row[i])) ?? 0) + 1)
    out.push(`${r.tones.column}: ${[...n].map(([k, v]) => `${k} ${v}`).join(', ')}`)
  }
  if (kind === 'driveAnswers') {
    const out2 = r.columns.indexOf('Out of')
    out.push(`Students: ${r.rows.length}. Drives counted: ${r.rows[0]?.[out2] ?? 0}.`)
    return out.join('\n')
  }
  if (kind === 'students') return `${r.title}: ${r.rows.length} students`
  if (kind === 'drives' || kind === 'companies') {
    // one line per drive/company: names of companies are not personal data
    for (const row of r.rows.slice(0, 40)) out.push(r.columns.map((c, i) => (row[i] === 0 || row[i] === '' || row[i] == null ? '' : `${c}: ${row[i]}`)).filter(Boolean).join('; '))
  } else {
    r.columns.forEach((c, i) => {
      const nums = r.rows.map(x => x[i]).filter((v): v is number => typeof v === 'number')
      if (nums.length && nums.length === r.rows.filter(x => x[i] !== '' && x[i] != null).length && !/reg|rank|mobile|out of|max|year/i.test(c))
        out.push(`${c}: average ${Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10}, highest ${Math.max(...nums)}, lowest ${Math.min(...nums)}`)
    })
  }
  return out.join('\n')
}

/** No AI needed: the totals as a plain message (used when the AI is slow or busy). */
function plain(group: boolean, built: { kind: string; r: Report }[]) {
  const body = built.map(({ r }) => {
    const i = r.tones ? r.columns.indexOf(r.tones.column) : -1
    const groups = i >= 0 ? [...r.rows.reduce((m, row) => m.set(String(row[i]), (m.get(String(row[i])) ?? 0) + 1), new Map<string, number>())].map(([k, v]) => `${esc(k)}: <b>${v}</b>`).join('\n') : ''
    const drives = r.columns[0] === 'Company' && r.columns.includes('Answered') ? r.rows.slice(0, 12).map(row => `<b>${esc(String(row[0]))}</b> — <i>${esc(String(row[1]))}</i>: answered <b>${row[r.columns.indexOf('Answered')]}</b>, yet to answer <b>${row[r.columns.indexOf('Not answered')]}</b>`).join('\n') : ''
    return `<b><u>${esc(r.title)}</u></b>\n${groups || drives || `${r.rows.length} rows`}`
  }).join('\n\n')
  return group ? `📋 <b>MARQ · Form Status Update</b>\n<i>${today()}</i>\n\n${body}\n\n<i>The Excel is attached. Update your status:</i> ${appUrl()}/me/jobs` : `${body}\n\n<i>Details in the Excel.</i>`
}

async function draft(group: boolean, ask: string, built: { kind: string; r: Report }[], change?: string, previous?: string, budgetMs = 25_000) {
  if (budgetMs < 6_000) return plain(group, built)
  const res = await aiJson<{ text: string }>(`You write a Telegram message for KL University's Top Notch Marquee placement programme (MARQ).
${group
    ? `It goes to the STUDENT GROUP. Style: one emoji in the heading only, heading with the word "Update" (e.g. "📋 MARQ · Form Status Update"), then the date in italics (${today()}). Use <b>, <i>, <u> for structure, short lines, counts only — never a student's name. Deadlines are dates only, never invent times. End with: Update your status: ${appUrl()}/me/jobs and say the Excel is attached.`
    : 'It goes PRIVATELY to the placement officer who asked. Start with a bold one-line headline, then 3–6 short bullet lines with the key numbers. Use <b>, <i>, <u> only. Plain, factual.'}
Put each item on its own line with real line breaks (never <br>). Use ONLY the numbers in FACTS. Never invent or estimate a number. If FACTS do not answer something they asked, say so briefly. Max 900 characters.
THE OFFICER ASKED: """${ask.slice(0, 600)}"""
${change ? `PREVIOUS MESSAGE:\n"""${previous}"""\nCHANGE REQUESTED BY THE OFFICER (follow it, still only using FACTS):\n"""${change.slice(0, 600)}"""\n` : ''}
FACTS:
${built.map(b => facts(b.kind, b.r)).join('\n\n').slice(0, 12_000)}`,
  { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, { budgetMs, perTryMs: Math.min(budgetMs, 20_000) }).catch(e => { console.warn('telegram report draft fell back to plain', String(e)); return null })
  const text = String(res?.data?.text ?? '').trim()
  return text ? safeHtml(text) : plain(group, built)
}

async function sendFiles(chatId: number, by: string, built: { kind: string; r: Report }[], threadId?: number) {
  for (const { kind, r } of built) {
    const file = Buffer.from(await xlsx([{ name: r.title.slice(0, 31), columns: r.columns, rows: r.rows, tones: r.tones }]))
    await tgFile(chatId, `MARQ-${kind}-${todayIst()}.xlsx`, file, `${r.title} · ${r.rows.length} rows`, threadId)
  }
}
const logSent = (by: string, built: { kind: string; r: Report }[], to: 'private' | 'group') =>
  Promise.all(built.map(b => audit({ _id: undefined as never, name: `Telegram @${by}` }, 'reports', 'report.export', b.kind, undefined, { rows: b.r.rows.length, via: 'telegram', to })))

const shareButtons = (id: string) => ({ inline_keyboard: [[{ text: '✅ Send to group', callback_data: `tg:g:${id}` }, { text: '✏️ Change message', callback_data: `tg:h:${id}` }, { text: '❌ Cancel', callback_data: `tg:x:${id}` }]] })
const getShare = async (id: string) => (await Setting.findOne({ key: `telegram:share:${id}` }).lean())?.value as Share | undefined

/** A main approver wrote to the bot. Returns false when the text is a drive post (the caller reads it as one). */
export async function reportRequest(chatId: number, by: string, text: string): Promise<boolean> {
  const say = (t: string) => tg('sendMessage', { chat_id: chatId, text: t, parse_mode: 'HTML' })
  if (!aiEnabled()) { await say('AI is not available right now — download reports from MARQ → Reports.'); return true }
  if (!(await rateLimit(`telegram:reports:${by}`, 40, 3600))) { await say('Too many report requests this hour — try again later.'); return true }
  const t0 = Date.now(), left = () => 45_000 - (Date.now() - t0) // the webhook must answer within 60 s
  const routed = await aiJson<Plan>(`You route messages that a placement officer sends to the MARQ Telegram bot. Today is ${todayIst()}.
MARQ reports (pick only from these keys):
${MENU}
Plain words: "form filling / who answered / who hasn't filled" → driveAnswers; "drive status / how many applied or cleared per company" → drives;
"placement stats / who is placed" → placement; "company-wise offers" → companies; "attendance" → attendance; "coding" → coding;
"marks / assessments" → assessments; "roster / student list / contacts" → students; "applications" → applications; "mentor feedback" → evaluations; "performance / readiness" → performance.
Use as few reports as answer the request (max 3). If the message itself is a job/drive announcement (company + role + apply details), intent = drive_post.
MESSAGE: """${text.slice(0, 1500)}"""`, PLAN_SCHEMA, { budgetMs: 20_000, perTryMs: 12_000 }).catch(e => { console.warn('telegram report routing failed', String(e)); return null })
  const plan = routed?.data ?? keywordPlan(text)
  if (!plan) { await say('The AI is busy right now — please send that again in a minute, or use simple words like “form filling status” or “placement stats”. (Reports are also on MARQ → Reports.)'); return true }
  if (plan?.intent === 'drive_post') return false
  const asks = (plan?.reports ?? []).filter(a => REPORTS[a.kind]).slice(0, 3)
  if (plan?.intent !== 'reports' || !asks.length) {
    await say(esc(plan?.reply?.trim() || 'Ask me for a MARQ report in plain words, e.g. “form filling status”, “drive status for NCR”, “placement stats”, “attendance for batch B2”. Add “to the group” to share the form status in the group.'))
    return true
  }

  const toGroup = !!plan.toGroup
  if (toGroup) {
    const blocked = asks.filter(a => !GROUP_OK.includes(a.kind))
    if (blocked.length) await say(`🔒 ${blocked.map(a => esc(REPORTS[a.kind].title)).join(', ')} ${blocked.length === 1 ? 'is' : 'are'} private (student details) and can’t go to the group — ${asks.length > blocked.length ? 'sending those to you instead; the rest is in the group preview below.' : 'sending it to you instead.'}`)
    const priv = await Promise.all(blocked.map(async a => ({ kind: a.kind, r: await build(by, a.kind, await params(a), false) })))
    if (priv.length) { await say(await draft(false, text, priv, undefined, undefined, left() / 2)); await sendFiles(chatId, by, priv); await logSent(by, priv, 'private') }
    const pub = asks.filter(a => GROUP_OK.includes(a.kind))
    if (!pub.length) return true
    if (!(await groupTarget())) { await say('No group is set yet — send /marq_here in the group first.'); return true }
    const reports = await Promise.all(pub.map(async a => ({ kind: a.kind, params: await params(a) })))
    const built = await Promise.all(reports.map(async x => ({ kind: x.kind, r: await build(by, x.kind, x.params, true) })))
    const msg = await draft(true, text, built, undefined, undefined, left())
    const id = randomBytes(6).toString('hex')
    await sendFiles(chatId, by, built)
    const pv = await tg<{ message_id: number }>('sendMessage', { chat_id: chatId, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, text: `👀 <b>Preview for the group</b> <i>(the Excel above goes with it, without contact details)</i>\n\n${msg}`, reply_markup: shareButtons(id) })
    await Setting.create({ key: `telegram:share:${id}`, value: { by, chatId, previewId: pv.message_id, text: msg, reports, status: 'pending' } satisfies Share })
    return true
  }
  const built = await Promise.all(asks.map(async a => ({ kind: a.kind, r: await build(by, a.kind, await params(a), false) })))
  await say(await draft(false, text, built, undefined, undefined, left()))
  await sendFiles(chatId, by, built)
  await logSent(by, built, 'private')
  return true
}

/** ✅ / ✏️ / ❌ on a group preview. */
export async function shareButton(chatId: number, by: string, act: string, id: string): Promise<string> {
  const s = await getShare(id)
  if (!s) return 'This preview is no longer available.'
  if (s.status !== 'pending') return `Already ${s.status}.`
  if (act === 'x') {
    await Setting.updateOne({ key: `telegram:share:${id}`, 'value.status': 'pending' }, { $set: { 'value.status': 'cancelled' } })
    await tg('editMessageText', { chat_id: s.chatId, message_id: s.previewId, parse_mode: 'HTML', text: `❌ <b>Cancelled</b> — nothing was posted.\n\n${s.text}` }).catch(() => null)
    return 'Cancelled'
  }
  if (act === 'h') {
    const ask = await tg<{ message_id: number }>('sendMessage', { chat_id: chatId, text: '✏️ Reply to this message with what to change (e.g. “shorter”, “mention the deadline is Friday”, “add a line thanking those who filled it”).', reply_markup: { force_reply: true, input_field_placeholder: 'What should change?' } })
    await Setting.updateOne({ key: `telegram:share:${id}` }, { $set: { 'value.askId': ask.message_id } })
    return 'Reply with the change'
  }
  // send: claim first so a double tap posts once
  const claimed = await Setting.updateOne({ key: `telegram:share:${id}`, 'value.status': 'pending' }, { $set: { 'value.status': 'sent' } })
  if (!claimed.modifiedCount) return 'Already handled.'
  const target = await groupTarget()
  if (!target) { await Setting.updateOne({ key: `telegram:share:${id}` }, { $set: { 'value.status': 'pending' } }); return 'No group set — send /marq_here in the group.' }
  try {
    // fresh numbers at the moment of sending, group-safe copy
    const built = await Promise.all(s.reports.map(async x => ({ kind: x.kind, r: await build(by, x.kind, x.params, true) })))
    await tg('sendMessage', { chat_id: target.chatId, ...(target.threadId ? { message_thread_id: target.threadId } : {}), text: s.text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } })
    await sendFiles(target.chatId, by, built, target.threadId)
    await logSent(by, built, 'group')
  } catch (e) {
    await Setting.updateOne({ key: `telegram:share:${id}` }, { $set: { 'value.status': 'pending' } })
    throw e
  }
  await tg('editMessageText', { chat_id: s.chatId, message_id: s.previewId, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, text: `✅ <b>Sent to the group by @${esc(by)}</b>\n\n${s.text}` }).catch(() => null)
  return 'Sent to the group ✅'
}

/** A reply to "✏️ what to change": redraft and refresh the preview. Returns false if the reply is not about a preview. */
export async function shareChange(chatId: number, by: string, replyTo: number, text: string): Promise<boolean> {
  const row = await Setting.findOne({ key: /^telegram:share:/, 'value.chatId': chatId, 'value.askId': replyTo, 'value.status': 'pending' }).lean()
  if (!row) return false
  const s = row.value as Share
  const built = await Promise.all(s.reports.map(async x => ({ kind: x.kind, r: await build(by, x.kind, x.params, true) })))
  const msg = await draft(true, 'Group message', built, text, s.text, 40_000)
  if (msg === plain(true, built)) { await tg('sendMessage', { chat_id: chatId, text: 'The AI is busy, so I couldn’t change the message. Reply to the ✏️ message again in a minute, or tap Send to group to post it as it is.' }); return true }
  const id = row.key.split(':')[2]
  await Setting.updateOne({ _id: row._id }, { $set: { 'value.text': msg } })
  await tg('editMessageText', { chat_id: s.chatId, message_id: s.previewId, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, text: `👀 <b>Preview for the group</b> <i>(updated)</i>\n\n${msg}`, reply_markup: shareButtons(id) })
  await tg('sendMessage', { chat_id: chatId, text: '✅ Updated — check the preview above and tap Send to group.' })
  return true
}
