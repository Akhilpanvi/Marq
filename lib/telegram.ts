import 'server-only'
import { createHmac } from 'node:crypto'
import type { Types } from 'mongoose'
import { aiEnabled, AiError } from './ai'
import { findDrives, readJobPage } from './job-ai'
import { applyDrives, planDrives, type PlanItem } from './drive-import'
import { rateLimit } from './auth'
import { db } from './db'
import { Setting, TelegramPost } from '@/models'

/* ───────────── Telegram bot (KLEF MARQ) ─────────────
   Flow: a drive is posted in the group (or forwarded to the bot by an approver) → the bot reads it with AI, silently →
   it privately messages the approvers (TELEGRAM_APPROVERS) with Approve / Ignore → the first approver who
   taps Approve creates / updates the drives on MARQ and students are notified in the app.
   Nothing is ever posted in the group. */

const buttons = (id: string) => ({ inline_keyboard: [[{ text: '✅ Approve', callback_data: `tg:a:${id}` }, { text: '✏️ Add details', callback_data: `tg:e:${id}` }, { text: '❌ Ignore', callback_data: `tg:i:${id}` }]] })
const pendingText = (card: string, items: PlanItem[]) => `${card}\n\n<i>${items.some(i => missing(i).length) ? 'Tap ✏️ Add details to fill what is missing, or ✅ Approve to save it as it is.' : 'Approve saves this on MARQ and notifies students in the app.'}</i>`
const BASE = () => (process.env.TELEGRAM_API_BASE ?? 'https://api.telegram.org').replace(/\/$/, '')
export const telegramEnabled = () => !!process.env.TELEGRAM_BOT_TOKEN

type User = { id: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string }
type Chat = { id: number; type: 'private' | 'group' | 'supergroup' | 'channel'; title?: string; username?: string }
type Entity = { type: string; offset: number; length: number; url?: string }
type Message = { message_id: number; forward_origin?: unknown; message_thread_id?: number; is_topic_message?: boolean; migrate_to_chat_id?: number; from?: User; sender_chat?: Chat; chat: Chat; text?: string; caption?: string; entities?: Entity[]; caption_entities?: Entity[]; reply_to_message?: { message_id: number } }
type Callback = { id: string; from: User; data?: string; message?: Message }
export type Update = { update_id: number; message?: Message; callback_query?: Callback }

export async function tg<T = unknown>(method: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${BASE()}/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(method === 'getUpdates' ? 45_000 : 15_000),
  })
  const j = (await res.json().catch(() => null)) as { ok?: boolean; result?: T; description?: string } | null
  if (!j?.ok) throw new Error(`Telegram ${method}: ${j?.description ?? res.status}`)
  return j.result as T
}

/** Send a file (multipart). */
export async function tgFile(chatId: number, filename: string, data: Buffer, caption?: string, threadId?: number) {
  const fd = new FormData()
  fd.set('chat_id', String(chatId))
  if (threadId) fd.set('message_thread_id', String(threadId))
  if (caption) fd.set('caption', caption)
  fd.set('document', new Blob([new Uint8Array(data)]), filename)
  const res = await fetch(`${BASE()}/bot${process.env.TELEGRAM_BOT_TOKEN}/sendDocument`, { method: 'POST', body: fd, signal: AbortSignal.timeout(30_000) })
  const j = (await res.json().catch(() => null)) as { ok?: boolean; description?: string } | null
  if (!j?.ok) throw new Error(`Telegram sendDocument: ${j?.description ?? res.status}`)
}

/** The group (and topic) the scheduled posts go to — set by an approver sending /marq_here in it. */
export async function groupTarget() {
  return ((await Setting.findOne({ key: 'telegram:target' }).lean())?.value ?? null) as { chatId: number; threadId?: number; title?: string } | null
}
/** Is the group chatting right now? (4+ messages in the last 20 minutes) */
export async function groupActive(chatId: number) {
  const s = await Setting.findOne({ key: `telegram:activity:${chatId}` }).lean()
  const ts = (s?.value ?? []) as number[]
  return ts.filter(t => t > Date.now() - 20 * 60_000).length >= 4
}

