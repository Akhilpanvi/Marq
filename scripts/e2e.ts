// End-to-end test of every role through the real UI, against a throwaway database.
//   npm run test:e2e        (builds nothing; expects `next build` to have run)
// Starts `next start` on :3200 with MONGODB_URI=…/marq_test, drops that DB first, and never touches marq_dev.
import assert from 'node:assert/strict'
import { spawn, execSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import mongoose from 'mongoose'
import { createServer } from 'node:http'
import { chromium, type Page } from 'playwright-core'

const PORT = 3200
const BASE = `http://localhost:${PORT}`
const DB = 'mongodb://127.0.0.1:27017/marq_test'
const PW = 'Correct-Horse-42'
const SA = { email: 'sa@marq.test', pw: 'Super-Admin-Pass-1' }
const tmp = mkdtempSync(join(tmpdir(), 'marq-e2e-'))
const env = { ...process.env, MONGODB_URI: DB, APP_URL: BASE, NODE_ENV: 'production', PORT: String(PORT), SUPERADMIN_EMAIL: SA.email, SUPERADMIN_PASSWORD: SA.pw, SMTP_HOST: '', CRON_SECRET: 'test-cron', REGISTRATION_SHOW_LINK: 'true', LOGIN_RATE_LIMIT: '500',
  // AI: a stand-in Gemini on :3299 (first model always busy → proves the fallback), and job pages to read
  GEMINI_API_KEY: 'test-key', GEMINI_BASE_URL: 'http://127.0.0.1:3299', GEMINI_MODELS: 'busy-model,mock-model', AI_FETCH_ALLOW_LOCAL: '1' } as NodeJS.ProcessEnv
// whichever headless shell is installed (npx playwright-core install --only-shell chromium)
const pw = join(homedir(), 'Library/Caches/ms-playwright')
const shellDir = readdirSync(pw).filter(d => d.startsWith('chromium_headless_shell')).sort().at(-1) ?? ''
const chrome = process.env.CHROME ?? join(pw, shellDir, readdirSync(join(pw, shellDir)).find(d => d.startsWith('chrome-')) ?? '', 'chrome-headless-shell')

let passed = 0
async function step(name: string, fn: () => Promise<void>) {
  process.stdout.write(`• ${name} … `)
  await fn()
  passed++
  console.log('ok')
}

// ── stand-in Gemini (Interactions API) + job pages ──
const aiCalls: { model: string; input: string }[] = []
const DRAFTS: Record<string, unknown> = {
  payments: { role: 'Software Engineering Intern', description: 'Build and test backend services in Java and Go and write SQL for reporting.', skills: ['Java', 'Go', 'SQL'], eligibility: 'B.Tech 2027, CSE/IT/ECE, CGPA 7.5+', process: 'Online test → Technical × 2 → HR', location: '', type: 'Internship', stipend: '60K', ctc: '', ctcLpa: 0, deadline: '2026-12-15', notFound: ['location', 'ctc'] },
  data: { role: 'Data Analyst Intern', description: 'Analyse product data and build dashboards for the growth team.', skills: ['SQL', 'Python', 'Tableau'], eligibility: '2027 graduates, any branch', process: 'Online test → Interview', location: 'Hyderabad', type: 'Internship', stipend: '40K', ctc: '8L', ctcLpa: 8, deadline: '', notFound: ['deadline'] },
}
const mock = createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    if (req.method === 'GET' && req.url?.startsWith('/jd/data')) {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end(`<html><head><script type="application/ld+json">{"@type":"JobPosting","title":"Data Analyst Intern"}</script></head><body><nav>menu</nav><h1>Data Analyst Intern</h1><p>${'Analyse product data and build dashboards for the growth team. Skills: SQL, Python, Tableau. Location: Hyderabad. Stipend 40K. '.repeat(4)}</p></body></html>`)
    }
    if (req.method === 'POST' && req.url === '/v1beta/interactions') {
      const j = JSON.parse(body || '{}')
      aiCalls.push({ model: j.model, input: String(j.input ?? '') })
      if (req.headers['x-goog-api-key'] !== 'test-key') { res.writeHead(401); return res.end('{}') }
      if (j.model === 'busy-model') { res.writeHead(503, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'busy-model is currently experiencing high demand', code: 'service_unavailable' } })) }
      const draft = /list EVERY job opening/.test(j.input)
        ? { drives: [
            { company: 'Acme Corp', role: 'Software Engineer', stipend: '50K', ctc: '15L', ctcLpa: 15, deadline: '', location: '', type: '', skills: [], eligibility: '', process: '', description: '', link: '' },
            { company: 'Initech', role: 'Backend Intern', stipend: '45K', ctc: '18L', ctcLpa: 18, deadline: '2026-12-20', location: 'Bengaluru', type: 'Internship', skills: ['Node.js'], eligibility: '', process: '', description: '', link: '' },
            { company: 'Acme Corp', role: 'Software Engineer II', stipend: '', ctc: '30L', ctcLpa: 30, deadline: '', location: '', type: 'Full-time', skills: [], eligibility: '', process: '', description: '', link: '' },
            { company: 'Acme Corp Careers', role: 'QA Engineer', stipend: '', ctc: '9L', ctcLpa: 9, deadline: '', location: '', type: 'Full-time', skills: [], eligibility: '', process: '', description: '', link: '' },
          ] }
        : /Data Analyst/.test(j.input) ? DRAFTS.data : DRAFTS.payments
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ id: 'x', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(draft) }] }] }))
    }
    res.writeHead(404); res.end()
  })
}).listen(3299)

await mongoose.connect(DB)
await mongoose.connection.dropDatabase()
execSync('npx tsx scripts/seed.ts', { env, stdio: 'ignore' })
const server = spawn('npx', ['next', 'start', '-p', String(PORT)], { env, stdio: ['ignore', 'pipe', 'pipe'] })
let serverLog = ''
server.stdout.on('data', d => (serverLog += d))
server.stderr.on('data', d => (serverLog += d))
for (let i = 0; i < 60; i++) {
  try { if ((await fetch(`${BASE}/api/health`)).ok) break } catch {}
  await new Promise(r => setTimeout(r, 500))
}
const browser = await chromium.launch({ executablePath: chrome })

async function login(email: string, pw = PW) {
  const ctx = await browser.newContext({ baseURL: BASE, acceptDownloads: true })
  const p = await ctx.newPage()
  await p.goto('/login')
  await p.fill('input[name=id]', email)
  await p.fill('input[name=password]', pw)
  await p.click('button:has-text("Sign in")')
  await p.waitForURL(u => !u.pathname.startsWith('/login'))
  return p
}
const dialog = (p: Page) => p.locator('dialog[open]')
async function open(p: Page, label: string | RegExp) {
  await p.getByRole('button', { name: label }).first().click()
  await dialog(p).waitFor()
  return dialog(p)
}
const toast = (p: Page, text: string | RegExp) => p.locator('[aria-live=polite]').getByText(text).first().waitFor({ timeout: 10_000 })
const errorShown = (p: Page, text: string | RegExp) => p.getByRole('alert').filter({ hasText: text }).first().waitFor({ timeout: 10_000 })

/** Streaming pages answer 200 even for notFound(); what matters is the not-found UI and no leaked data. */
async function blocked(p: Page, path: string, secret: string) {
  const r = await p.goto(path)
  const html = await p.content()
  assert.ok(r?.status() === 404 || /Page not found/.test(html), `${path} should be not found`)
  assert.ok(!html.includes(secret), `${path} leaked ${secret}`)
}

async function activate(link: string, pw = PW) {
  const ctx = await browser.newContext({ baseURL: BASE })
  const p = await ctx.newPage()
  await p.goto(link)
  await p.fill('input[name=next]', pw)
  await p.fill('input[name=confirm]', pw)
  await p.click('button:has-text("Set password")')
  await p.waitForURL(u => u.pathname === '/overview' || u.pathname === '/me')
  await ctx.close()
}

