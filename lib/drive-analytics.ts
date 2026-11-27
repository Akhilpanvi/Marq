import 'server-only'
import ExcelJS from 'exceljs'
import { Types } from 'mongoose'
import { Application, Batch, Job, Student } from '@/models'
import { safeCell } from './sheet'

/* ───────────── Drive analytics workbook ─────────────
   Sheet 1 "Final analytics": headline numbers + one row per drive (funnel, rates, colour bars).
   Sheet 2 "Students × drives": every student's answer for every chosen drive, colour-coded.
   Then one sheet per drive ("individual analytics"): its numbers, its funnel and its student list. */

// One place for the colours: a light fill + dark text that print and read well.
const C = {
  head: 'FF8A1820', headText: 'FFFFFFFF', title: 'FF18181B', sub: 'FF52525B', line: 'FFD4D4D8', band: 'FFF4F4F5',
  green: 'FFC6EFCE', greenText: 'FF006100', offer: 'FF63BE7B', amber: 'FFFFEB9C', amberText: 'FF9C5700',
  red: 'FFFFC7CE', redText: 'FF9C0006', grey: 'FFE7E6E6', greyText: 'FF3F3F46', blue: 'FFDDEBF7', blueText: 'FF1F4E79',
}
type Tone = 'green' | 'offer' | 'amber' | 'red' | 'grey' | 'blue' | 'none'

/** Where a student stands in a drive, in plain words, with its funnel stage (0 none … 5 offer) and colour. */
function stage(status?: string): { label: string; step: number; tone: Tone; out?: 'test' | 'tr' | 'hr' } {
  switch (status) {
    case undefined: case null: case '': return { label: 'No response', step: 0, tone: 'red' }
    case 'Not Applied': return { label: 'Did not apply', step: 0, tone: 'grey' }
    case 'Applied': case 'Applied - No Response': return { label: 'Applied — waiting', step: 1, tone: 'amber' }
    case 'Written Test Scheduled': case 'Written Test Completed': return { label: 'Online test', step: 2, tone: 'blue' }
    case 'Written Test Rejected': return { label: 'Not selected — online test', step: 2, tone: 'red', out: 'test' }
    case 'Technical Interview Scheduled': case 'Technical Interview Completed': return { label: 'Technical round', step: 3, tone: 'blue' }
    case 'Technical Round Rejected': return { label: 'Not selected — technical', step: 3, tone: 'red', out: 'tr' }
    case 'HR Interview Scheduled': case 'HR Interview Completed': return { label: 'HR round', step: 4, tone: 'green' }
    case 'HR Rejected': return { label: 'Not selected — HR', step: 4, tone: 'red', out: 'hr' }
    case 'Offered': return { label: 'Offer received', step: 5, tone: 'offer' }
    case 'Accepted': return { label: 'Offer accepted', step: 5, tone: 'offer' }
    case 'Declined': return { label: 'Offer declined', step: 5, tone: 'green' }
    case 'Withdrawn': return { label: 'Withdrawn', step: 1, tone: 'grey' }
    default: return { label: status, step: 1, tone: 'amber' }
  }
}
const fillOf = (t: Tone) => (t === 'none' ? undefined : { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: C[t] } })
const textOf = (t: Tone) => ({ green: C.greenText, offer: 'FF003300', amber: C.amberText, red: C.redText, grey: C.greyText, blue: C.blueText, none: C.title })[t]
const thin = { style: 'thin' as const, color: { argb: C.line } }
const border = { top: thin, left: thin, bottom: thin, right: thin }