/** Secret Telegram sends with every webhook call, derived from the bot token (no extra setting to manage). */
export const webhookSecret = () => createHmac('sha256', process.env.TELEGRAM_BOT_TOKEN ?? '').update('marq-telegram-webhook').digest('hex').slice(0, 48)

/* Approvers: the main ones come from TELEGRAM_APPROVERS (fixed); any approver can add more by sending their
   @username to the bot — those are kept in the database and can be removed again. */
type Approver = { key: string; name: string; main: boolean; by?: string }
const LIST = 'telegram:approverList'
async function approvers(): Promise<Approver[]> {
  const main = (process.env.TELEGRAM_APPROVERS ?? '').split(',').map(u => u.trim().replace(/^@/, '')).filter(Boolean)
  const added = ((await Setting.findOne({ key: LIST }).lean())?.value ?? []) as { name: string; by?: string }[]
  const out: Approver[] = main.map(n => ({ key: n.toLowerCase(), name: n, main: true }))
  for (const a of added) if (!out.some(o => o.key === a.name.toLowerCase())) out.push({ key: a.name.toLowerCase(), name: a.name, main: false, by: a.by })
  return out
}
/** Main approvers (TELEGRAM_APPROVERS) — the only ones who can ask for reports. */
const isMain = (u?: User) => !!u?.username && (process.env.TELEGRAM_APPROVERS ?? '').split(',').map(x => x.trim().replace(/^@/, '').toLowerCase()).includes(u.username.toLowerCase())
const isApprover = async (u?: User) => !!u?.username && (await approvers()).some(a => a.key === u.username!.toLowerCase())
/** Approvers who have pressed Start (Telegram only lets a bot message people who did): username → chat id. */
export async function approverChats(): Promise<Record<string, number>> {
  const s = await Setting.findOne({ key: 'telegram:approvers' }).lean()
  const all = (s?.value ?? {}) as Record<string, number>
  const keys = (await approvers()).map(a => a.key)
  return Object.fromEntries(Object.entries(all).filter(([u]) => keys.includes(u)))
}

/** The approver list as a message: who is main / added, and who still has to press Start. */
async function approverListText() {
  const [list, chats] = [await approvers(), await approverChats()]
  return `<b>MARQ drive approvers (${list.length})</b>\n${list.map((a, i) => `${i + 1}. @${esc(a.name)} — ${a.main ? 'main' : `added by @${esc(a.by ?? '?')}`}${chats[a.key] ? '' : ' · <i>has not pressed Start yet</i>'}`).join('\n')}` +
    (list.some(a => !chats[a.key]) ? '\n\nAnyone marked “has not pressed Start” must open @marq_ai and tap Start, or they will not get drive posts.' : '') +
    '\n\n<i>To add: send their @username here. To remove: /remove @username</i>'
}

