import 'server-only'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { aiJson, AiError } from './ai'

/* ───────────── AI: job profile from a real job post ─────────────
   The AI only reads text the staff paste or the official job page; it is told never to invent anything,
   blanks stay blank, and the result is a draft that staff review before it is saved. */

export const JOB_TYPES = ['Full-time', 'Internship', 'Internship + Full-time', 'Contract'] as const
export type JobDraft = {
  role: string; description: string; skills: string[]; eligibility: string; process: string; location: string
  type: string; stipend: string; ctc: string; ctcLpa: number | null; deadline: string; notFound: string[]
}

const SCHEMA = {
  type: 'object',
  properties: {
    role: { type: 'string', description: 'Exact job title as written' },
    description: { type: 'string', description: 'Student-friendly summary of the role and responsibilities, max 90 words, ONLY from the text' },
    skills: { type: 'array', items: { type: 'string' }, description: 'Skills / technologies the post asks for, short names' },
    eligibility: { type: 'string', description: 'Eligibility as stated: degree, branches, batch/graduation year, CGPA, other conditions' },
    process: { type: 'string', description: 'Selection rounds in order, e.g. "Online test → Technical → HR"' },
    location: { type: 'string' },
    type: { type: 'string', enum: [...JOB_TYPES, ''] },
    stipend: { type: 'string', description: 'Monthly stipend as stated, e.g. "40K"' },
    ctc: { type: 'string', description: 'Annual CTC / salary as stated, e.g. "12L–15L"' },
    ctcLpa: { type: 'number', description: 'Lowest annual CTC in lakhs per annum as a number, or 0 if not stated' },
    deadline: { type: 'string', description: 'Application deadline as YYYY-MM-DD, or empty' },
    notFound: { type: 'array', items: { type: 'string' }, description: 'Fields the text does not mention' },
  },
  required: ['role', 'description', 'skills', 'eligibility', 'process', 'location', 'type', 'stipend', 'ctc', 'ctcLpa', 'deadline', 'notFound'],
}

const RULES = `You extract a job profile for a university placement portal from the SOURCE below.
Strict rules:
- Use ONLY facts written in the SOURCE. Never guess, never use outside knowledge, never fill typical values.
- If a field is not in the SOURCE, return an empty string ("" / [] / 0) and list the field name in notFound.
- Keep amounts exactly as written (e.g. "80K–1.2L", "12 LPA"). Dates as YYYY-MM-DD only if a full date is given.
- description: 2–4 plain sentences for students about what the role does, only from the SOURCE.
- Ignore cookie banners, navigation, unrelated jobs and marketing text.`

/** Text the staff pasted and/or the job page text → a draft profile. */
export async function draftJob(source: string, hint: { company?: string; role?: string } = {}): Promise<JobDraft & { model: string }> {
  const text = source.replace(/\s+/g, ' ').trim().slice(0, 24_000)
  if (text.length < 40) throw new AiError('Not enough text to read — paste the job description or give the job link.')
  const ctx = [hint.company && `Company: ${hint.company}`, hint.role && `Role we expect: ${hint.role}`].filter(Boolean).join('\n')
  const { data, model } = await aiJson<JobDraft>(`${RULES}\n${ctx ? `\nCONTEXT (for matching only, not a source of facts):\n${ctx}\n` : ''}\nSOURCE:\n"""${text}"""`, SCHEMA)
  const s = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
  return {
    role: s(data.role, 120), description: s(data.description, 1500), eligibility: s(data.eligibility, 1000), process: s(data.process, 500),
    location: s(data.location, 160), type: (JOB_TYPES as readonly string[]).includes(data.type) ? data.type : '',
    skills: Array.isArray(data.skills) ? data.skills.map(x => s(x, 40)).filter(Boolean).slice(0, 15) : [],
    stipend: s(data.stipend, 60), ctc: s(data.ctc, 60), ctcLpa: typeof data.ctcLpa === 'number' && data.ctcLpa > 0 && data.ctcLpa < 500 ? data.ctcLpa : null,
    deadline: /^\d{4}-\d{2}-\d{2}$/.test(s(data.deadline, 10)) ? s(data.deadline, 10) : '',
    notFound: Array.isArray(data.notFound) ? data.notFound.map(x => s(x, 30)).slice(0, 12) : [],
    model,
  }
}