function header(ws: ExcelJS.Worksheet, row: number, labels: string[], from = 1) {
  const r = ws.getRow(row)
  labels.forEach((l, i) => {
    const c = r.getCell(from + i)
    c.value = l
    c.font = { bold: true, color: { argb: C.headText } }
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.head } }
    c.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
    c.border = border
  })
  r.height = 30
}
function titleBlock(ws: ExcelJS.Worksheet, title: string, sub: string, span: number) {
  ws.mergeCells(1, 1, 1, span); ws.mergeCells(2, 1, 2, span)
  const t = ws.getCell(1, 1); t.value = title; t.font = { bold: true, size: 15, color: { argb: C.title } }
  const s = ws.getCell(2, 1); s.value = sub; s.font = { size: 10, color: { argb: C.sub } }
  ws.getRow(1).height = 24
}
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 0)
/** Excel sheet names: ≤31 chars, no : \ / ? * [ ], unique. */
function sheetName(base: string, used: Set<string>) {
  const clean = base.replace(/[:\\/?*[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 28) || 'Drive'
  let name = clean, i = 2
  while (used.has(name.toLowerCase())) name = `${clean.slice(0, 26)} ${i++}`
  used.add(name.toLowerCase())
  return name
}

export async function driveAnalyticsWorkbook(jobIds: Types.ObjectId[], studentFilter: Record<string, unknown>, who: string) {
  const [jobs, students, batches] = await Promise.all([
    Job.find({ _id: { $in: jobIds } }).populate<{ company: { name: string } }>('company', 'name').sort({ archivedAt: 1, createdAt: 1 }).lean(),
    Student.find({ ...studentFilter, status: 'active' }).select('name regNo personalEmail batch').sort({ regNo: 1 }).lean(),
    Batch.find().select('name').lean(),
  ])
  const bName = new Map(batches.map(b => [String(b._id), b.name]))
  const apps = await Application.find({ job: { $in: jobs.map(j => j._id) }, student: { $in: students.map(s => s._id) } }).select('job student status updatedAt').lean()
  const statusOf = new Map(apps.map(a => [`${a.job}|${a.student}`, a]))
  const N = students.length

  const per = jobs.map(j => {
    const st = students.map(s => stage(statusOf.get(`${j._id}|${s._id}`)?.status))
    const answered = st.filter(x => x.label !== 'No response').length
    const applied = st.filter(x => x.step >= 1 && x.label !== 'Withdrawn').length
    const reached = (k: number) => st.filter(x => x.step >= k && x.label !== 'Withdrawn').length
    const out = (k: 'test' | 'tr' | 'hr') => st.filter(x => x.out === k).length
    const statuses = apps.filter(a => String(a.job) === String(j._id)).map(a => a.status)
    return {
      j, st, answered, noResponse: N - answered, notApplied: st.filter(x => x.label === 'Did not apply').length, applied,
      waiting: st.filter(x => x.label === 'Applied — waiting').length, test: reached(2), tr: reached(3), hr: reached(4), offers: reached(5),
      accepted: statuses.filter(s => s === 'Accepted').length, declined: statuses.filter(s => s === 'Declined').length,
      outTest: out('test'), outTr: out('tr'), outHr: out('hr'),
    }
  })

  const wb = new ExcelJS.Workbook()
  wb.creator = 'MARQ · KL University'
  wb.created = new Date()
  const stamp = new Date().toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })
  const sub = `MARQ · KL University · ${jobs.length} drive${jobs.length === 1 ? '' : 's'} · ${N} active students · generated ${stamp} by ${who}`
  const used = new Set<string>(['final analytics', 'students × drives', 'how to read'])

  /* ── Sheet 1: Final analytics ── */
  const fa = wb.addWorksheet('Final analytics', { properties: { tabColor: { argb: C.head } }, views: [{ state: 'frozen', ySplit: 9 }] })
  const cols = ['Company', 'Role', 'Drive', 'Deadline', 'Answered', 'No response', 'Did not apply', 'Applied', 'Waiting', 'Reached online test', 'Reached technical', 'Reached HR', 'Offers', 'Accepted', 'Not selected — test', 'Not selected — technical', 'Not selected — HR', 'Response rate %', 'Apply rate %', 'Offer rate % (of applied)']
  titleBlock(fa, 'Drive analytics — final summary', sub, cols.length)
  // headline numbers
  const tot = (k: keyof (typeof per)[number]) => per.reduce((t, p) => t + (typeof p[k] === 'number' ? (p[k] as number) : 0), 0)
  const kpis: [string, number | string, Tone][] = [
    ['Drives', jobs.length, 'none'], ['Active students', N, 'none'],
    ['Answers given', `${tot('answered')} of ${N * jobs.length} (${pct(tot('answered'), N * jobs.length)}%)`, 'amber'],
    ['Applications', tot('applied'), 'blue'], ['Offers', tot('offers'), 'offer'], ['Accepted', tot('accepted'), 'green'],
  ]
  kpis.forEach(([label, value, tone], i) => {
    const col = 1 + i * 3
    fa.mergeCells(4, col, 4, col + 2); fa.mergeCells(5, col, 5, col + 2)
    const l = fa.getCell(4, col), v = fa.getCell(5, col)
    l.value = label; l.font = { size: 9, bold: true, color: { argb: C.sub } }
    v.value = value; v.font = { size: 16, bold: true, color: { argb: textOf(tone) } }
    for (const c of [l, v]) { c.fill = fillOf(tone === 'none' ? 'grey' : tone)!; c.alignment = { horizontal: 'center', vertical: 'middle' } }
  })
  fa.getRow(5).height = 28
  fa.getCell(7, 1).value = 'Per drive'; fa.getCell(7, 1).font = { bold: true, size: 12 }
  header(fa, 9, cols)
  per.forEach((p, i) => {
    const r = fa.getRow(10 + i)
    r.values = [
      p.j.company?.name ?? '', p.j.role, p.j.archivedAt ? 'Archived' : p.j.status === 'open' ? 'Open' : 'Closed', p.j.deadline ? new Date(p.j.deadline) : '',
      p.answered, p.noResponse, p.notApplied, p.applied, p.waiting, p.test, p.tr, p.hr, p.offers, p.accepted, p.outTest, p.outTr, p.outHr,
      pct(p.answered, N), pct(p.applied, N), pct(p.offers, p.applied),
    ].map(v => (typeof v === 'string' ? safeCell(v) : v))
    r.getCell(4).numFmt = 'dd mmm yyyy'
    r.eachCell({ includeEmpty: true }, (c, n) => {
      c.border = border
      if (n >= 5) c.alignment = { horizontal: 'center' }
      if (i % 2) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.band } }
    })
    const tone: [number, Tone][] = [[6, 'red'], [7, 'grey'], [9, 'amber'], [13, 'offer'], [14, 'green'], [15, 'red'], [16, 'red'], [17, 'red']]
    for (const [n, t] of tone) { const c = r.getCell(n); if (Number(c.value) > 0) { c.fill = fillOf(t)!; c.font = { color: { argb: textOf(t) }, bold: t === 'offer' } } }
    if (p.j.archivedAt) r.getCell(3).font = { color: { argb: C.sub }, italic: true }
  })
  const last = 9 + per.length
  if (per.length) {
    const tr = fa.getRow(last + 1)
    tr.getCell(1).value = 'Total'
    for (let n = 5; n <= 17; n++) tr.getCell(n).value = { formula: `SUM(${fa.getColumn(n).letter}10:${fa.getColumn(n).letter}${last})` }
    tr.eachCell({ includeEmpty: true }, c => { c.font = { bold: true }; c.border = { top: { style: 'medium', color: { argb: C.title } } }; c.alignment = { horizontal: 'center' } })
    tr.getCell(1).alignment = { horizontal: 'left' }
    // visual cues: bars for volumes, a red→green scale for the rates
    const L = (n: number) => fa.getColumn(n).letter
    for (const [n, color] of [[5, 'FFF0A202'], [8, 'FF5B9BD5'], [13, 'FF63BE7B']] as const)
      fa.addConditionalFormatting({ ref: `${L(n)}10:${L(n)}${last}`, rules: [{ type: 'dataBar', priority: 1, cfvo: [{ type: 'min' }, { type: 'max' }], color: { argb: color } } as unknown as ExcelJS.ConditionalFormattingRule] })
    for (const n of [18, 19, 20])
      fa.addConditionalFormatting({ ref: `${L(n)}10:${L(n)}${last}`, rules: [{ type: 'colorScale', priority: 2, cfvo: [{ type: 'num', value: 0 }, { type: 'num', value: 50 }, { type: 'num', value: 100 }], color: [{ argb: 'FFF8696B' }, { argb: 'FFFFEB84' }, { argb: 'FF63BE7B' }] }] })
  }
  fa.columns.forEach((c, i) => (c.width = i === 0 ? 24 : i === 1 ? 28 : i < 4 ? 12 : 13))

  /* ── Sheet 2: Students × drives ── */
  const mx = wb.addWorksheet('Students × drives', { properties: { tabColor: { argb: 'FF5B9BD5' } } })
  const mcols = ['Sl No.', 'Registration No', 'Name', 'Batch', 'Placement Mail ID', ...per.map(p => `${p.j.company?.name ?? ''}\n${p.j.role}`), 'Answered', 'Group']
  titleBlock(mx, 'Every student × every chosen drive', sub, Math.min(mcols.length, 12))
  header(mx, 4, mcols)
  mx.getRow(4).height = 46
  students.forEach((s, i) => {
    const st = per.map(p => p.st[i])
    const n = st.filter(x => x.label !== 'No response').length
    const group = jobs.length && n >= jobs.length ? 'All answered' : n > 0 ? 'Partly answered' : 'Not answered yet'
    const r = mx.getRow(5 + i)
    r.values = [i + 1, s.regNo, safeCell(s.name), bName.get(String(s.batch)) ?? '', safeCell(s.personalEmail ?? ''), ...st.map(x => x.label), `${n}/${jobs.length}`, group]
    r.eachCell({ includeEmpty: true }, c => (c.border = border))
    st.forEach((x, k) => { const c = r.getCell(6 + k); c.fill = fillOf(x.tone)!; c.font = { color: { argb: textOf(x.tone) }, size: 10 }; c.alignment = { horizontal: 'center' } })
    const gt: Tone = group === 'All answered' ? 'green' : group === 'Partly answered' ? 'amber' : 'red'
    for (const c of [r.getCell(6 + st.length), r.getCell(7 + st.length)]) { c.fill = fillOf(gt)!; c.font = { bold: true, color: { argb: textOf(gt) } }; c.alignment = { horizontal: 'center' } }
  })
  mx.columns.forEach((c, i) => (c.width = i === 0 ? 7 : i === 1 ? 15 : i === 2 ? 32 : i === 3 ? 10 : i === 4 ? 30 : 20))
  mx.views = [{ state: 'frozen', xSplit: 3, ySplit: 4 }]
  mx.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4 + students.length, column: mcols.length } }

  /* ── One sheet per drive: individual analytics ── */
  for (const p of per) {
    const ws = wb.addWorksheet(sheetName(p.j.company?.name ?? 'Drive', used), { properties: { tabColor: { argb: p.j.archivedAt ? 'FFA1A1AA' : 'FF63BE7B' } } })
    titleBlock(ws, `${p.j.company?.name ?? ''} — ${p.j.role}`, `${p.j.archivedAt ? 'Archived' : p.j.status === 'open' ? 'Open' : 'Closed'} drive${p.j.deadline ? ` · deadline ${new Date(p.j.deadline).toLocaleDateString('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' })}` : ''}${p.j.ctcText || p.j.ctc ? ` · ${p.j.ctcText || `${p.j.ctc} LPA`}` : ''} · ${N} active students`, 8)
    // numbers
    const nums: [string, number, Tone][] = [
      ['Answered', p.answered, 'amber'], ['No response', p.noResponse, 'red'], ['Did not apply', p.notApplied, 'grey'], ['Applied', p.applied, 'blue'],
      ['Offers', p.offers, 'offer'], ['Accepted', p.accepted, 'green'],
    ]
    header(ws, 4, ['Measure', 'Students', '% of all'])
    nums.forEach(([l, v, t], i) => {
      const r = ws.getRow(5 + i)
      r.values = [l, v, pct(v, N) / 100]
      r.getCell(3).numFmt = '0.0%'
      r.eachCell(c => (c.border = border))
      r.getCell(1).fill = fillOf(t)!; r.getCell(1).font = { bold: true, color: { argb: textOf(t) } }
    })
    // funnel
    const funnel: [string, number][] = [['Applied', p.applied], ['Reached online test', p.test], ['Reached technical round', p.tr], ['Reached HR round', p.hr], ['Offer', p.offers]]
    header(ws, 4, ['Funnel stage', 'Students', '% of applied'], 5)
    funnel.forEach(([l, v], i) => {
      const r = ws.getRow(5 + i)
      r.getCell(5).value = l; r.getCell(6).value = v; r.getCell(7).value = pct(v, p.applied) / 100
      r.getCell(7).numFmt = '0.0%'
      for (const n of [5, 6, 7]) r.getCell(n).border = border
    })
    ws.addConditionalFormatting({ ref: 'F5:F9', rules: [{ type: 'dataBar', priority: 1, cfvo: [{ type: 'num', value: 0 }, { type: 'max' }], color: { argb: 'FF5B9BD5' } } as unknown as ExcelJS.ConditionalFormattingRule] })
    const out: [string, number][] = [['Not selected — online test', p.outTest], ['Not selected — technical', p.outTr], ['Not selected — HR', p.outHr]]
    out.forEach(([l, v], i) => {
      const r = ws.getRow(11 + i)
      r.getCell(5).value = l; r.getCell(6).value = v
      for (const n of [5, 6]) { r.getCell(n).border = border; if (v > 0) { r.getCell(n).fill = fillOf('red')!; r.getCell(n).font = { color: { argb: C.redText } } } }
    })
    // student list
    const top = 16
    ws.getCell(top - 1, 1).value = 'Students'; ws.getCell(top - 1, 1).font = { bold: true, size: 12 }
    header(ws, top, ['Sl No.', 'Registration No', 'Name', 'Batch', 'Placement Mail ID', 'Where they are', 'Status recorded', 'Last updated'])
    students.forEach((s, i) => {
      const a = statusOf.get(`${p.j._id}|${s._id}`)
      const x = p.st[i]
      const r = ws.getRow(top + 1 + i)
      r.values = [i + 1, s.regNo, safeCell(s.name), bName.get(String(s.batch)) ?? '', safeCell(s.personalEmail ?? ''), x.label, a?.status ?? '—', a?.updatedAt ? new Date(a.updatedAt) : '']
      r.getCell(8).numFmt = 'dd mmm yyyy'
      r.eachCell({ includeEmpty: true }, c => (c.border = border))
      const c = r.getCell(6); c.fill = fillOf(x.tone)!; c.font = { bold: true, color: { argb: textOf(x.tone) } }
    })
    ws.columns.forEach((c, i) => (c.width = [7, 16, 32, 10, 30, 26, 26, 14][i] ?? 14))
    ws.getColumn(5).width = 30
    ws.views = [{ state: 'frozen', ySplit: top }]
    ws.autoFilter = { from: { row: top, column: 1 }, to: { row: top + students.length, column: 8 } }
  }

  /* ── How to read ── */
  const hr = wb.addWorksheet('How to read', { properties: { tabColor: { argb: 'FFA1A1AA' } } })
  hr.getColumn(1).width = 30; hr.getColumn(2).width = 70
  const legend: [string, string, Tone][] = [
    ['Offer received / accepted', 'Selected by the company', 'offer'], ['HR round / offer declined', 'Late stage', 'green'],
    ['Online test / technical round', 'In the process', 'blue'], ['Applied — waiting', 'Applied, no reply yet', 'amber'],
    ['Not selected — …', 'Rejected at that stage', 'red'], ['No response', 'Student has not answered this drive yet', 'red'], ['Did not apply', 'Student answered “I didn’t apply”', 'grey'],
  ]
  hr.getCell(1, 1).value = 'Colours'; hr.getCell(1, 1).font = { bold: true, size: 13 }
  legend.forEach(([a, b, t], i) => { const r = hr.getRow(3 + i); r.values = [a, b]; r.getCell(1).fill = fillOf(t)!; r.getCell(1).font = { bold: true, color: { argb: textOf(t) } } })
  hr.getCell(12, 1).value = 'Funnel'; hr.getCell(12, 1).font = { bold: true, size: 13 }
  hr.getCell(13, 1).value = '“Reached online test” counts everyone at that stage or further (including those not selected at it). Rates are per active student unless stated.'
  hr.mergeCells(13, 1, 13, 2); hr.getCell(13, 1).alignment = { wrapText: true }; hr.getRow(13).height = 32

  return Buffer.from(await wb.xlsx.writeBuffer())
}