/** An approver sent "@user1 @user2", "/add @user" or "/remove @user" in a private chat. */
async function manageApprovers(m: Message, text: string) {
  const names = [...text.matchAll(/@?([A-Za-z][A-Za-z0-9_]{3,31})/g)].map(x => x[1]).filter(n => !/^(add|remove|approvers?)$/i.test(n))
  const by = m.from!.username!
  const reply = (t: string) => tg('sendMessage', { chat_id: m.chat.id, text: t, parse_mode: 'HTML' })
  if (/^\/approvers\b/i.test(text)) return reply(await approverListText())
  const current = await approvers()
  if (/^\/remove\b/i.test(text)) {
    const gone: string[] = [], fixed: string[] = []
    for (const n of names) {
      const a = current.find(c => c.key === n.toLowerCase())
      if (!a) continue
      if (a.main) { fixed.push(a.name); continue }
      await Setting.updateOne({ key: LIST }, { $pull: { value: { name: a.name } } })
      await Setting.updateOne({ key: 'telegram:approvers' }, { $unset: { [`value.${a.key}`]: 1 } })
      gone.push(a.name)
    }
    return reply(`${gone.length ? `🗑 Removed ${gone.map(n => `@${esc(n)}`).join(', ')}.` : 'Nobody was removed.'}${fixed.length ? `\n${fixed.map(n => `@${esc(n)}`).join(', ')} ${fixed.length === 1 ? 'is a main approver' : 'are main approvers'} and can only be changed in MARQ settings (Vercel).` : ''}\n\n${await approverListText()}`)
  }
  const fresh = names.filter(n => !current.some(c => c.key === n.toLowerCase()))
  if (!names.length) return reply('Send the @username of the faculty member to add as an approver, e.g. <code>@username</code>.')
  for (const n of fresh) await Setting.updateOne({ key: LIST }, { $push: { value: { name: n, by, at: new Date() } } }, { upsert: true })
  const ack = `${fresh.length ? `✅ Added ${fresh.map(n => `@${esc(n)}`).join(', ')} as approver${fresh.length === 1 ? '' : 's'}.` : 'They are already approvers.'}\n\n${await approverListText()}`
  await reply(ack)
  // let the other approvers know
  if (fresh.length) for (const [k, id] of Object.entries(await approverChats())) if (k !== by.toLowerCase()) await tg('sendMessage', { chat_id: id, text: `ℹ️ @${esc(by)} added ${fresh.map(n => `@${esc(n)}`).join(', ')} as MARQ drive approver${fresh.length === 1 ? '' : 's'}.`, parse_mode: 'HTML' }).catch(() => null)
}

export const esc = (s: string) => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!)
const nameOf = (u?: User) => (u ? [u.first_name, u.last_name].filter(Boolean).join(' ') || (u.username ? `@${u.username}` : 'someone') : 'someone')
const msgLink = (m: Message) => (m.chat.username ? `https://t.me/${m.chat.username}/${m.message_id}` : String(m.chat.id).startsWith('-100') ? `https://t.me/c/${String(m.chat.id).slice(4)}/${m.message_id}` : '')

/** Cheap check before spending an AI call: does this message look like a job / drive post at all? */
const DRIVE_WORDS = /\b(hiring|hire|intern(ship)?s?|drives?|roles?|positions?|openings?|vacanc(y|ies)|ctc|lpa|stipend|salary|package|apply|applications?|registration|register|eligib(le|ility)|batch|deadline|jobs?|recruit(ment|ing)?|placements?|off[- ]?campus|on[- ]?campus|sde|engineer|developer|analyst|trainee|fresher)\b/i

export async function handleUpdate(u: Update) {
  if (!telegramEnabled()) return
  await db()
  if (u.callback_query) return onButton(u.callback_query)
  const m = u.message
  if (!m) return
  // one line per message so problems can be traced in Vercel logs (no message text)
  console.info(JSON.stringify({ event: 'telegram.message', chat: m.chat.type, user: m.from?.username ?? (m.sender_chat ? 'anonymous' : 'no-username'), approver: await isApprover(m.from), command: (m.text ?? '').startsWith('/') ? (m.text ?? '').split(/\s/)[0] : undefined }))
  if (m.chat.type === 'private') return onPrivate(m)
  if (m.chat.type === 'group' || m.chat.type === 'supergroup') return onGroupPost(m)
}