const PRIVATE = /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|::1$|fc|fd|fe80)/i
/** Fetch a public job page and return its readable text (JSON-LD JobPosting first, then visible text). */
export async function readJobPage(url: string): Promise<string> {
  let u: URL
  try { u = new URL(url) } catch { throw new AiError('That job link is not a valid URL.') }
  if (!/^https?:$/.test(u.protocol)) throw new AiError('Only http(s) job links can be read.')
  // never let the server be pointed at internal addresses
  if (process.env.AI_FETCH_ALLOW_LOCAL !== '1') {
    const host = u.hostname.replace(/^\[|\]$/g, '')
    const addrs = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map(a => a.address)
    if (!addrs.length || host === 'localhost' || addrs.some(a => PRIVATE.test(a))) throw new AiError('That job link points to a private address and cannot be read.')
  }
  const res = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(12_000), headers: { 'user-agent': 'Mozilla/5.0 (compatible; MARQ job reader)', accept: 'text/html,application/xhtml+xml' } }).catch(() => null)
  if (!res || !res.ok) throw new AiError(`Couldn’t open the job link${res ? ` (${res.status})` : ''}. Paste the job description instead.`)
  const html = (await res.text()).slice(0, 1_500_000)
  const ld = [...html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]).filter(x => /JobPosting/i.test(x)).join('\n')
  const visible = html
    .replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|li|h\d|div|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim()
  const text = [ld && `STRUCTURED JOB DATA: ${ld.replace(/<[^>]+>/g, ' ')}`, visible].filter(Boolean).join('\n\n')
  if (text.replace(/\s/g, '').length < 200) throw new AiError('The job page has almost no readable text (it may need a browser or a login). Paste the job description instead.')
  return text
}

/* ───────────── AI import: any text → every company + drive in it ───────────── */

export type FoundDrive = { company: string; role: string; stipend: string; ctc: string; ctcLpa: number | null; deadline: string; location: string; type: string; skills: string[]; eligibility: string; process: string; description: string; link: string }

const MANY = {
  type: 'object',
  properties: {
    drives: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          company: { type: 'string', description: 'Company name exactly as written' },
          role: { type: 'string', description: 'Job title / role as written' },
          stipend: { type: 'string' }, ctc: { type: 'string' }, ctcLpa: { type: 'number', description: 'Lowest CTC in LPA, 0 if not stated' },
          deadline: { type: 'string', description: 'YYYY-MM-DD only if a full date is given' }, location: { type: 'string' },
          type: { type: 'string', enum: [...JOB_TYPES, ''] }, skills: { type: 'array', items: { type: 'string' } },
          eligibility: { type: 'string' }, process: { type: 'string' }, description: { type: 'string', description: '1–3 sentences, only from the text' },
          link: { type: 'string', description: 'Application / careers URL if written' },
        },
        required: ['company', 'role', 'stipend', 'ctc', 'ctcLpa', 'deadline', 'location', 'type', 'skills', 'eligibility', 'process', 'description', 'link'],
      },
    },
  },
  required: ['drives'],
}

/** Every job opening in the text (one per company + role). Only facts written in the text; blanks stay blank. */
export async function findDrives(source: string, opts: { single?: { url: string; title: string }; budgetMs?: number } = {}): Promise<{ drives: FoundDrive[]; model: string }> {
  const text = source.trim().slice(0, 30_000)
  if (text.replace(/\s/g, '').length < 15) throw new AiError('Paste the text that mentions the companies and roles.')
  const { data, model } = await aiJson<{ drives: FoundDrive[] }>(`You read text a placement officer pasted (an email, a job post, or a list/table of companies) and list EVERY job opening in it.
Strict rules:
- One entry per company + role. If a company has several roles, give one entry per role. If a row has no company name, it belongs to the company above it (tables often merge cells).
- Use ONLY facts written in the text. Never guess, never add outside knowledge. Anything not written → "" / [] / 0.
- Keep amounts exactly as written (e.g. "80K to 1.2L", "19L to 21L"); write ranges with "–". Fix obvious typos in role names only (e.g. "Enggineering" → "Engineering").
- type: "Internship" for intern roles, "Internship + Full-time" if both, "Full-time" for full-time roles, "" if unclear.
${opts.single ? `- IMPORTANT: the officer shared a link to ONE job posting, titled "${opts.single.title.replace(/"/g, "'")}". Return ONLY that one job. Career pages also list other jobs (search results, "similar jobs", sidebars) — ignore all of them. The company is the employer of that job (e.g. "Google Careers" → "Google").
` : ''}
TEXT:
"""${text}"""`, MANY, opts.budgetMs ? { budgetMs: opts.budgetMs, perTryMs: 25_000 } : { budgetMs: 55_000, perTryMs: 50_000 })
  const s = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
  const drives = (Array.isArray(data?.drives) ? data.drives : []).map(d => ({
    company: s(d.company, 120), role: s(d.role, 120), stipend: s(d.stipend, 60), ctc: s(d.ctc, 60),
    ctcLpa: typeof d.ctcLpa === 'number' && d.ctcLpa > 0 && d.ctcLpa < 500 ? d.ctcLpa : null,
    deadline: /^\d{4}-\d{2}-\d{2}$/.test(s(d.deadline, 10)) ? s(d.deadline, 10) : '', location: s(d.location, 160),
    type: (JOB_TYPES as readonly string[]).includes(d.type) ? d.type : '', skills: Array.isArray(d.skills) ? d.skills.map(x => s(x, 40)).filter(Boolean).slice(0, 15) : [],
    eligibility: s(d.eligibility, 1000), process: s(d.process, 500), description: s(d.description, 1500), link: /^https?:\/\//.test(s(d.link, 500)) ? s(d.link, 500) : '',
  })).filter(d => d.company && d.role).slice(0, opts.single ? 1 : 60)
  if (opts.single) for (const d of drives) d.link ||= opts.single.url
  if (!drives.length) throw new AiError('No company + role was found in that text.')
  return { drives, model }
}
