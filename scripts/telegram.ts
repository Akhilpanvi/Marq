/* Telegram bot helper.
   npx tsx scripts/telegram.ts webhook https://marq.klef.me   → point the bot at MARQ
   npx tsx scripts/telegram.ts poll                           → local testing: no webhook, read updates here
   npx tsx scripts/telegram.ts tick [morning|evening|weekly|lastcall] → post now (testing)
   npx tsx scripts/telegram.ts info                           → bot + webhook status */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
// run outside Next: 'server-only' would refuse to load, so stand it in with an empty module
const req = createRequire(import.meta.url)
req.cache[req.resolve('server-only')] = { exports: {} } as never
for (const line of readFileSync('.env.local', 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const { tg, handleUpdate, webhookSecret } = await import('../lib/telegram')
const [cmd, arg] = process.argv.slice(2)
const allowed = ['message', 'callback_query']

if (cmd === 'webhook') {
  if (!arg?.startsWith('https://')) throw new Error('Give the site URL, e.g. https://marq.klef.me')
  await tg('setWebhook', { url: `${arg.replace(/\/$/, '')}/api/telegram`, secret_token: webhookSecret(), allowed_updates: allowed, drop_pending_updates: false })
  console.log('Webhook set →', `${arg.replace(/\/$/, '')}/api/telegram`)
} else if (cmd === 'tick') {
  // tick            → what the 15-minute timer would do now
  // tick morning | evening | weekly | lastcall → post that message now (testing)
  const { db } = await import('../lib/db')
  const { tick } = await import('../lib/telegram-digest')
  await db()
  console.log(await tick(arg as never))
} else if (cmd === 'poll') {
  await tg('deleteWebhook', {})
  console.log('Polling Telegram (Ctrl+C to stop) — DB:', process.env.MONGODB_URI?.replace(/\/\/[^@]*@/, '//***@'))
  let offset = 0
  for (;;) {
    const ups = await tg<{ update_id: number }[]>('getUpdates', { offset, timeout: 30, allowed_updates: allowed }).catch(async e => { console.error(String(e)); await new Promise(r => setTimeout(r, 5000)); return [] })
    for (const u of ups) {
      offset = u.update_id + 1
      const t = Date.now()
      const um = (u as { message?: { chat: { type: string; title?: string }; from?: { username?: string; first_name?: string }; text?: string } }).message
      if (um) console.log('  from', um.from?.username ? `@${um.from.username}` : `(no username: ${um.from?.first_name})`, 'in', um.chat.type, um.chat.title ?? '', '|', (um.text ?? '').slice(0, 40))
      await handleUpdate(u as never).catch(e => console.error('update failed', e))
      console.log(new Date().toLocaleTimeString(), 'handled', Object.keys(u).filter(k => k !== 'update_id').join(','), `${Date.now() - t}ms`)
    }
  }
} else {
  const me = await tg<{ username: string; first_name: string }>('getMe', {})
  const wh = await tg<{ url: string; pending_update_count: number; last_error_message?: string }>('getWebhookInfo', {})
  console.log(`${me.first_name} @${me.username}`, '| webhook:', wh.url || 'none', '| pending:', wh.pending_update_count, wh.last_error_message ? `| last error: ${wh.last_error_message}` : '')
}
process.exit(0)