async function onPrivate(m: Message) {
  const text = (m.text ?? '').trim()
  if (await isApprover(m.from)) {
    const key = m.from!.username!.toLowerCase()
    await Setting.updateOne({ key: 'telegram:approvers' }, { $set: { [`value.${key}`]: m.chat.id } }, { upsert: true })
    if (m.reply_to_message && text && !text.startsWith('/')) {
      if (isMain(m.from) && (await (await import('./telegram-reports')).shareChange(m.chat.id, m.from!.username!, m.reply_to_message.message_id, text))) return
      return addDetails(m)
    }
    if (/^\/(add|remove|approvers)\b/i.test(text) || /^(@[A-Za-z][A-Za-z0-9_]{3,31}[\s,]*)+$/.test(text)) return manageApprovers(m, text)
    if (text.startsWith('/start')) await tg('sendMessage', { chat_id: m.chat.id, text: `✅ You are a MARQ drive approver.\n\nWhen a faculty member posts a drive in the group, I will read it and send it here. Tap Approve to put it on MARQ, or Ignore.\n\nIf a post was missed, forward it to me here (or paste its text).${isMain(m.from) ? '\n\n📊 Reports: ask in plain words, e.g. “form filling status”, “drive status for NCR”, “placement stats”. Add “to the group” to share the form status in the group (you get a preview first).' : ''}\n\nTo add another approver, send their @username here. /approvers shows the list.` })
    else if (!text.startsWith('/')) {
      // main approvers: plain questions are report requests (a forwarded post or a job link is still read as a drive)
      const link = /https?:\/\//.test(text)
      if (isMain(m.from) && !m.forward_origin && !link && text && (await (await import('./telegram-reports')).reportRequest(m.chat.id, m.from!.username!, text))) return
      // a post the group reading missed: forwarded or pasted here by an approver
      const reply = (t: string) => tg('sendMessage', { chat_id: m.chat.id, text: t })
      const post = postText(m)
      if (post.replace(/\s/g, '').length < 20) return reply(m.text ? 'Forward a drive post to me, or paste its text or job link, and I will read it.' : 'I can only read text and links, not photos or files. Please paste the text of the post here.')
      const result = await readPost(m, post, `<b>a message from @${esc(m.from!.username!)}</b>`, nameOf(m.from))
      if (result === 'nothing') return reply('I could not find a company and role in that. Paste the full text of the post.')
      if (result === 'same') return reply('Those drives are already on MARQ, and there is nothing new to update.')
    }
    return
  }
  if (text.startsWith('/start')) await tg('sendMessage', { chat_id: m.chat.id, text: 'Hi! I am the KLEF MARQ bot. I read drive posts in the placement group for the MARQ team — there is nothing to do here.' })
}