try {
  const sa = await login(SA.email, SA.pw)
  const staff: Record<string, string> = {
    'Admin Assistant': 'aa@marq.test', 'Training Administrator': 'ta@marq.test', 'Placement Administrator': 'pa@marq.test',
    Mentor: 'm1@marq.test', Trainer: 't1@marq.test', Director: 'dir@marq.test', Administrator: 'admin@marq.test',
  }

  await step('Super Admin creates one account per role and each activates via one-time link', async () => {
    // Administrator, Admin Assistant and Placement Administrator are now one role: Placement Admin
    const ROLE: Record<string, string> = { 'Admin Assistant': 'Placement Admin', 'Placement Administrator': 'Placement Admin', Administrator: 'Placement Admin' }
    for (const [label, email] of Object.entries(staff)) {
      const role = ROLE[label] ?? label
      await sa.goto('/users')
      const d = await open(sa, /New account/)
      await d.locator('input[name=name]').fill(`${label} User`)
      await d.locator('input[name=email]').fill(email)
      await d.locator('select[name=type]').selectOption(role === 'Mentor' ? 'mentor' : role === 'Trainer' ? 'trainer' : 'administrative')
      await d.locator('select[name=role]').selectOption({ label: role })
      await d.getByRole('button', { name: 'Create & invite' }).click()
      const link = await d.locator('input[readonly]').inputValue()
      assert.match(link, /\/activate\?token=/)
      await activate(link)
    }
    await sa.goto('/users')
    await sa.getByText('m1@marq.test').waitFor()
  })

  const ta = await login(staff['Training Administrator'])
  await step('Training Admin creates programme and two batches (trainer on Batch A)', async () => {
    await ta.goto('/training')
    let d = await open(ta, 'New programme')
    await d.locator('input[name=name]').fill('Top Notch Marquee 2026')
    await d.getByRole('button', { name: 'Create programme' }).click()
    await toast(ta, 'Programme saved')
    for (const [name, trainer] of [['Batch A', true], ['Batch B', false]] as const) {
      await ta.goto('/training')
      d = await open(ta, 'New batch')
      await d.locator('select[name=program]').selectOption({ label: 'Top Notch Marquee 2026' })
      await d.locator('input[name=name]').fill(name)
      if (trainer) await d.locator('select[name=trainers]').selectOption({ label: 'Trainer User' })
      await d.getByRole('button', { name: 'Create batch' }).click()
      await toast(ta, 'Batch saved')
    }
  })

  const aa = await login(staff['Admin Assistant'])
  const csv = join(tmp, 'students.csv')
  writeFileSync(csv, [
    'Registration Number,Full Name,University Email,Department,Batch,Mentor Email,Mobile Number',
    '2300030001,Asha Rao,2300030001@kluniversity.in,CSE,Batch A,m1@marq.test,9876543210',
    '2300030002,Bharat Kumar,2300030002@kluniversity.in,CSE,Batch A,,9876543211',
    '2300030003,Chitra Devi,2300030003@kluniversity.in,ECE,Batch B,m1@marq.test,',
    '2300030004,Dev Patel,2300030004@kluniversity.in,ECE,Batch B,,',
    '2300030001,Asha Duplicate,dup@kluniversity.in,CSE,,,',
    '2300030005,Bad Email,not-an-email,CSE,,,',
    '2300030006,Bad Batch,2300030006@kluniversity.in,CSE,Batch Z,,',
  ].join('\n'))

  await step('Admin Assistant imports students: preview flags duplicate, invalid email and unknown batch; confirm imports 4', async () => {
    await aa.goto('/students/import')
    await aa.setInputFiles('input[type=file]', csv)
    await aa.getByRole('button', { name: /Validate/ }).click()
    await aa.getByText('Duplicate registration number in this file').waitFor()
    await aa.getByText('University email is invalid').waitFor()
    await aa.getByText('Batch "Batch Z" does not exist').waitFor()
    const dl = aa.waitForEvent('download')
    await aa.getByRole('button', { name: 'Failed records' }).click()
    const failed = readFileSync(await (await dl).path(), 'utf8')
    assert.match(failed, /Batch ""Batch Z"" does not exist/)
    assert.doesNotMatch(failed, /password/i)
    await aa.getByRole('button', { name: /Confirm import \(4\)/ }).click()
    await toast(aa, 'Import complete: 4 added, 0 updated')
    await aa.goto('/students')
    for (const n of ['Asha Rao', 'Bharat Kumar', 'Chitra Devi', 'Dev Patel']) await aa.getByText(n).first().waitFor()
  })

  await step('Re-import with "update existing" updates instead of duplicating', async () => {
    await aa.goto('/students/import')
    await aa.setInputFiles('input[type=file]', csv)
    await aa.getByLabel(/Update existing students/).check()
    await aa.getByRole('button', { name: /Validate/ }).click()
    await aa.getByRole('button', { name: /Confirm import \(4\)/ }).click()
    await toast(aa, 'Import complete: 0 added, 4 updated')
    assert.equal(await mongoose.connection.collection('students').countDocuments(), 4)
  })

  const studentLinks = new Map<string, string>()
  await step('Admin Assistant creates student accounts in bulk; activation links download (no passwords)', async () => {
    await aa.goto('/students')
    await aa.getByLabel('Select all').check()
    await aa.getByRole('button', { name: /Create accounts/ }).click()
    await toast(aa, /Created 4 accounts/)
    const dl = aa.waitForEvent('download')
    await aa.getByRole('button', { name: /Activation links/ }).click()
    const text = readFileSync(await (await dl).path(), 'utf8')
    assert.doesNotMatch(text, /password/i)
    for (const line of text.split('\n').slice(1)) {
      const [reg, , link] = line.split(',').map(c => c.replace(/^"|"\r?$/g, '').replace(/"$/, ''))
      studentLinks.set(reg, link)
    }
    assert.equal(studentLinks.size, 4)
    for (const reg of ['2300030001', '2300030002', '2300030003']) await activate(studentLinks.get(reg)!)
  })

  await step('Admin Assistant cannot escalate: assigning Super Administrator is refused', async () => {
    await aa.goto('/users')
    const d = await open(aa, /New account/)
    await d.locator('input[name=name]').fill('Sneaky')
    await d.locator('input[name=email]').fill('sneaky@marq.test')
    assert.equal(await d.locator('select[name=role] option', { hasText: 'Super Administrator' }).count(), 1)
    await d.locator('select[name=role]').selectOption({ label: 'Super Administrator' })
    await d.getByRole('button', { name: 'Create & invite' }).click()
    await errorShown(aa, /cannot assign the Super Administrator role/)
  })

  const ids = Object.fromEntries((await mongoose.connection.collection('students').find().toArray()).map(s => [s.regNo, String(s._id)]))

  await step('Training Admin schedules a session and marks attendance; correction requires a reason and keeps history', async () => {
    await ta.goto('/training')
    const d = await open(ta, /Schedule session/)
    await d.locator('input[name=title]').fill('Arrays & Hashing')
    await d.locator('select[name=batch]').selectOption({ label: 'Batch A' })
    await d.locator('input[name=date]').fill(new Date(Date.now() - 86400_000).toISOString().slice(0, 10))
    await d.locator('input[name=topics]').fill('arrays, hashing')
    await d.getByRole('button', { name: 'Schedule' }).click()
    await toast(ta, 'Session saved')
    await ta.goto('/training')
    await ta.getByRole('link', { name: 'Arrays & Hashing' }).click()
    await ta.getByLabel('Asha Rao present').check()
    await ta.getByLabel('Bharat Kumar absent').check()
    await ta.getByRole('button', { name: 'Save attendance' }).click()
    await toast(ta, 'Saved: 2 marked')
    await ta.getByLabel('Bharat Kumar late').check()
    await ta.getByRole('button', { name: 'Save attendance' }).click()
    await errorShown(ta, 'Enter a reason for the correction')
    await ta.fill('input[name=reason]', 'Arrived after roll call, verified by trainer')
    await ta.getByRole('button', { name: 'Save attendance' }).click()
    await toast(ta, '1 corrected')
    await ta.reload()
    await ta.getByText('absent→late: Arrived after roll call').waitFor()
  })

  await step('Training Admin creates assessments and enters marks (AB = absent); ranking shown', async () => {
    for (const [name, cat, max, batch] of [['Coding Test 1', 'Coding', '50', 'Batch A'], ['Aptitude 1', 'Aptitude', '100', '']] as const) {
      await ta.goto('/assessments')
      const d = await open(ta, /New assessment/)
      await d.locator('input[name=name]').fill(name)
      await d.locator('select[name=category]').selectOption(cat)
      await d.locator('input[name=maxMarks]').fill(max)
      await d.locator('input[name=date]').fill(new Date(Date.now() - 2 * 86400_000).toISOString().slice(0, 10))
      if (batch) await d.locator('select[name=batches]').selectOption({ label: batch })
      await d.getByRole('button', { name: 'Create' }).click()
      await toast(ta, 'Assessment saved')
    }
    await ta.goto('/assessments')
    await ta.getByRole('link', { name: 'Coding Test 1' }).click()
    await ta.getByLabel('Marks for Asha Rao', { exact: true }).fill('40')
    await ta.getByLabel('Marks for Bharat Kumar', { exact: true }).fill('AB')
    await ta.getByRole('button', { name: 'Save marks' }).click()
    await toast(ta, 'Saved 2 results')
    await ta.getByLabel('Marks for Asha Rao', { exact: true }).fill('60')
    await ta.getByRole('button', { name: 'Save marks' }).click()
    await errorShown(ta, 'Marks must be between 0 and 50')
    await ta.goto('/assessments')
    await ta.getByRole('link', { name: 'Aptitude 1' }).click()
    for (const [n, v] of [['Asha Rao', '70'], ['Bharat Kumar', '55'], ['Chitra Devi', '80'], ['Dev Patel', '30']]) await ta.getByLabel(`Marks for ${n}`, { exact: true }).fill(v)
    await ta.getByRole('button', { name: 'Save marks' }).click()
    await toast(ta, 'Saved 4 results')
  })

  await step('Scores are computed from real data only (Asha: assessments 80 & 70, attendance 100, no coding profiles yet)', async () => {
    await ta.goto(`/performance`)
    const row = ta.locator('tr', { hasText: 'Asha Rao' })
    // assessments = 75, attendance = 100; coding/GitHub not linked → weights re-normalise: (75*20 + 100*15) / 35 = 85.7 → 86
    await row.getByText('86', { exact: true }).first().waitFor()
    await ta.goto(`/students/${ids['2300030004']}`)
    await ta.getByText('Link coding profiles').first().waitFor() // no coding data → "—" with a hint, not 0
  })

  await step('Trainer sees only their batch; other students 404 even by URL', async () => {
    const t1 = await login(staff.Trainer)
    await t1.goto('/students')
    await t1.getByText('Asha Rao').waitFor()
    assert.equal(await t1.getByText('Chitra Devi').count(), 0)
    await blocked(t1, `/students/${ids['2300030003']}`, 'Chitra')
    await t1.goto('/users')
    await t1.waitForURL('**/denied')
    await t1.context().close()
  })

  await step('Mentor sees only mentees, adds an evaluation; non-mentee 404', async () => {
    const m1 = await login(staff.Mentor)
    await m1.goto('/students')
    await m1.getByText('Asha Rao').waitFor()
    await m1.getByText('Chitra Devi').waitFor()
    assert.equal(await m1.getByText('Bharat Kumar').count(), 0)
    await blocked(m1, `/students/${ids['2300030002']}`, 'Bharat')
    await m1.goto(`/students/${ids['2300030001']}`)
    const d = await open(m1, /Add evaluation/)
    await d.locator('select[name=coding]').selectOption('4')
    await d.locator('textarea[name=strengths]').fill('Strong problem decomposition')
    await d.locator('textarea[name=recommendations]').fill('Practise graph problems weekly')
    await d.getByRole('button', { name: 'Save evaluation' }).click()
    await toast(m1, 'Evaluation saved')
    await m1.reload()
    await m1.getByText('Strong problem decomposition').first().waitFor()
    await m1.context().close()
  })

  const pa = await login(staff['Placement Administrator'])
  await step('Placement Admin adds a company and publishes an opportunity', async () => {
    await pa.goto('/companies')
    let d = await open(pa, /Add company/)
    await d.locator('input[name=name]').fill('Acme Corp')
    await d.locator('input[name=industry]').fill('Software')
    await d.getByRole('button', { name: 'Add company' }).click()
    await toast(pa, 'Company saved')
    await pa.goto('/jobs')
    d = await open(pa, /Publish opportunity/)
    await d.locator('select[name=company]').selectOption({ label: 'Acme Corp' })
    await d.locator('input[name=role]').fill('Software Engineer')
    await d.locator('input[name=ctc]').fill('12')
    await d.locator('input[name=deadline]').fill(new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10))
    await d.locator('input[name=skills]').fill('Java, DSA')
    await d.getByRole('button', { name: 'Save' }).click()
    await toast(pa, 'Opportunity saved')
  })

  const s1 = await login('2300030001@kluniversity.in')
  await step('New student must complete onboarding: coding profiles (checked live) then profile', async () => {
    await s1.waitForURL('**/onboarding')
    await s1.goto('/me') // gated
    await s1.waitForURL('**/onboarding')
    await s1.fill('input[name=leetcode]', 'lee215')
    await s1.fill('input[name=codechef]', 'this-user-does-not-exist-zz9')
    await s1.fill('input[name=github]', 'torvalds')
    await s1.getByRole('button', { name: 'Verify & continue' }).click()
    await errorShown(s1, /don’t exist: codechef/)
    await s1.fill('input[name=codechef]', 'gennady.korotkevich')
    await s1.getByRole('button', { name: 'Verify & continue' }).click()
    await toast(s1, 'Coding profiles verified')
    await s1.locator('input[name=phone]').waitFor({ timeout: 10_000 }) // step 3 opens without a refresh
    await s1.fill('input[name=phone]', '9876543210')
    await s1.fill('input[name=personalEmail]', 'asha.personal@example.com')
    await s1.fill('input[name=headline]', 'Aspiring backend engineer')
    await s1.fill('input[name=linkedin]', 'https://linkedin.com/in/example')
    await s1.fill('input[name=resume]', 'https://drive.google.com/file/d/example')
    await s1.fill('input[name=skills]', 'Java, DSA')
    await s1.getByRole('button', { name: 'Finish & open MARQ' }).click()
    await errorShown(s1, /at least 3 skills/)
    await s1.fill('input[name=skills]', 'Java, DSA, SQL')
    await s1.getByRole('button', { name: 'Finish & open MARQ' }).click()
    await s1.waitForURL('**/me')
  })

  await step('Student: dashboard, notifications, sees the drives banner', async () => {
    await s1.goto('/me')
    await s1.getByText('Welcome, Asha').waitFor()
    await s1.goto('/notifications')
    await s1.getByText('New opportunity: Acme Corp').waitFor()
    await s1.getByText('New mentor feedback').waitFor()
    await s1.goto('/me/jobs')
    await s1.getByText(/answered 0 of 1/).waitFor()
    await s1.locator('.card', { hasText: 'Software Engineer' }).getByTestId('drive-status-open').filter({ hasText: 'Set my status' }).waitFor()
  })

  await step('Student: self-added application with status history (nothing overwritten)', async () => {
    await s1.goto('/me/applications')
    const d = await open(s1, /Add application/)
    await d.locator('input[name=company]').fill('Globex')
    await d.locator('input[name=role]').fill('Data Analyst')
    await d.locator('input[name=source]').fill('LinkedIn')
    await d.getByRole('button', { name: 'Save application' }).click()
    await toast(s1, 'Application saved')
    await s1.goto('/me/applications')
    await s1.getByRole('link', { name: /Globex/ }).click()
    await s1.getByLabel('New status').selectOption('Written Test Scheduled')
    await s1.getByPlaceholder('Remarks (optional)').fill('Test on Friday')
    await s1.getByRole('button', { name: 'Update' }).click()
    await toast(s1, 'Status updated to Written Test Scheduled')
    await s1.reload()
    await s1.getByText('Test on Friday').waitFor()
    const app = await mongoose.connection.collection('applications').findOne({ company: 'Globex' })
    assert.deepEqual(app!.history.map((h: { to: string }) => h.to), ['Applied', 'Written Test Scheduled'])
  })

  const driveCard = () => s1.locator('.card', { hasText: 'Software Engineer' })
  const acmeApp = () => mongoose.connection.collection('applications').findOne({ company: 'Acme Corp' })
  const hist = (app: { history: { to: string }[] } | null) => app!.history.map(h => h.to)
  /** Opens the wizard on the Acme card, picks a plain-language choice and goes to the review screen. */
  async function chooseStatus(title: string | RegExp, note?: string) {
    // keep the 10-minute edit window open for the many quick steps below (the lock itself has its own step)
    await mongoose.connection.collection('applications').updateOne({ company: 'Acme Corp', editUntil: { $exists: true } }, { $set: { editUntil: new Date(Date.now() + 5 * 60_000) } }, { timestamps: false } as never)
    await driveCard().getByTestId('drive-status-open').click()
    const d = await dialog(s1).waitFor().then(() => dialog(s1))
    await d.getByText('Where are you with Acme Corp?').waitFor()
    await d.getByTestId('drive-choice').filter({ hasText: title }).click()
    if (note) await d.locator('input[name=remarks]').fill(note)
    await d.getByTestId('drive-review').click()
    await d.getByRole('heading', { name: /^Please (check before saving|double-check)/ }).waitFor()
    return d
  }
  async function saveAndDone(d: ReturnType<typeof dialog>) {
    await d.getByTestId('drive-save').click()
    await d.getByText('Saved', { exact: true }).first().waitFor({ timeout: 10_000 })
    await d.getByText('What happens next').waitFor()
    await d.getByTestId('drive-done').click()
    await dialog(s1).waitFor({ state: 'detached' })
  }

  await step('Drive status pop-up: choose in plain language, review, save', async () => {
    await s1.goto('/me/jobs')
    await s1.getByText(/answered 0 of 1/).waitFor()
    await driveCard().getByTestId('drive-status-open').click()
    let d = dialog(s1)
    await d.waitFor()
    await d.getByText('Where are you with Acme Corp?').waitFor()
    assert.ok((await d.getByTestId('drive-choice').count()) >= 5)
    assert.equal(await d.getByTestId('drive-choice').filter({ hasText: 'I accepted the offer' }).count(), 0, 'accept is only offered after an offer')
    assert.equal(await d.getByTestId('drive-choice').filter({ hasText: 'I declined the offer' }).count(), 0)
    await d.getByTestId('drive-choice').filter({ hasText: 'I applied — no reply yet' }).click()
    await d.getByTestId('drive-review').click()
    await d.getByText('Please check before saving').waitFor()
    await d.getByText("You're telling us:").or(d.getByText('You’re telling us:')).first().waitFor()
    await d.getByText(/applied/i).first().waitFor()
    await d.getByTestId('drive-save').click()
    await d.getByText('Saved', { exact: true }).first().waitFor({ timeout: 10_000 })
    await d.getByText('What happens next').waitFor()
    await d.getByTestId('drive-done').click()
    await d.waitFor({ state: 'detached' })
    await driveCard().getByTestId('drive-status-chip').filter({ hasText: 'Applied — waiting for a reply' }).waitFor()
    await s1.getByText(/answered all 1 drives/).waitFor({ timeout: 10_000 })
    assert.equal(await driveCard().getByTestId('drive-status-open').innerText().then(t => t.trim()), 'Update my status')
    const app = await acmeApp()
    assert.equal(app!.status, 'Applied - No Response')
    assert.equal(hist(app as never).at(-1), 'Applied - No Response')
    // the same drive cannot also be added by hand
    await s1.goto('/me/applications')
    const dd = await open(s1, /Add application/)
    await dd.locator('input[name=company]').fill('acme corp')
    await dd.locator('input[name=role]').fill('software engineer')
    await dd.getByRole('button', { name: 'Save application' }).click()
    await errorShown(s1, 'already exists')
  })

  await step('Move on later: update to online test then technical round; earlier updates listed', async () => {
    await s1.goto('/me/jobs')
    assert.equal(await driveCard().getByTestId('drive-status-open').innerText().then(t => t.trim()), 'Update my status')
    await saveAndDone(await chooseStatus('I wrote the online test'))
    await driveCard().getByTestId('drive-status-open').click()
    const d = dialog(s1)
    await d.waitFor()
    await d.getByText('Your earlier updates').click()
    await d.locator('details').filter({ hasText: 'Your earlier updates' }).getByText(/applied/i).first().waitFor()
    await d.getByTestId('drive-choice').filter({ hasText: 'I’m in the technical interview round' }).click()
    await d.getByTestId('drive-review').click()
    await saveAndDone(d)
    const app = await acmeApp()
    assert.equal(app!.status, 'Technical Interview Scheduled')
    assert.deepEqual(hist(app as never).slice(-3), ['Applied - No Response', 'Written Test Completed', 'Technical Interview Scheduled'])
    const csv = await (await sa.request.get('/api/reports/drives?format=csv')).text()
    assert.match(csv, /"Acme Corp","Software Engineer","Open","No","1","3"/)
  })

  await step('Not selected path, then back in the technical round', async () => {
    await s1.goto('/me/jobs')
    await saveAndDone(await chooseStatus('Not selected after the technical interview'))
    assert.equal((await acmeApp())!.status, 'Technical Round Rejected')
    await driveCard().getByTestId('drive-status-chip').filter({ hasText: /not selected/i }).waitFor()
    await saveAndDone(await chooseStatus('I’m in the technical interview round'))
    assert.equal((await acmeApp())!.status, 'Technical Interview Scheduled')
  })

  await step('Offer double-check: needs an explicit confirmation; staff are told', async () => {
    await s1.goto('/me/jobs')
    const d = await chooseStatus('I got the offer!')
    await d.getByText('Please double-check').waitFor()
    const save = d.getByTestId('drive-save')
    assert.equal(await save.isDisabled(), true, 'save must wait for the checkbox')
    assert.match((await save.innerText()).trim(), /Yes, save my offer/)
    await d.getByTestId('offer-confirm').check()
    assert.equal(await save.isDisabled(), false)
    await save.click()
    await toast(s1, /Congratulations/)
    await d.getByText('What happens next').waitFor()
    await d.getByTestId('drive-done').click()
    const app = await acmeApp()
    assert.equal(app!.status, 'Offered')
    const h = app!.history as { to: string; remark?: string; remarks?: string; note?: string }[]
    const offered = h.filter(x => x.to === 'Offered')
    assert.equal(offered.length, 1, 'exactly one Offered entry')
    assert.match(JSON.stringify(offered[0]), /confirmed/i)
    await pa.goto('/notifications')
    await pa.getByText(/^Offer reported:/).first().waitFor()
    assert.ok(await mongoose.connection.collection('auditlogs').findOne({ action: 'drive.offerReported' }))
  })

  await step('After an offer: student can accept it', async () => {
    await s1.goto('/me/jobs')
    // adding a note to an offer already on record: no second double-check, staff are not told again
    const offerNotes = () => mongoose.connection.collection('notifications').countDocuments({ title: /^Offer reported:/ })
    const before = await offerNotes()
    const n = await chooseStatus('I got the offer!', 'Offer letter received by mail')
    assert.equal(await n.getByTestId('offer-confirm').count(), 0)
    await saveAndDone(n)
    assert.equal(await offerNotes(), before, 'no duplicate offer notifications')
    await driveCard().getByTestId('drive-status-open').click()
    const d = dialog(s1)
    await d.waitFor()
    await d.getByTestId('drive-choice').filter({ hasText: 'I accepted the offer' }).waitFor()
    await d.getByTestId('drive-choice').filter({ hasText: 'I declined the offer' }).waitFor()
    await d.getByTestId('drive-choice').filter({ hasText: 'I accepted the offer' }).click()
    await d.getByTestId('drive-review').click()
    await saveAndDone(d)
    assert.equal((await acmeApp())!.status, 'Accepted')
  })

  await step('Waiting nudge: card strip, dashboard card, and the nudges cron (once only)', async () => {
    assert.equal((await fetch(`${BASE}/api/cron/nudges`)).status, 401)
    const apps = mongoose.connection.collection('applications')
    const tenDays = new Date(Date.now() - 10 * 86_400_000)
    // the edit window has ended: the card is locked and the reminder tells the student who to contact
    await apps.updateOne({ company: 'Acme Corp' }, { $set: { status: 'Applied - No Response', updatedAt: tenDays, editUntil: new Date(Date.now() - 60_000) }, $unset: { nudgedAt: '' } }, { timestamps: false } as never)
    await s1.goto('/me/jobs')
    await driveCard().getByTestId('drive-nudge').filter({ hasText: 'Heard anything from' }).filter({ hasText: 'Director or the IRP admin' }).waitFor()
    await s1.goto('/me')
    await s1.getByText('Drives waiting for news').first().waitFor()
    const r = await (await fetch(`${BASE}/api/cron/nudges`, { headers: { authorization: 'Bearer test-cron' } })).json()
    assert.ok(r.students >= 1, JSON.stringify(r))
    await s1.goto('/notifications')
    await s1.getByText('Any news from your drives?').first().waitFor()
    assert.ok((await apps.findOne({ company: 'Acme Corp' }))!.nudgedAt)
    const again = await (await fetch(`${BASE}/api/cron/nudges`, { headers: { authorization: 'Bearer test-cron' } })).json()
    assert.equal(again.students, 0, JSON.stringify(again))
  })

  await step('Edit window: 10 minutes to change a drive status, then locked; Director / IRP admin can reopen', async () => {
    const apps = mongoose.connection.collection('applications')
    const app = (await apps.findOne({ company: 'Acme Corp' }))!
    // locked: no button, a lock note, My Applications shows no status form
    await s1.goto('/me/jobs')
    await driveCard().getByTestId('drive-locked').filter({ hasText: 'Director or the IRP admin' }).waitFor()
    assert.equal(await driveCard().getByTestId('drive-status-open').count(), 0)
    await s1.goto(`/me/applications?open=${app._id}`)
    await s1.getByText(/This status is locked/).waitFor()
    assert.equal(await s1.getByRole('button', { name: 'Update', exact: true }).count(), 0)
    // staff see it is locked and reopen it
    await pa.goto(`/applications/${app._id}`)
    await pa.getByText('Locked for the student').waitFor()
    pa.once('dialog', d => d.accept())
    await pa.getByRole('button', { name: /Reopen for 10 min/ }).click()
    await toast(pa, /Reopened for 10 minutes/)
    assert.ok(+(await apps.findOne({ _id: app._id }))!.editUntil > Date.now())
    await s1.goto('/notifications')
    await s1.getByText('You can update Acme Corp again').first().waitFor()
    // a fresh window: the button is back with a countdown
    await s1.goto('/me/jobs')
    await driveCard().getByTestId('drive-window').filter({ hasText: 'You can change this for' }).waitFor()
    // the window ends while the pop-up is open: saving is refused by the server, nothing changes
    await chooseStatus('I wrote the online test')
    await apps.updateOne({ _id: app._id }, { $set: { editUntil: new Date(Date.now() - 1000) } }, { timestamps: false } as never)
    await dialog(s1).getByTestId('drive-save').click()
    await dialog(s1).getByRole('alert').filter({ hasText: 'locked' }).waitFor()
    assert.equal((await apps.findOne({ _id: app._id }))!.status, 'Applied - No Response')
    await dialog(s1).getByLabel('Close').click()
    // reopened again, a save works and tells the student about the window
    await apps.updateOne({ _id: app._id }, { $set: { editUntil: new Date(Date.now() + 5 * 60_000) } }, { timestamps: false } as never)
    await s1.goto('/me/jobs')
    await chooseStatus('I wrote the online test')
    await dialog(s1).getByTestId('drive-save').click()
    await dialog(s1).getByText(/Made a mistake\? You can change it for the next 10 minutes/).waitFor()
    assert.equal((await apps.findOne({ _id: app._id }))!.status, 'Written Test Completed')
  })

  await step('Archive drives: hidden from students, left out of counts; pick any drives in the pop-up; edits alert Director + IRP admin; auto-archive; unarchive', async () => {
    const apps = mongoose.connection.collection('applications'), jobs = mongoose.connection.collection('jobs')
    const app = (await apps.findOne({ company: 'Acme Corp' }))!
    // the Placement (IRP) admin archives the Acme drive by hand
    await pa.goto('/jobs')
    pa.once('dialog', d => d.accept())
    await pa.locator('tr', { hasText: 'Software Engineer' }).getByRole('button', { name: 'Archive' }).click()
    await toast(pa, /archived — hidden from students/)
    assert.ok((await jobs.findOne({ _id: app.job }))!.archivedAt)
    // students no longer see it or get asked about it
    await s1.goto('/me/jobs')
    assert.equal(await s1.locator('.card', { hasText: 'Software Engineer' }).count(), 0)
    // Overview: the answered count is over ACTIVE drives; the picker can still show the archived one
    await sa.goto('/overview')
    await sa.getByText(/Answered drive status · 0 active drives/).waitFor()
    await sa.getByText('View students').first().click()
    const d = dialog(sa)
    await d.getByRole('button', { name: /Active drives \(0\)/ }).waitFor()
    await d.getByRole('button', { name: 'Choose drives…' }).click()
    await d.locator('label', { hasText: 'Acme Corp · Software Engineer' }).locator('input[type=checkbox]').check()
    await d.getByRole('button', { name: /Show 1 drive/ }).click()
    await d.getByText('1 selected drives').or(d.getByText('Acme Corp · Software Engineer', { exact: true })).first().waitFor()
    await d.locator('section', { hasText: 'All drives answered' }).getByText('Asha Rao').waitFor()
    const xl = await sa.request.get(`/api/reports/driveAnswers?format=csv&drives=${app.job}`)
    assert.match(await xl.text(), /"All answered","2300030001","Asha Rao"/)
    await d.getByLabel('Close').click()
    // a student edit on the archived drive (from My Applications) alerts the Director and the IRP admin
    await apps.updateOne({ _id: app._id }, { $set: { editUntil: new Date(Date.now() + 5 * 60_000) } }, { timestamps: false } as never)
    await s1.goto(`/me/applications?open=${app._id}`)
    await s1.getByLabel('New status').selectOption('Technical Interview Scheduled')
    await s1.getByRole('button', { name: 'Update', exact: true }).click()
    await toast(s1, /Status updated/)
    await pa.goto('/notifications')
    await pa.getByText(/Archived drive updated: Asha Rao .* — Acme Corp/).first().waitFor()
    // finished drives archive themselves 4 weeks after the deadline (or after posting)
    const old = await jobs.insertOne({ company: (await jobs.findOne({ _id: app.job }))!.company, role: 'Old Drive', status: 'open', type: 'Full-time', skills: [], deadline: new Date(Date.now() - 30 * 86_400_000), archivedAt: null, createdAt: new Date(Date.now() - 40 * 86_400_000), updatedAt: new Date() })
    const r = await (await fetch(`${BASE}/api/cron/nudges`, { headers: { authorization: 'Bearer test-cron' } })).json()
    assert.ok(r.archived >= 1, JSON.stringify(r))
    const oldJob = (await jobs.findOne({ _id: old.insertedId }))!
    assert.ok(oldJob.archivedAt && oldJob.archivedAuto)
    await jobs.deleteOne({ _id: old.insertedId })
    // unarchive: the drive is back for students
    await pa.goto('/jobs')
    pa.once('dialog', d2 => d2.accept())
    await pa.locator('tr', { hasText: 'Software Engineer' }).getByRole('button', { name: 'Unarchive' }).click()
    await toast(pa, /active again/)
    await s1.goto('/me/jobs')
    await s1.locator('.card', { hasText: 'Software Engineer' }).first().waitFor()
  })

  await step('Coding profiles: student links a handle, gets points, rank and appears on both leaderboards', async () => {
    await s1.goto('/me/coding')
    await s1.fill('input[name=codeforces]', 'bad handle!')
    await s1.getByRole('button', { name: 'Save & sync' }).click()
    await errorShown(s1, "characters usernames can't contain")
    await s1.fill('input[name=codeforces]', 'tourist') // live public APIs
    await s1.fill('input[name=github]', 'torvalds')
    await s1.getByRole('button', { name: 'Save & sync' }).click()
    await toast(s1, 'Coding profiles saved and synced')
    await s1.reload()
    await s1.getByText('Current rating').first().waitFor()
    // GitHub's unauthenticated quota (60/h) can run out after many runs — that is the outside world, not MARQ: warn instead of failing
    const gh = await s1.getByText('Public repos').waitFor({ timeout: 15_000 }).then(() => true, () => false)
    if (!gh) {
      const left = (await (await fetch('https://api.github.com/rate_limit')).json().catch(() => null))?.resources?.core?.remaining
      if (left !== 0) throw new Error('GitHub stats did not load although the GitHub API has quota left')
      console.log('\n  (warning: GitHub API quota exhausted — skipped the GitHub stats check) ')
    }
    assert.doesNotMatch(await s1.locator('main').innerText(), /Coding points\s*0\b/)
    await s1.goto('/me/leaderboard')
    await s1.getByText('(you)').first().waitFor()
    await s1.goto('/me/contests?platform=codeforces')
    await s1.getByText('(you)').first().waitFor()
    await s1.getByRole('button', { name: 'Sync now' }).count() // present only when linked
    await s1.goto('/me')
    await s1.locator('img[src^="https://github.com/torvalds.png"]').first().waitFor({ state: 'attached' }) // GitHub picture, nothing stored
  })

  await step('Professional details save; hiding from leaderboard removes the student', async () => {
    await s1.goto('/me/profile')
    await s1.fill('input[name=headline]', 'Backend developer in training')
    await s1.fill('input[name=github]', 'https://github.com/example')
    await s1.getByLabel(/Show me on the cohort leaderboards/).uncheck()
    await s1.locator('form', { hasText: 'Headline' }).getByRole('button', { name: 'Save' }).click()
    await toast(s1, 'Professional details saved')
    await s1.goto('/me/leaderboard')
    assert.equal(await s1.getByText('(you)').count(), 0)
    await s1.goto('/me/profile')
    await s1.getByLabel(/Show me on the cohort leaderboards/).check()
    await s1.locator('form', { hasText: 'Headline' }).getByRole('button', { name: 'Save' }).click()
    await toast(s1, 'Professional details saved')
  })

  await step('Targets: trainer admin sets a batch target; coding report flags students', async () => {
    await ta.goto('/training')
    const d = await open(ta, 'Add target')
    await d.locator('select[name=batch]').selectOption({ label: 'Batch A' })
    await d.locator('input[name=name]').fill('Target-1')
    await d.locator('input[name=due]').fill(new Date(Date.now() - 86400_000).toISOString().slice(0, 10))
    await d.locator('input[name=points]').fill('100')
    await d.getByRole('button', { name: 'Add target' }).click()
    await toast(ta, 'Target added')
    const csv = await (await ta.request.get('/api/reports/coding?format=csv')).text()
    assert.match(csv, /Asha Rao.*Target-1 \(100\).*Met/)
    assert.match(csv, /Bharat Kumar.*Improve immediately/)
  })

  await step('Student isolation: admin pages denied, other student data 403/404 by URL and API', async () => {
    await s1.goto('/students')
    await s1.waitForURL('**/denied')
    await s1.goto(`/students/${ids['2300030003']}`)
    await s1.waitForURL('**/denied')
    assert.doesNotMatch(await s1.content(), /Chitra/)
    assert.equal((await s1.request.get('/api/reports/students?format=csv')).status(), 403)
    await s1.goto('/me/assessments')
    await s1.getByText('Coding Test 1').waitFor()
    const html = await s1.content()
    assert.doesNotMatch(html, /Chitra|Bharat|Dev Patel/)
  })

  await step('Placement Admin moves the application to Offered; student is notified; timeline grows', async () => {
    await mongoose.connection.collection('applications').updateOne({ company: 'Acme Corp' }, { $set: { status: 'Technical Interview Scheduled' } }) // earlier steps left it Applied/Accepted
    await pa.goto('/applications')
    await pa.getByRole('link', { name: 'Acme Corp' }).click()
    await pa.getByLabel('New status').selectOption('Offered')
    await pa.getByRole('button', { name: 'Update' }).click()
    await toast(pa, 'Status updated to Offered')
    await s1.goto('/notifications')
    await s1.getByText('Acme Corp: Offered').waitFor()
    await pa.goto('/placement')
    await pa.getByText('Students with offers').waitFor()
  })

  await step('Director: executive overview with full access to every module', async () => {
    const dir = await login(staff.Director)
    await dir.getByRole('heading', { name: 'Executive Overview' }).waitFor()
    await dir.goto('/students')
    await dir.getByRole('button', { name: /Add student/ }).waitFor()
    for (const path of ['/users', '/audit', '/roles', '/settings', '/inbox']) {
      const r = await dir.goto(path)
      assert.equal(r?.status(), 200, path)
      assert.ok(!dir.url().endsWith('/denied'), path)
    }
    assert.equal((await dir.request.get('/api/reports/performance?format=xlsx')).status(), 200)
    await dir.context().close()
  })

  await step('Feedback: visitor and signed-in student; admins see it in the inbox', async () => {
    const ctx = await browser.newContext({ baseURL: BASE })
    const v = await ctx.newPage()
    await v.goto('/login')
    await v.getByRole('link', { name: 'Send feedback' }).click()
    await v.fill('input[name=name]', 'A Visitor')
    await v.fill('input[name=email]', 'visitor@example.com')
    await v.fill('textarea[name=message]', 'The login page looks great on my phone.')
    await v.getByRole('button', { name: 'Send feedback' }).click()
    await toast(v, /feedback has been sent/)
    await ctx.close()
    await s1.goto('/feedback')
    await s1.getByText('Sending as').waitFor()
    assert.equal(await s1.locator('input[name=email]').count(), 0)
    await s1.locator('select[name=category]').selectOption('Bug')
    await s1.fill('textarea[name=message]', 'Leaderboard should show my batch first.')
    await s1.getByRole('button', { name: 'Send feedback' }).click()
    await toast(s1, /feedback has been sent/)
    await sa.goto('/inbox')
    await sa.getByText('The login page looks great on my phone.').waitFor()
    await sa.getByText(/Student · 2300030001/).waitFor()
    await sa.getByRole('button', { name: 'Mark resolved' }).first().click()
    await toast(sa, 'Marked resolved')
    await s1.goto('/inbox')
    await s1.waitForURL('**/denied')
  })

  await step('Student self-registration: only Top Notch emails, details shown, link emailed, then onboarding', async () => {
    const ctx = await browser.newContext({ baseURL: BASE })
    const p = await ctx.newPage()
    await p.goto('/register')
    await p.fill('input[type=email]', 'stranger@gmail.com')
    await p.getByRole('button', { name: 'Continue' }).click()
    await errorShown(p, /not on the Top Notch Marquee list/)
    await p.fill('input[type=email]', '2300030001@kluniversity.in')
    await p.getByRole('button', { name: 'Continue' }).click()
    await errorShown(p, /already registered/)
    // the placement mail ID on record also finds the student, and the student chooses where the link goes
    await mongoose.connection.collection('students').updateOne({ regNo: '2300030004' }, { $set: { personalEmail: 'dev.placement@example.com' } })
    await p.fill('input[type=email]', 'dev.placement@example.com')
    await p.getByRole('button', { name: 'Continue' }).click()
    await p.getByText('Is this you?').waitFor()
    await p.getByText('Dev Patel').waitFor()
    await p.getByText('Send the registration link to').waitFor()
    await p.getByLabel(/Placement mail ID/).check()
    await p.getByRole('button', { name: 'Register' }).click()
    await p.getByText(/test mode: link shown/).waitFor()
    const reg = await mongoose.connection.collection('auditlogs').findOne({ action: 'account.selfRegister', target: '2300030004' })
    assert.equal(reg?.after?.sentTo, 'placement')
    const link = await p.locator('a[href*="/activate?token="]').getAttribute('href')
    await p.goto(link!)
    await p.fill('input[name=next]', PW)
    await p.fill('input[name=confirm]', PW)
    await p.click('button:has-text("Set password")')
    await p.waitForURL('**/onboarding')
    await p.getByText('Coding profiles').first().waitFor()
    await ctx.close()
  })

  await step('Staff username sign-in and password change from the login page', async () => {
    const ad = await login(staff['Placement Administrator'])
    await ad.goto('/account')
    await ad.fill('input[name=username]', 'placement')
    await ad.locator('form', { hasText: 'Username' }).locator('input[name=current]').fill(PW)
    await ad.getByRole('button', { name: 'Save username' }).click()
    await toast(ad, /sign in as “placement”/)
    await ad.context().close()
    const ctx = await browser.newContext({ baseURL: BASE })
    const p = await ctx.newPage()
    await p.goto('/login')
    await p.getByRole('link', { name: 'Change password' }).click()
    await p.waitForURL('**/change-password')
    await p.fill('input[name=id]', 'placement')
    await p.fill('input[name=current]', PW)
    await p.fill('input[name=next]', 'Brand-New-Pass-77')
    await p.fill('input[name=confirm]', 'Brand-New-Pass-77')
    await p.getByRole('button', { name: /Change password & sign in/ }).click()
    await p.waitForURL('**/overview')
    await ctx.close()
    const again = await login('placement', 'Brand-New-Pass-77')
    await again.getByRole('heading', { name: 'Programme Overview' }).waitFor()
    await again.context().close()
  })

  await step('Daily register: upload the college sheet, auto-read date and marks, Verify, Confirm, locked', async () => {
    const ExcelJS = (await import('exceljs')).default
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Sheet1')
    const d = new Date(Date.now() - 86400_000).toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata' }).replace(/\//g, '.')
    ws.addRow(['Sl No.', 'Student ID NO', 'Parent Branch', 'Branch', 'Student Name', 3, 4, 5, 6, '', 8, 9])
    ws.addRow(['', '', '', '', '', '9.20 AM to 10.10 AM', '10.10 AM to 11.00 AM', '11.10 AM to 12.00 PM', '12.00 PM to 12.50 PM', '12.50 PM to 1.50 PM', '1.50 PM to 2.40 PM', '2.40 PM to 3.30 PM'])
    ws.addRow(['', '', '', '', '', d])
    ws.mergeCells(3, 6, 3, 12)
    const rows: [string, string, string[]][] = [['2300030001', 'Asha Rao', ['P', 'P', 'P', 'P', 'P', 'P']], ['2300030002', 'Bharat Kumar', ['A', 'A', 'P', 'P', 'P', 'P']], ['2300030003', 'Chitra Devi', ['A', 'A', 'A', 'A', 'A', 'A']], ['2300030004', 'Dev Patel', ['P', 'P', 'P', 'P', 'P', 'P']]]
    rows.forEach(([id, n, m], i) => ws.addRow([i + 1, id, 'CSE', 'CSE1', n, ...m.slice(0, 4), 'Lunch Break', ...m.slice(4)]))
    const file = join(tmp, `attendance ${d}.xlsx`)
    await wb.xlsx.writeFile(file)

    // the register is marked per batch: put the whole test cohort in Batch A, then choose it
    const batchA = await mongoose.connection.collection('batches').findOne({ name: 'Batch A' })
    await mongoose.connection.collection('students').updateMany({ regNo: { $in: ['2300030003', '2300030004'] } }, { $set: { batch: batchA!._id } })
    ;(globalThis as Record<string, unknown>).regBatch = String(batchA!._id)
    await aa.goto('/attendance/register')
    await aa.getByText('Which batch are you marking attendance for?').waitFor()
    await aa.getByRole('link', { name: /Batch A/ }).click()
    await aa.getByText('change batch').waitFor()
    await aa.setInputFiles('input[type=file]:not([multiple])', file)
    await toast(aa, /Read 4 students for/)
    const iso = d.split('.').reverse().join('-')
    assert.equal(await aa.locator('input[type=date]').nth(1).inputValue(), iso)
    await aa.getByRole('button', { name: 'Verify' }).click()
    const v = aa.locator('dialog[open]')
    await v.getByText('2 absentees').waitFor()
    await v.getByText('All periods').waitFor() // Chitra
    await v.getByText('3, 4').waitFor() // Bharat
    await v.getByRole('button', { name: 'Confirm & lock' }).click()
    await toast(aa, /saved and locked/)
    await aa.getByText(/posted by .* · locked/).waitFor()
    assert.equal(await aa.getByRole('button', { name: 'Verify' }).count(), 0)
    const marks = await mongoose.connection.collection('attendances').countDocuments({ date: { $gte: new Date(`${iso}T00:00:00+05:30`) }, status: 'absent' })
    assert.equal(marks, 8) // 2 + 6
    ;(globalThis as Record<string, unknown>).regDay = iso
  })

  await step('Locked register: change needs a reason, assistant cannot approve, Director approves, history kept', async () => {
    const iso = (globalThis as Record<string, unknown>).regDay as string
    await aa.goto(`/attendance/register?day=${iso}&batch=${(globalThis as Record<string, unknown>).regBatch}`)
    const d = await open(aa, 'Request change')
    await d.locator('select[name=student]').selectOption({ label: '2300030002 · Bharat Kumar' })
    await d.locator('select[name=period]').selectOption('3')
    await d.locator('textarea[name=reason]').fill('Was at the placement cell with permission')
    await d.getByRole('button', { name: 'Send for Director approval' }).click()
    await toast(aa, /Change requested/)
    await aa.reload()
    assert.equal(await aa.getByRole('button', { name: 'Approve' }).count(), 0)
    const dir = await login(staff.Director)
    await dir.goto('/notifications')
    await dir.getByText(/Attendance change awaiting approval/).waitFor()
    await dir.goto(`/attendance/register?day=${iso}&batch=${(globalThis as Record<string, unknown>).regBatch}`)
    await dir.getByRole('button', { name: 'Approve' }).click()
    await toast(dir, 'Approved and applied')
    const bharat = await mongoose.connection.collection('students').findOne({ regNo: '2300030002' })
    const absentNow = await mongoose.connection.collection('attendances').countDocuments({ student: bharat!._id, date: { $gte: new Date(`${iso}T00:00:00+05:30`) }, status: 'absent' })
    assert.equal(absentNow, 1)
    const day = await (await dir.request.get(`/api/attendance/day?day=${iso}&batch=${(globalThis as Record<string, unknown>).regBatch}&format=csv`)).text()
    assert.match(day, /Lunch Break/)
    assert.match(day, /"Student Name","Placement Mail ID"/)
    assert.match(day, /"Chitra Devi","[^"]*","A","A","A","A","Lunch Break","A","A"/)
    const cons = await (await dir.request.get('/api/attendance/consolidated?format=csv')).text()
    assert.match(cons, /Attendance %/)
    assert.match(cons, /"Bharat Kumar","[^"]*","5\/6","6","5","1","83.33"/)
    const x = await dir.request.get('/api/attendance/consolidated?format=xlsx')
    assert.match(x.headers()['content-type'], /spreadsheetml/)

    // Excused: only the Director, only on a posted day, only absent periods
    assert.equal(await aa.getByRole('button', { name: 'Mark excused' }).count(), 0)
    await dir.goto(`/attendance/register?day=${iso}&batch=${(globalThis as Record<string, unknown>).regBatch}`)
    const ex = await open(dir, 'Mark excused')
    await ex.locator('select[name=student]').selectOption({ label: '2300030003 · Chitra Devi' })
    await ex.locator('select[name=period]').selectOption('3')
    await ex.locator('input[name=reason]').fill('On duty — hackathon')
    await ex.getByRole('button', { name: 'Apply' }).click()
    await toast(dir, '1 period marked excused.')
    const chitra = await mongoose.connection.collection('students').findOne({ regNo: '2300030003' })
    assert.equal(await mongoose.connection.collection('attendances').countDocuments({ student: chitra!._id, status: 'excused' }), 1)
    assert.match(await (await dir.request.get(`/api/attendance/day?day=${iso}&batch=${(globalThis as Record<string, unknown>).regBatch}&format=csv`)).text(), /"Chitra Devi","[^"]*","E","A"/)

    // Dropped (D): Director only; attendance shows D from that day; hidden from the list, counted separately; undo restores
    const dev = await mongoose.connection.collection('students').findOne({ regNo: '2300030004' })
    await aa.goto(`/students/${dev!._id}`)
    assert.equal(await aa.getByRole('button', { name: 'Mark dropped (D)' }).count(), 0)
    await dir.goto(`/students/${dev!._id}`)
    const dd = await open(dir, 'Mark dropped (D)')
    await dd.locator('input[name=day]').fill(iso)
    await dd.locator('input[name=reason]').fill('Left the programme')
    await dd.getByRole('button', { name: 'Mark dropped' }).click()
    await toast(dir, /marked dropped from/)
    assert.match(await (await dir.request.get(`/api/attendance/day?day=${iso}&batch=${(globalThis as Record<string, unknown>).regBatch}&format=csv`)).text(), /"Dev Patel","[^"]*","D","D","D","D","Lunch Break","D","D"/)
    await dir.goto('/students')
    assert.doesNotMatch(await dir.locator('main table').innerText(), /Dev Patel/)
    await dir.getByText(/Dropped \(D\)\s*1/).waitFor()
    assert.equal((await mongoose.connection.collection('users').findOne({ student: dev!._id }))?.status, 'inactive')
    await dir.goto(`/students/${dev!._id}`)
    dir.once('dialog', d => d.accept())
    await dir.getByRole('button', { name: 'Undo dropped' }).click()
    await toast(dir, /active again/)
    await dir.context().close()
  })

  await step('Attendance: upload several day sheets at once; each date is read from its file; posted days are skipped', async () => {
    const ExcelJS = (await import('exceljs')).default
    const sheet = async (daysAgo: number, absent: string[]) => {
      const d = new Date(Date.now() - daysAgo * 86400_000).toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata' }).replace(/\//g, '.')
      const wb = new ExcelJS.Workbook()
      const ws = wb.addWorksheet('Sheet1')
      ws.addRow(['Sl No.', 'Student ID NO', 'Parent Branch', 'Branch', 'Student Name', 3, 4, '', 8])
      ws.addRow(['', '', '', '', '', '9.20 AM to 10.10 AM', '10.10 AM to 11.00 AM', '12.50 PM to 1.50 PM', '1.50 PM to 2.40 PM'])
      ws.addRow(['', '', '', '', '', d])
      ;[['2300030001', 'Asha Rao'], ['2300030002', 'Bharat Kumar'], ['2300030003', 'Chitra Devi'], ['2300030004', 'Dev Patel']].forEach(([id, n], i) => {
        const m = absent.includes(id) ? 'A' : 'P'
        ws.addRow([i + 1, id, 'CSE', 'CSE1', n, m, m, 'Lunch Break', m])
      })
      const file = join(tmp, `bulk-${daysAgo}.xlsx`) // no date in the name: it must come from the sheet
      await wb.xlsx.writeFile(file)
      return { file, iso: d.split('.').reverse().join('-') }
    }
    const a = await sheet(2, ['2300030004']), b = await sheet(3, []), again = await sheet(1, [])
    await aa.goto(`/attendance/register?batch=${(globalThis as Record<string, unknown>).regBatch}`)
    await aa.getByText('Upload attendance — multiple files / dates').click()
    await aa.setInputFiles('input[type=file][multiple]', [a.file, b.file, again.file])
    await aa.getByText('Already posted — will be skipped').waitFor({ timeout: 20_000 })
    assert.equal(await aa.getByLabel('Date for bulk-2.xlsx').inputValue(), a.iso)
    assert.equal(await aa.getByLabel('Date for bulk-3.xlsx').inputValue(), b.iso)
    await aa.getByRole('button', { name: 'Verify 2 days' }).click()
    const v = aa.locator('dialog[open]')
    await v.getByText('Dev Patel').waitFor()
    await v.getByRole('button', { name: 'Confirm & lock 2 days' }).click()
    await toast(aa, '2 of 2 days saved and locked.')
    const regs = await mongoose.connection.collection('dailyregisters').find({ day: { $in: [a.iso, b.iso] } }).toArray()
    assert.equal(regs.length, 2)
    assert.equal(regs.find(r => r.day === a.iso)!.absences, 3) // Dev, 3 periods
  })

  await step('Exports & reports: Excel for staff, branded printable view', async () => {
    const r = await sa.request.get('/api/reports/applications?format=xlsx')
    assert.equal(r.status(), 200)
    assert.match(r.headers()['content-type'], /spreadsheetml/)
    const c = await sa.request.get('/api/reports/attendance?format=csv')
    assert.match(await c.text(), /"Asha Rao","asha.personal@example.com"/) // Placement Mail ID in every student download
    // Answered drive status: Excel + printable PDF view, grouped all / partly / not yet
    const da = await sa.request.get('/api/reports/driveAnswers?format=csv')
    assert.equal(da.status(), 200)
    const dat = await da.text()
    assert.match(dat.split('\n')[0], /Group.*Registration No.*Placement Mail ID.*Answered.*Out of/)
    assert.match(dat, /"(All answered|Partly answered|Not answered yet)"/)
    assert.equal((await sa.request.get('/api/reports/driveAnswers?format=xlsx')).status(), 200)
    await sa.goto('/reports/driveAnswers')
    await sa.getByRole('heading', { name: 'Answered drive status' }).first().waitFor()
    // the PDF view carries the MARQ and KL logos in a header that repeats on every printed page
    const hdr = sa.getByTestId('report-header')
    assert.ok((await hdr.locator('svg, img').count()) >= 2, 'MARQ and KL logos in the report header')
    assert.ok((await sa.getByTestId('report-page').count()) >= 1)
    for (const kind of ['students', 'performance', 'coding', 'placement', 'applications', 'assessments']) {
      const t = await (await sa.request.get(`/api/reports/${kind}?format=csv`)).text()
      assert.match(t.split('\n')[0], /Placement Mail ID/, kind)
    }
    await sa.goto('/reports/performance')
    await sa.getByText(/^Generated /).first().waitFor()
  })

  await step('Audit log records imports, corrections, status changes, approvals and registrations', async () => {
    const actions = await mongoose.connection.collection('auditlogs').distinct('action')
    for (const a of ['student.import', 'attendance.correct', 'results.update', 'application.status', 'register.changeApproved', 'account.selfRegister', 'onboarding.complete', 'account.bulkCreate', 'user.create', 'report.export']) assert.ok(actions.includes(a), `missing audit ${a}`)
    await sa.goto('/audit?q=attendance.correct')
    await sa.getByText('attendance.correct').first().waitFor()
  })

  await step('Roles: custom role with chosen permissions; deactivation revokes sessions', async () => {
    await sa.goto('/roles?new=1')
    await sa.fill('input[name=name]', 'Coordinator')
    await sa.getByLabel('Students: view').check()
    await sa.getByRole('button', { name: 'Create role' }).click()
    await toast(sa, 'Role Coordinator created')
    await sa.goto('/roles?edit=trainer')
    await sa.getByLabel('Reports: export').check()
    await sa.getByRole('button', { name: 'Save permissions' }).click()
    await toast(sa, 'Trainer updated')
    const victim = await login(staff.Administrator)
    await sa.goto('/users?q=admin%40marq.test')
    sa.once('dialog', d => d.accept())
    await sa.getByRole('button', { name: 'Deactivate' }).click()
    await toast(sa, /deactivated/)
    await victim.goto('/overview')
    await victim.waitForURL('**/login')
  })

  await step('Account lockout after 5 failed sign-ins', async () => {
    const ctx = await browser.newContext({ baseURL: BASE })
    const p = await ctx.newPage()
    for (let i = 0; i < 6; i++) {
      await p.goto('/login')
      await p.fill('input[name=id]', staff['Placement Administrator'])
      await p.fill('input[name=password]', i < 5 ? 'wrong-password-123' : PW)
      await p.click('button:has-text("Sign in")')
      await p.getByRole('alert').waitFor()
    }
    await p.getByText('Too many failed attempts').waitFor()
    await ctx.close()
  })

  await step('Cron endpoint requires its secret', async () => {
    assert.equal((await fetch(`${BASE}/api/cron/coding`)).status, 401)
    const r = await (await fetch(`${BASE}/api/cron/coding`, { headers: { authorization: 'Bearer test-cron' } })).json()
    assert.ok(r.ranked >= 1)
  })

  await step('Dark theme toggles and persists', async () => {
    await sa.goto('/overview')
    await sa.getByRole('button', { name: 'Toggle dark mode' }).first().click()
    await sa.reload()
    assert.equal(await sa.evaluate(() => document.documentElement.classList.contains('dark')), true)
  })

  await step('Student import: sample file, roster headings (Student ID NO, Parent Branch, Branch) and default university email', async () => {
    const sample = await aa.request.get('/api/students/template?sample=1')
    assert.match(sample.headers()['content-disposition'], /sample/)
    const roster = join(tmp, 'roster.csv')
    writeFileSync(roster, 'Sl No.,Student ID NO,Parent Branch,Branch,Student Name\n1,2300031111,CSE,CSE-H,Roster Student\n')
    await aa.goto('/students/import')
    await aa.setInputFiles('input[type=file]', roster)
    await aa.getByRole('button', { name: /Validate/ }).click()
    await aa.getByRole('button', { name: /Confirm import \(1\)/ }).click()
    await toast(aa, 'Import complete: 1 added')
    const st = await mongoose.connection.collection('students').findOne({ regNo: '2300031111' })
    assert.equal(st?.email, '2300031111@kluniversity.in')
    assert.equal(st?.department, 'CSE')
    assert.equal(st?.specialization, 'CSE-H')
    // "Update existing" with only ID + Placement Mail ID changes that field and nothing else
    // an Excel file with a title line above the headings and a footer: real row numbers, placement mail shown in the preview
    const ExcelJS = (await import('exceljs')).default
    const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('List')
    ws.addRow(['Top Notch Marquee — placement mail IDs'])
    ws.addRow(['Student ID NO', 'Name (reference only)', 'Placement Mail ID'])
    ws.addRow(['2300031111', 'Someone Else', 'roster.placement@example.com'])
    ws.addRow([])
    ws.addRow(['', 'Total: 1', ''])
    const pm = join(tmp, 'placement.xlsx')
    await wb.xlsx.writeFile(pm)
    await aa.goto('/students/import')
    await aa.setInputFiles('input[type=file]', pm)
    await aa.getByLabel(/Update existing students/).check()
    await aa.getByRole('button', { name: /Validate/ }).click()
    await aa.getByText('roster.placement@example.com').waitFor() // shown in the preview
    const row3 = aa.locator('tr', { hasText: '2300031111' })
    assert.equal((await row3.locator('td').first().innerText()).trim(), '3') // its real sheet row
    await aa.getByText(/1\s*total/).waitFor()
    await aa.getByRole('button', { name: /Confirm import \(1\)/ }).click()
    await toast(aa, /1 updated/)
    const st2 = await mongoose.connection.collection('students').findOne({ regNo: '2300031111' })
    assert.equal(st2?.personalEmail, 'roster.placement@example.com')
    assert.equal(st2?.name, 'Roster Student')
    assert.equal(st2?.specialization, 'CSE-H')
    assert.equal(st2?.email, '2300031111@kluniversity.in')
  })

  await step('Delete student: confirmed by typing the ID; profile and linked records removed; audited', async () => {
    const st = await mongoose.connection.collection('students').findOne({ regNo: '2300031111' })
    await mongoose.connection.collection('codingstats').insertOne({ student: st!._id, platform: 'leetcode', handle: 'x', points: 10 })
    await aa.goto(`/students/${st!._id}`)
    await aa.getByRole('button', { name: 'Delete student' }).click()
    const d = aa.locator('dialog[open]')
    const del = d.getByRole('button', { name: 'Delete permanently' })
    assert.equal(await del.isDisabled(), true)
    await d.getByLabel('Type the student ID to confirm').fill('2300031111')
    await del.click()
    await aa.waitForURL('**/students')
    await toast(aa, /Roster Student \(2300031111\) and all their records were deleted/)
    assert.equal(await mongoose.connection.collection('students').countDocuments({ regNo: '2300031111' }), 0)
    assert.equal(await mongoose.connection.collection('codingstats').countDocuments({ student: st!._id }), 0)
    assert.equal(await mongoose.connection.collection('auditlogs').countDocuments({ action: 'student.delete', target: String(st!._id) }), 1)
  })

  await step('Super Admin student preview: demo student walks the portal and is never counted', async () => {
    await sa.goto('/preview')
    await sa.getByRole('button', { name: 'Open student view' }).click()
    await sa.waitForURL('**/onboarding')
    await sa.getByText('Student view (demo)').waitFor()
    await sa.getByRole('heading', { name: 'Welcome, Demo' }).waitFor()
    const demo = await mongoose.connection.collection('students').findOne({ demo: true })
    assert.ok(demo)
    // hidden everywhere else
    await aa.goto('/students?q=DEMO')
    assert.doesNotMatch(await aa.locator('main').innerText(), /Demo Student/)
    await aa.goto('/attendance/register')
    assert.doesNotMatch(await aa.locator('main').innerText(), /DEMO-0001/)
    assert.doesNotMatch(await (await sa.request.get('/api/reports/students?format=csv')).text(), /DEMO-0001/)
    assert.equal(await aa.getByRole('link', { name: 'Student View (demo)' }).count(), 0) // Super Admin only
    await sa.getByRole('button', { name: 'Exit preview' }).click()
    await sa.waitForURL('**/preview')
    await sa.goto('/overview')
    await sa.getByRole('link', { name: 'Student View (demo)' }).first().waitFor()
  })

  await step('Students can sign in with their placement mail ID (registration links go there)', async () => {
    const dev = await login('dev.placement@example.com')
    await dev.waitForURL(u => !u.pathname.startsWith('/login'))
    assert.doesNotMatch(dev.url(), /\/login/)
    await dev.context().close()
    // a wrong password with a placement mail ID is still refused
    const ctx = await browser.newContext({ baseURL: BASE }); const p = await ctx.newPage()
    await p.goto('/login'); await p.fill('input[name=id]', 'dev.placement@example.com'); await p.fill('input[name=password]', 'not-the-password-1')
    await p.click('button:has-text("Sign in")')
    await p.getByText(/Incorrect|invalid|wrong/i).first().waitFor()
    await ctx.close()
  })

  // runs as the Super Admin: the Placement Admin account was deactivated by the roles step above
  await step('AI job profiles: Fill with AI from pasted text (draft to review), model fallback, bulk fill from links only fills empty fields, review clears the flag', async () => {
    const jobs = mongoose.connection.collection('jobs')
    // a) the job form: paste the post → the form fills, blanks stay blank and are reported
    await sa.goto('/jobs')
    let d = await open(sa, /Publish opportunity/)
    await d.getByTestId('ai-assist').waitFor()
    await d.locator('select[name=company]').selectOption({ label: 'Acme Corp' })
    await d.getByLabel('Job description for AI').fill('Software Engineering Intern — Payments. Build backend services in Java and Go, SQL reporting. B.Tech 2027 CSE/IT/ECE, CGPA 7.5+. Stipend 60K. Online test, two technical rounds, HR. Apply by 15 December 2026.')
    const before = aiCalls.length
    await d.getByRole('button', { name: 'Fill with AI' }).click()
    await d.getByText(/Not in the post \(left blank\):.*Location/).waitFor({ timeout: 20_000 })
    assert.equal(await d.locator('input[name=role]').inputValue(), 'Software Engineering Intern')
    assert.equal(await d.locator('input[name=skills]').inputValue(), 'Java, Go, SQL')
    assert.equal(await d.locator('input[name=deadline]').inputValue(), '2026-12-15')
    assert.equal(await d.locator('input[name=location]').inputValue(), '', 'not in the post → left blank')
    assert.equal(await d.locator('input[name=role]').getAttribute('data-ai'), '1', 'AI-filled fields are highlighted')
    assert.deepEqual(aiCalls.slice(before).map(c => c.model), ['busy-model', 'mock-model'], 'a busy model falls through to the next one')
    assert.match(aiCalls.at(-1)!.input, /Use ONLY facts written in the SOURCE/)
    await d.getByRole('button', { name: 'Save' }).click()
    await toast(sa, 'Opportunity saved')
    const made = (await jobs.findOne({ role: 'Software Engineering Intern' }))!
    assert.deepEqual(made.skills, ['Java', 'Go', 'SQL'])
    assert.equal(made.ctcText, 'Stipend 60K')
    const log = await mongoose.connection.collection('auditlogs').findOne({ action: 'job.create', target: String(made._id) })
    assert.equal(log?.after?.aiAssisted, true)
    // b) bulk: a drive with only a link gets its EMPTY fields filled from the page, and is flagged for review
    const company = (await mongoose.connection.collection('companies').findOne({ name: 'Acme Corp' }))!._id
    const linkOnly = await jobs.insertOne({ company, role: 'Data Analyst Intern', status: 'open', type: 'Full-time', skills: [], description: '', location: 'Remote (kept)', link: 'http://127.0.0.1:3299/jd/data', archivedAt: null, createdAt: new Date(), updatedAt: new Date() })
    await sa.goto('/jobs')
    sa.once('dialog', x => x.accept())
    await sa.getByRole('button', { name: /Fill 1 drive from links \(AI\)/ }).click()
    await toast(sa, /AI filled 1 drive/)
    const filled = (await jobs.findOne({ _id: linkOnly.insertedId }))!
    assert.deepEqual(filled.skills, ['SQL', 'Python', 'Tableau'])
    assert.match(filled.description, /dashboards/)
    assert.equal(filled.location, 'Remote (kept)', 'fields that already had a value are never overwritten')
    assert.equal(filled.type, 'Full-time', 'type already set — kept')
    assert.ok(filled.aiFields.includes('description') && !filled.aiFields.includes('location'))
    await sa.reload()
    await sa.locator('tr', { hasText: 'Data Analyst Intern' }).getByText('AI-filled — review').waitFor()
    // c) a person reviews it (Edit → Save) → the flag goes away
    await sa.locator('tr', { hasText: 'Data Analyst Intern' }).getByRole('link', { name: 'Edit' }).click()
    await sa.getByRole('button', { name: 'Save' }).first().click()
    await toast(sa, 'Opportunity saved')
    assert.equal(((await jobs.findOne({ _id: linkOnly.insertedId }))!.aiFields ?? []).length, 0)
    // keep later steps unaffected
    await jobs.deleteMany({ _id: { $in: [made._id, linkOnly.insertedId] } })
  })

  await step('AI import: paste any text → preview of new companies, new drives and updates → one Save creates / updates them and tells students', async () => {
    const jobs = mongoose.connection.collection('jobs'), cos = mongoose.connection.collection('companies')
    await sa.goto('/jobs')
    await sa.getByRole('button', { name: 'Add / update with AI' }).click()
    const d = dialog(sa)
    await d.getByLabel('Text with companies and drives').fill('1 Acme Corp  Software Engineer  50K  15L\n2 Initech  Backend Intern  45K  18L  Bengaluru, apply by 20 Dec 2026\n3 Acme Corp Careers  QA Engineer  9L')
    await d.getByRole('button', { name: 'Read with AI' }).click()
    const plan = d.getByTestId('ai-import-plan')
    await plan.waitFor({ timeout: 20_000 })
    const row = (t: string) => plan.locator('li', { hasText: t })
    const seRow = plan.locator('li', { hasText: 'Software Engineer' }).filter({ hasNotText: 'Software Engineer II' })
    await seRow.getByText('Update', { exact: true }).waitFor()
    await seRow.getByText(/Package: .*→ Stipend 50K · CTC 15L/).waitFor()
    await row('Initech').getByText('New company').waitFor()
    assert.equal(await row('QA Engineer').getByText('New company').count(), 0, '"Acme Corp Careers" is the existing Acme Corp')
    await row('QA Engineer').getByText('New drive').waitFor()
    // a close-but-different role ("Software Engineer II" vs the existing "Software Engineer") is a NEW drive, only suggested as an update
    const se2 = plan.locator('li', { hasText: 'Software Engineer II' })
    await se2.getByText('New drive').waitFor()
    await se2.getByTestId('ai-similar').getByText('Similar existing drive: Software Engineer').waitFor()
    assert.equal(await se2.getByText('Update', { exact: true }).count(), 0, 'SE II is not an update')
    await d.getByRole('button', { name: 'Save — 3 new, 1 update' }).click()
    await toast(sa, /Saved: 3 new drives \(1 new company\), 1 updated\. Students were notified\./)
    assert.ok(await jobs.findOne({ role: 'Software Engineer II' }), 'SE II created as its own drive')
    const acme = (await cos.findOne({ name: 'Acme Corp' }))!
    const se = (await jobs.findOne({ company: acme._id, role: 'Software Engineer' }))!
    assert.equal(se.ctcText, 'Stipend 50K · CTC 15L')
    assert.equal(se.ctc, 15)
    assert.deepEqual(se.skills, ['Java', 'DSA'], 'what the text did not mention is kept')
    const initech = (await cos.findOne({ name: 'Initech' }))!
    const be = (await jobs.findOne({ company: initech._id, role: 'Backend Intern' }))!
    assert.equal(be.status, 'open'); assert.equal(be.location, 'Bengaluru'); assert.equal(be.type, 'Internship')
    assert.ok(await jobs.findOne({ company: acme._id, role: 'QA Engineer' }))
    assert.equal(await cos.countDocuments({ name: /Acme/ }), 1, 'no duplicate company')
    await s1.goto('/notifications')
    await s1.getByText('3 new opportunities on MARQ').first().waitFor()
    // tidy up so later steps see the original data
    await jobs.deleteMany({ role: { $in: ['Backend Intern', 'QA Engineer', 'Software Engineer II'] } })
    await cos.deleteOne({ _id: initech._id })
  })

  await step('Every navigation page renders without server errors for Super Admin', async () => {
    for (const path of ['/attendance/register', '/reports/coding', '/overview', '/students', '/users', '/roles', '/training', '/attendance', '/assessments', '/performance', '/mentors', '/companies', '/jobs', '/applications', '/placement', '/reports', '/announcements', '/inbox', '/audit', '/settings', '/preview', '/notifications', '/account', `/students/${ids['2300030001']}`]) {
      const r = await sa.goto(path)
      assert.equal(r?.status(), 200, path)
    }
    // aborted navigations ("stream closed early") are the test moving on, not app errors
    assert.doesNotMatch(serverLog.replace(/⨯ Error: The destination stream closed early\.[^}]*}/g, ''), /⨯|Error:/)
  })

  console.log(`\n${passed} end-to-end checks passed.`)
} catch (e) {
  console.log('FAILED')
  console.error(e)
  console.error('--- server log (tail) ---\n' + serverLog.slice(-4000))
  process.exitCode = 1
} finally {
  mock.close() // always, so a failed run exits instead of hanging on the stand-in AI server
  await browser.close()
  server.kill()
  await mongoose.disconnect()
}