async function onGroupPost(m: Message) {
  const anonymousAdmin = m.sender_chat?.id === m.chat.id // an admin posting "as the group"
  // a group upgraded to a supergroup gets a new id: follow it
  if (m.migrate_to_chat_id) { await Setting.updateOne({ key: 'telegram:target', 'value.chatId': m.chat.id }, { $set: { 'value.chatId': m.migrate_to_chat_id } }); return }
  // remember when the group is chatting, so the daily posts land when people are reading
  await Setting.updateOne({ key: `telegram:activity:${m.chat.id}` }, { $push: { value: { $each: [Date.now()], $slice: -40 } } }, { upsert: true })
  if (/^\/marq_here(@\w+)?\b/.test(m.text ?? '')) {
    // an approver, or a group admin posting anonymously ("as the group")
    if (!(await isApprover(m.from)) && !anonymousAdmin) {
      await tg('sendMessage', { chat_id: m.chat.id, ...(m.message_thread_id && m.is_topic_message ? { message_thread_id: m.message_thread_id } : {}), reply_parameters: { message_id: m.message_id }, text: 'Only MARQ approvers can use /marq_here.' }).catch(() => null)
      return
    }
    const threadId = m.is_topic_message ? m.message_thread_id : undefined
    await Setting.updateOne({ key: 'telegram:target' }, { $set: { value: { chatId: m.chat.id, threadId, title: m.chat.title } } }, { upsert: true })
    await tg('setMessageReaction', { chat_id: m.chat.id, message_id: m.message_id, reaction: [{ type: 'emoji', emoji: '👍' }] }).catch(e => console.error('telegram reaction failed', String(e)))
    if (anonymousAdmin) return
    await tg('sendMessage', { chat_id: m.from!.id, text: `✅ Daily MARQ updates will be posted in “${m.chat.title ?? 'this group'}”${threadId ? ' (this topic)' : ''}.` }).catch(() => null)
    return
  }
  // every post that is not read leaves one line in the logs with the reason (no message text)
  const skip = (reason: string) => console.info(JSON.stringify({ event: 'telegram.skipped', reason, message: m.message_id }))
  if (m.from?.is_bot && !anonymousAdmin) return skip('sent by a bot')
  const text = postText(m)
  const size = text.replace(/\s/g, '').length, link = /https?:\/\//.test(text)
  if (size < 20) return skip(text ? 'too short' : 'no text (photo, file or service message)')
  if (!DRIVE_WORDS.test(text) && !link) return skip('does not look like a job post')

  const status = async (userId: number) => (await tg<{ status: string }>('getChatMember', { chat_id: m.chat.id, user_id: userId }).catch(e => { console.warn('telegram member check failed', String(e)); return null }))?.status
  const trusted = anonymousAdmin || (await isApprover(m.from)) || (!!m.from && ['creator', 'administrator'].includes((await status(m.from.id)) ?? ''))
  // the group (and topic) set with /marq_here: read job posts from anyone, because an approver decides anyway and Telegram
  // does not always let a normal-member bot see who is an admin. Short chat without a link ("anyone applied for SDE?") is left out.
  const target = await groupTarget()
  const ours = target?.chatId === m.chat.id && (target.threadId ?? 0) === (m.is_topic_message ? m.message_thread_id ?? 0 : 0)
  if (!trusted && !ours) return skip('sender is not a group admin, and this is not the MARQ group/topic')
  if (!trusted && !link && size < 80) return skip('short message from a member')
  if (target?.chatId !== m.chat.id) {
    // any other group: at least one approver must be in it
    const inGroup = (await Promise.all(Object.values(await approverChats()).map(status))).some(s => s && !['left', 'kicked'].includes(s))
    if (!inGroup) return skip('no approver in this group')
  }
  await readPost(m, text, `<b>${esc(m.chat.title ?? 'the group')}</b> · from ${esc(anonymousAdmin ? m.chat.title ?? 'an admin' : nameOf(m.from))}${msgLink(m) ? ` · <a href="${msgLink(m)}">open post</a>` : ''}`, anonymousAdmin ? m.chat.title ?? 'an admin' : nameOf(m.from))
}

/** Text of a post, with the links hidden behind words. */
function postText(m: Message) {
  const links = [...(m.entities ?? []), ...(m.caption_entities ?? [])].filter(e => e.type === 'text_link' && e.url).map(e => e.url!)
  return [(m.text ?? m.caption ?? '').trim(), ...links].filter(Boolean).join('\n')
}

/** Read a post with AI and send the approvers the Approve / Add details / Ignore message. */
async function readPost(m: Message, text: string, where: string, fromName: string): Promise<'sent' | 'same' | 'nothing' | 'failed' | 'duplicate'> {
  const t0 = Date.now()
  const log = (result: string) => console.info(JSON.stringify({ event: 'telegram.post', result, message: m.message_id, ms: Date.now() - t0 }))
  const ids = Object.values(await approverChats())
  if (!ids.length) { console.warn(JSON.stringify({ event: 'telegram.noApprovers' })); return 'failed' }

  let post
  try {
    post = await TelegramPost.create({ chatId: m.chat.id, messageId: m.message_id, chatTitle: m.chat.title, fromId: m.from?.id, fromName, text: text.slice(0, 30_000) })
  } catch (e) {
    if ((e as { code?: number }).code === 11000) { log('duplicate'); return 'duplicate' } // Telegram re-sent the same message
    throw e
  }
  const dmAll = async (html: string, buttons?: unknown) => {
    const dms: { chatId: number; messageId: number }[] = []
    for (const id of ids) {
      const r = await tg<{ message_id: number }>('sendMessage', { chat_id: id, text: html, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...(buttons ? { reply_markup: buttons } : {}) }).catch(e => { console.error('telegram dm failed', e); return null })
      if (r) dms.push({ chatId: id, messageId: r.message_id })
    }
    return dms
  }

  if (!aiEnabled() || !(await rateLimit('telegram:ai', 60, 3600))) {
    await TelegramPost.updateOne({ _id: post._id }, { status: 'failed', note: 'AI not available' })
    await dmAll(`⚠️ A drive post in ${where} could not be read (AI not available right now). Add it on MARQ → Job Opportunities → AI import.`)
    log('AI not available')
    return 'failed'
  }
  // a short post with a link: read the job page too
  let source = text, single: { url: string; title: string } | undefined
  const url = text.match(/https?:\/\/\S+/)?.[0]
  if (url && text.replace(/https?:\/\/\S+/g, '').trim().length < 400) {
    const page = await readJobPage(url).catch(() => '')
    source += `\n\nJOB PAGE (${url}):\n${page.slice(0, 15_000)}`
    // only a link (and a few words): the link is ONE job — read just that one, not the page's other listings
    if (page && text.replace(/https?:\/\/\S+/g, '').trim().length < 60) single = { url, title: page.replace(/^STRUCTURED JOB DATA:[\s\S]*?\n\n/, '').split('\n')[0].trim().slice(0, 200) }
  }

  let items: PlanItem[], model = ''
  try {
    const found = await findDrives(source, { single, budgetMs: Math.max(15_000, 45_000 - (Date.now() - t0)) }) // must finish inside the 60 s limit
    model = found.model
    items = await planDrives(found.drives)
  } catch (e) {
    if (e instanceof AiError && /No company \+ role|Paste the text/.test(e.message)) { await TelegramPost.updateOne({ _id: post._id }, { status: 'nothing', note: e.message }); log('no drive found'); return 'nothing' }
    await TelegramPost.updateOne({ _id: post._id }, { status: 'failed', note: String((e as Error)?.message ?? e).slice(0, 300) })
    await dmAll(`⚠️ A drive post in ${where} could not be read (${esc(String((e as Error)?.message ?? 'error').slice(0, 120))}). Forward it to me again later, or use MARQ → Job Opportunities → AI import.`)
    log('failed')
    return 'failed'
  }
  const todo = items.filter(i => i.action !== 'same')
  if (!todo.length) { await TelegramPost.updateOne({ _id: post._id }, { status: 'nothing', model, items, note: 'Already on MARQ, no changes' }); log('already on MARQ'); return 'same' }

  const card = `🆕 <b>Drive post</b> in ${where}\n\n${describe(items)}`
  const dms = await dmAll(pendingText(card, items), buttons(String(post._id)))
  await TelegramPost.updateOne({ _id: post._id }, { status: 'pending', model, items, card, dms, source: source.slice(0, 45_000), single, head: `🆕 <b>Drive post</b> in ${where}` })
  log(dms.length ? 'sent to approvers' : 'no approver could be messaged')
  return dms.length ? 'sent' : 'failed'
}

const FIELD: Record<string, string> = { ctcText: 'package', ctc: 'CTC (LPA)', deadline: 'deadline', location: 'location', skills: 'skills', eligibility: 'eligibility', process: 'process', description: 'description', link: 'link' }
/** What a new drive still lacks that students usually need. */
function missing(it: PlanItem) {
  if (it.action !== 'create') return []
  return [!it.set.ctcText && 'stipend / CTC', !it.set.deadline && 'deadline', !it.set.eligibility && 'eligibility'].filter(Boolean) as string[]
}
function describe(items: PlanItem[]) {
  const day = (v: unknown) => (v ? new Date(v as string).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }) : '')
  const lines = items.slice(0, 25).map(it => {
    const head = `<b>${esc(it.company)} — ${esc(it.role)}</b>`
    if (it.action === 'create') {
      const extra = [it.set.ctcText as string, it.set.deadline ? `apply by ${day(it.set.deadline)}` : ''].filter(Boolean).map(x => esc(String(x))).join(' · ')
      const miss = missing(it)
      return `🟢 New drive${it.newCompany ? ' + new company' : ''}: ${head}${extra ? `\n     ${extra}` : ''}${miss.length ? `\n     ⚠️ Missing: ${miss.join(', ')}` : ''}${it.similar ? `\n     <i>(MARQ already has “${esc(it.similar.role)}” — this is added as a separate drive)</i>` : ''}`
    }
    if (it.action === 'update') return `🟡 Update: ${head}\n${it.changes.slice(0, 5).map(c => `     ${esc(FIELD[c.field] ?? c.field)}: ${esc(c.from.slice(0, 40))} → ${esc(c.to.slice(0, 60))}`).join('\n')}`
    return `⚪ No change: ${head}`
  })
  return lines.join('\n') + (items.length > 25 ? `\n… and ${items.length - 25} more` : '')
}

async function onButton(cq: Callback) {
  const [, act, id] = (cq.data ?? '').split(':')
  const answer = (text: string) => tg('answerCallbackQuery', { callback_query_id: cq.id, text, show_alert: text.length > 60 }).catch(() => null)
  if (['g', 'h', 'x'].includes(act)) {
    // a report preview for the group: only main approvers
    if (!isMain(cq.from) || !/^[a-f0-9]{12}$/.test(id ?? '')) return answer('Only the main MARQ approvers can do this.')
    try { return answer(await (await import('./telegram-reports')).shareButton(cq.from.id, cq.from.username!, act, id)) } catch (e) { console.error('telegram share failed', e); return answer('Sending failed — please try again in a minute.') }
  }
  if (!['a', 'i', 'e'].includes(act) || !/^[a-f0-9]{24}$/.test(id ?? '')) return answer('Unknown button.')
  if (!(await isApprover(cq.from))) return answer('Only the MARQ approvers can do this.')
  if (act === 'e') {
    const p = await TelegramPost.findOne({ _id: id, status: 'pending' }).select('items').lean()
    if (!p) return answer('This post is already handled.')
    const items = ((p.items ?? []) as PlanItem[]).filter(i => i.action !== 'same')
    const miss = [...new Set(items.flatMap(missing))]
    const ask = await tg<{ message_id: number }>('sendMessage', {
      chat_id: cq.from.id, parse_mode: 'HTML',
      text: `✏️ <b>Reply to this message</b> with the details to add or correct for:\n${items.slice(0, 10).map(i => `• ${esc(i.company)} — ${esc(i.role)}`).join('\n')}${miss.length ? `\n\nMissing: ${esc(miss.join(', '))}` : ''}\n\n<i>Example: Stipend 50K/month, CTC 12 LPA, apply by 5 Dec 2026, B.Tech CSE/IT 2027 batch</i>`,
      reply_markup: { force_reply: true, input_field_placeholder: 'Stipend …, deadline …, eligibility …' },
    })
    await TelegramPost.updateOne({ _id: id }, { $push: { asks: { chatId: cq.from.id, messageId: ask.message_id } } })
    return answer('Reply with the details')
  }
  const by = `@${cq.from.username}`
  const post = await TelegramPost.findOneAndUpdate({ _id: id, status: 'pending' }, { $set: { status: act === 'a' ? 'approved' : 'ignored', decidedBy: by, decidedAt: new Date() } }, { returnDocument: 'after' }).lean()
  if (!post) {
    const p = await TelegramPost.findById(id).select('status decidedBy').lean()
    return answer(p ? `Already ${p.status}${p.decidedBy ? ` by ${p.decidedBy}` : ''}.` : 'This post is no longer available.')
  }
  let footer: string
  if (act === 'a') {
    try {
      const r = await applyDrives({ _id: undefined as unknown as Types.ObjectId, name: `Telegram ${by}` }, (post.items ?? []) as PlanItem[], 'telegram')
      footer = `✅ <b>Approved by ${esc(by)}</b> — ${r.created} new drive${r.created === 1 ? '' : 's'}${r.companies ? ` (${r.companies} new compan${r.companies === 1 ? 'y' : 'ies'})` : ''}, ${r.updated} updated on MARQ.${r.newDrives.length ? ' Students were notified.' : ''}`
      await TelegramPost.updateOne({ _id: post._id }, { result: footer.replace(/<[^>]+>/g, '') })
      // 👍 on the faculty's post = "it's on MARQ, set your status" (no extra message in the group)
      await tg('setMessageReaction', { chat_id: post.chatId, message_id: post.messageId, reaction: [{ type: 'emoji', emoji: '👍' }] }).catch(e => console.error('telegram reaction failed', e))
      await refreshPages()
    } catch (e) {
      await TelegramPost.updateOne({ _id: post._id }, { status: 'pending', $unset: { decidedBy: 1, decidedAt: 1 } })
      console.error('telegram approve failed', e)
      return answer('Saving on MARQ failed — please try again in a minute.')
    }
  } else footer = `❌ <b>Ignored by ${esc(by)}</b> — nothing was changed on MARQ.`
  for (const dm of post.dms ?? []) {
    await tg('editMessageText', { chat_id: dm.chatId, message_id: dm.messageId, text: `${post.card ?? ''}\n\n${footer}`, parse_mode: 'HTML', link_preview_options: { is_disabled: true } }).catch(e => console.error('telegram edit failed', e))
  }
  return answer(act === 'a' ? 'Saved on MARQ ✅' : 'Ignored')
}

async function refreshPages() {
  try {
    const { revalidatePath } = await import('next/cache')
    for (const p of ['/jobs', '/me/jobs', '/placement', '/overview']) revalidatePath(p)
  } catch { /* outside Next (local poller) — nothing cached to refresh */ }
}

/** An approver replied with missing / corrected details: read the post again with them and refresh the approval message. */
async function addDetails(m: Message) {
  const ref = { chatId: m.chat.id, messageId: m.reply_to_message!.message_id }
  const post = await TelegramPost.findOne({ status: 'pending', $or: [{ asks: { $elemMatch: ref } }, { dms: { $elemMatch: ref } }] }).lean()
  if (!post) return tg('sendMessage', { chat_id: m.chat.id, text: 'That drive post is already handled (approved or ignored).' })
  const by = `@${m.from!.username}`
  const extra = [...(post.extra ?? []), (m.text ?? '').trim().slice(0, 2000)]
  let items: PlanItem[]
  try {
    const found = await findDrives(`${post.source ?? post.text ?? ''}\n\nDETAILS ADDED BY THE PLACEMENT OFFICER (correct; they override the post above):\n${extra.join('\n')}`, { single: post.single?.url ? { url: post.single.url, title: post.single.title ?? '' } : undefined })
    items = await planDrives(found.drives)
  } catch (e) {
    return tg('sendMessage', { chat_id: m.chat.id, text: `Couldn't read that (${String((e as Error)?.message ?? 'error').slice(0, 120)}). Try again, or tap ✅ Approve to save it as it is.` })
  }
  const head = (post as { head?: string }).head ?? '🆕 <b>Drive post</b>'
  const card = `${head}\n\n${describe(items)}\n\n✏️ <i>Details added by ${esc(by)}</i>`
  // still pending? (someone may have approved meanwhile)
  const r = await TelegramPost.updateOne({ _id: post._id, status: 'pending' }, { items, card, extra })
  if (!r.modifiedCount) return tg('sendMessage', { chat_id: m.chat.id, text: 'That drive post was handled meanwhile — nothing changed.' })
  for (const dm of post.dms ?? []) {
    await tg('editMessageText', { chat_id: dm.chatId, message_id: dm.messageId, text: pendingText(card, items), parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: buttons(String(post._id)) }).catch(e => console.error('telegram edit failed', e))
  }
  return tg('sendMessage', { chat_id: m.chat.id, text: '✅ Updated — check the drive message above and tap Approve.' })
}
