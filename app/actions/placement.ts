'use server'
import { revalidatePath } from 'next/cache'
import type { Types } from 'mongoose'
import { assertStudentAccess, audit, can, currentUser, guard, rateLimit, studentScope, type Me } from '@/lib/auth'
import { ACTIVE_DRIVES, alertArchivedDriveUpdate, answersFor, selectDrives } from '@/lib/drives'
import { aiEnabled, AiError } from '@/lib/ai'
import { draftJob, findDrives, readJobPage } from '@/lib/job-ai'
import { applyDrives, planDrives, type PlanItem } from '@/lib/drive-import'
import { attempt, date, Invalid, link, list, need, num, OID, oid, oneOf, str, type State } from '@/lib/form'
import { appKey, changeKind, DRIVE_CHOICES, driveChoice, driveLocked, EDIT_MINUTES, LOCK_MESSAGE, OFFERED } from '@/lib/placement'
import { getStatuses } from '@/lib/settings'
import { notifyStudents, notifyUsers } from '@/lib/notify'
import { Application, Company, Job, Role, Student, User } from '@/models'

const JOB_TYPES = ['Full-time', 'Internship', 'Internship + Full-time', 'Contract'] as const

/* ───────────── Companies & jobs (placement staff) ───────────── */

export async function saveCompany(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const id = oid(fd, 'id')
    const me = await guard(id ? 'companies.edit' : 'companies.create')
    const doc = { name: need(fd, 'name', 'Company name', 120), logo: link(fd, 'logo'), website: link(fd, 'website'), description: str(fd, 'description', 2000), industry: str(fd, 'industry', 80), location: str(fd, 'location', 120) }
    if (id) await Company.updateOne({ _id: id }, { $set: doc })
    else await Company.create(doc)
    await audit(me, 'companies', id ? 'company.update' : 'company.create', id ?? doc.name, undefined, doc)
    revalidatePath('/companies')
    return { ok: 'Company saved.' }
  })
}

export async function deleteCompany(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const me = await guard('companies.delete')
    const c = await Company.findById(oid(fd, 'id')).lean()
    if (!c) throw new Invalid('Company not found.')
    if (await Job.exists({ company: c._id })) throw new Invalid('This company has job opportunities. Close or delete them first.')
    await Company.deleteOne({ _id: c._id })
    await audit(me, 'companies', 'company.delete', c._id, c)
    revalidatePath('/companies')
    return { ok: 'Company deleted.' }
  })
}

export async function saveJob(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const id = oid(fd, 'id')
    const me = await guard(id ? 'jobs.edit' : 'jobs.create')
    const company = await Company.findById(oid(fd, 'company')).select('name').lean()
    if (!company) throw new Invalid('Choose a company.')
    const doc = {
      company: company._id, role: need(fd, 'role', 'Job role', 120), description: str(fd, 'description', 5000),
      ctc: num(fd, 'ctc', { min: 0, max: 500, label: 'Salary package (LPA)' }), ctcText: str(fd, 'ctcText', 120), location: str(fd, 'location', 160),
      eligibility: str(fd, 'eligibility', 2000), skills: list(fd, 'skills'), deadline: date(fd, 'deadline'), link: link(fd, 'link'),
      process: str(fd, 'process', 2000), type: oneOf(fd, 'type', JOB_TYPES, 'Full-time'), status: oneOf(fd, 'status', ['draft', 'open', 'closed'] as const, 'open'),
    }
    const before = id ? await Job.findById(id).lean() : null
    // saving the form = a person reviewed it, so any "AI-filled — review" flag is cleared
    if (id) await Job.updateOne({ _id: id }, { $set: doc, $unset: { aiFields: 1 } })
    const job = id ? null : await Job.create(doc)
    await audit(me, 'jobs', id ? 'job.update' : 'job.create', id ?? job!._id, before, { ...doc, aiAssisted: fd.get('aiUsed') === '1' })
    if (doc.status === 'open' && before?.status !== 'open') {
      const students = await Student.find({ status: 'active' }).distinct('_id')
      await notifyStudents(students, { title: `New opportunity: ${company.name} — ${doc.role}`, body: [doc.ctcText || (doc.ctc ? `${doc.ctc} LPA` : ''), doc.deadline ? `Apply by ${doc.deadline.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', timeZone: 'Asia/Kolkata' })}` : ''].filter(Boolean).join(' · '), link: '/me/jobs' })
    }
    revalidatePath('/jobs')
    return { ok: 'Opportunity saved.' }
  })
}

export async function deleteJob(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const me = await guard('jobs.delete')
    const j = await Job.findById(oid(fd, 'id')).lean()
    if (!j) throw new Invalid('Opportunity not found.')
    if (await Application.exists({ job: j._id })) throw new Invalid('Students have applied to this opportunity. Close it instead.')
    await Job.deleteOne({ _id: j._id })
    await audit(me, 'jobs', 'job.delete', j._id, j)
    revalidatePath('/jobs')
    return { ok: 'Opportunity deleted.' }
  })
}

/** Keep a finished drive aside (or bring it back). Archived drives leave student views, counts and reminders; reports keep them. */
export async function setJobArchived(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const me = await guard('jobs.edit')
    const j = await Job.findById(oid(fd, 'id')).populate<{ company: { name: string } }>('company', 'name').lean()
    if (!j) throw new Invalid('Opportunity not found.')
    const archive = fd.get('archive') === '1'
    await Job.updateOne({ _id: j._id }, archive ? { $set: { archivedAt: new Date(), archivedAuto: false } } : { $set: { archivedAt: null }, $unset: { archivedAuto: 1 } })
    await audit(me, 'jobs', archive ? 'job.archive' : 'job.unarchive', j._id, undefined, { role: j.role, company: j.company?.name })
    for (const p of ['/jobs', '/overview', '/placement', '/me/jobs']) revalidatePath(p)
    return { ok: archive ? `${j.company?.name} · ${j.role} archived — hidden from students and left out of counts.` : `${j.company?.name} · ${j.role} is active again.` }
  })
}

/** Overview pop-up: who answered the chosen drives ("active" · "all" · comma list of drive ids). */
export async function loadDriveAnswers(sel: string) {
  const me = await guard('applications.view')
  const pick = await selectDrives(String(sel ?? '').slice(0, 2000))
  const { total, rows } = await answersFor(pick.jobs, await studentScope(me))
  return { label: pick.label, total, rows }
}

/* ───────────── Applications (students and placement staff) ───────────── */

/** Resolves who the application is for: a student always acts on themselves; staff need permission and scope. */
async function actor(fd: FormData, perm: 'applications.create' | 'applications.edit') {
  const me = await currentUser()
  if (!me) throw new Invalid('Your session has expired. Sign in again.')
  if (me.student) return { me, student: me.student as Types.ObjectId | string }
  if (!can(me, perm)) throw new Invalid('You do not have permission to do that.')
  const student = oid(fd, 'student')
  if (!student) throw new Invalid('Choose a student.')
  await assertStudentAccess(me, student)
  return { me, student }
}

const entry = (me: Me, from: string | null, to: string, remarks?: string) => ({ from, to, by: me._id, byName: me.name, at: new Date(), remarks })

export async function applyToJob(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const { me, student } = await actor(fd, 'applications.create')
    const job = await Job.findById(oid(fd, 'job')).populate<{ company: { name: string } }>('company', 'name').lean()
    if (!job || job.status !== 'open') throw new Invalid('This opportunity is not open.')
    if (job.deadline && job.deadline < new Date()) throw new Invalid('The application deadline has passed.')
    const key = appKey(job.company.name, job.role)
    if (await Application.exists({ student, $or: [{ job: job._id }, { key }] })) throw new Invalid('You have already applied to this opportunity.')
    const a = await Application.create({ student, job: job._id, company: job.company.name, role: job.role, key, link: job.link, appliedOn: new Date(), source: 'MARQ', status: 'Applied', history: [entry(me, null, 'Applied')] })
    await audit(me, 'applications', 'application.create', a._id, undefined, { job: job._id })
    revalidatePath('/me/jobs')
    revalidatePath('/me/applications')
    return { ok: `Applied to ${job.company.name} — ${job.role}. Remember to complete the company's own application link if there is one.` }
  })
}

export async function saveApplication(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const statuses = await getStatuses()
    const id = oid(fd, 'id')
    const { me, student } = await actor(fd, id ? 'applications.edit' : 'applications.create')
    const company = need(fd, 'company', 'Company name', 120), role = need(fd, 'role', 'Job role', 120)
    const docs = [1, 2, 3].map(i => ({ title: str(fd, `docTitle${i}`, 120), url: link(fd, `docUrl${i}`) })).filter(d => d.url)
    const set = { company, role, key: appKey(company, role), link: link(fd, 'link'), appliedOn: date(fd, 'appliedOn'), source: str(fd, 'source', 60) || 'Self', remarks: str(fd, 'remarks', 2000), docs }
    if (id) {
      const before = await Application.findOne({ _id: id, student }).lean()
      if (!before) throw new Invalid('Application not found.')
      if (me.student && driveLocked(before)) throw new Invalid(LOCK_MESSAGE)
      if (before.job) Object.assign(set, { company: before.company, role: before.role, key: before.key }) // linked to a published job: keep its identity
      await Application.updateOne({ _id: id }, { $set: set })
      await audit(me, 'applications', 'application.update', id, before, set)
      if (me.student && before.job && (await Job.exists({ _id: before.job, archivedAt: { $ne: null } }))) await alertArchivedDriveUpdate(before, before.status, `${before.status} (details edited)`)
    } else {
      const status = oneOf(fd, 'status', statuses, 'Applied')
      const a = await Application.create({ ...set, student, status, history: [entry(me, null, status, set.remarks)] })
      await audit(me, 'applications', 'application.create', a._id, undefined, { company, role })
    }
    revalidatePath('/me/applications')
    revalidatePath('/applications')
    return { ok: 'Application saved.' }
  })
}

/** Status changes append to history; earlier entries are never rewritten. */
export async function setApplicationStatus(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const statuses = await getStatuses()
    const { me, student } = await actor(fd, 'applications.edit')
    const id = oid(fd, 'id')
    const status = oneOf(fd, 'status', statuses)
    const remarks = str(fd, 'remarks', 1000)
    const before = await Application.findOne({ _id: id, student }).lean()
    if (!before) throw new Invalid('Application not found.')
    const kind = me.student ? changeKind(before, status) : 'free'
    if (!kind) throw new Invalid(LOCK_MESSAGE)
    if (before.status === status && !remarks) throw new Invalid('Choose a different status or add a remark.')
    await Application.updateOne({ _id: before._id }, { $set: { status, ...(kind === 'correction' ? { correctedAt: new Date() } : {}) }, $push: { history: entry(me, before.status, status, remarks) } })
    await audit(me, 'applications', 'application.status', before._id, { status: before.status }, { status, remarks })
    if (me.student && before.job && (await Job.exists({ _id: before.job, archivedAt: { $ne: null } }))) await alertArchivedDriveUpdate(before, before.status, status)
    if (!me.student) await notifyStudents([before.student], { title: `${before.company}: ${status}`, body: remarks, link: '/me/applications' })
    revalidatePath('/me/applications')
    revalidatePath('/applications')
    return { ok: `Status updated to ${status}.` }
  })
}



/** Student answers "Status of the candidate for this drive" for a published opportunity (open or closed). */
export async function setDriveStatus(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const me = await currentUser()
    if (!me?.student) throw new Invalid('Only students report their own drive status.')
    const job = await Job.findById(oid(fd, 'job')).populate<{ company: { name: string } }>('company', 'name').lean()
    if (!job || job.status === 'draft') throw new Invalid('Opportunity not found.')
    if (job.archivedAt) throw new Invalid('This drive is archived. To change it, contact the Director or the IRP admin.')
    const status = oneOf(fd, 'status', DRIVE_CHOICES.map(c => c.value))
    const note = str(fd, 'remarks', 500)
    const key = appKey(job.company.name, job.role)
    const existing = await Application.findOne({ student: me.student, $or: [{ job: job._id }, { key }] }).lean()
    const choice = driveChoice(status)!
    const kind = existing ? changeKind(existing, status) : 'free'
    if (!kind) throw new Invalid(LOCK_MESSAGE)
    if ((status === 'Accepted' || status === 'Declined') && !OFFERED.includes(existing?.status ?? '')) throw new Invalid('You can only accept or decline after an offer.')
    const newOffer = status === 'Offered' && !OFFERED.includes(existing?.status ?? '') // an offer already on record (incl. accepted/declined) is not reported again
    if (newOffer && str(fd, 'confirmOffer', 5) !== 'yes') throw new Invalid('Please confirm that you received an offer.')
    const remarks = newOffer ? ['Student confirmed: offer received', note].filter(Boolean).join(' — ') : note
    let appId: Types.ObjectId
    // the 10-minute window starts at the first save and does not stretch with later edits; a forward move after it opens a
    // new one; a correction (the once-a-day step back) does not open a window, or it could be repeated without limit
    const editUntil = kind === 'correction' ? existing!.editUntil! : existing?.editUntil && +existing.editUntil > Date.now() ? existing.editUntil : new Date(Date.now() + EDIT_MINUTES * 60_000)
    if (!existing) {
      const created = await Application.create({ editUntil, student: me.student, job: job._id, company: job.company.name, role: job.role, key, link: job.link, appliedOn: status === 'Not Applied' ? undefined : new Date(), source: 'MARQ', status, remarks, history: [entry(me, null, status, remarks)] })
      appId = created._id
    } else if (existing.status !== status || note) {
      await Application.updateOne(
        { _id: existing._id },
        { $set: { status, editUntil, ...(kind === 'correction' ? { correctedAt: new Date() } : {}), ...(existing.job ? {} : { job: job._id }), ...(!existing.appliedOn && status !== 'Not Applied' ? { appliedOn: new Date() } : {}) }, $unset: { nudgedAt: 1 }, $push: { history: entry(me, existing.status, status, remarks) } },
      )
      appId = existing._id
    } else return { ok: 'No change.' }
    await audit(me, 'applications', 'drive.status', job._id, { status: existing?.status ?? null }, { status })
    if (newOffer) {
      await audit(me, 'applications', 'drive.offerReported', appId, { status: existing?.status ?? null }, { status, company: job.company.name })
      const roles = await Role.find({ $or: [{ perms: '*' }, { perms: 'applications.edit' }] }).distinct('_id')
      const staff = await User.find({ role: { $in: roles }, status: 'active' }).distinct('_id')
      await notifyUsers(staff, { title: `Offer reported: ${me.name} — ${job.company.name}`, body: 'Please verify with the student.', link: `/applications/${appId}` })
      revalidatePath('/applications')
    } else if (status === 'Accepted') await audit(me, 'applications', 'drive.offerAccepted', appId, { status: existing?.status ?? null }, { status, company: job.company.name })
    revalidatePath('/me/jobs')
    revalidatePath('/me/applications')
    revalidatePath('/me')
    const ok = newOffer ? '🎉 Congratulations! Your offer is recorded — the placement team will verify it with you.' : `Saved: ${choice.summary}.${kind === 'correction' ? ' (That was today’s correction for this drive.)' : ''}`
    return { ok, data: { status, summary: choice.summary, editUntil: new Date(editUntil).toISOString(), correctedAt: kind === 'correction' ? new Date().toISOString() : undefined } }
  })
}

/** Director / IRP admin: give the student a fresh edit window on a locked drive status. */
export async function reopenDriveStatus(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const me = await guard('applications.edit')
    const a = await Application.findById(oid(fd, 'id')).lean()
    if (!a || !a.job) throw new Invalid('Application not found.')
    await Application.updateOne({ _id: a._id }, { $set: { editUntil: new Date(Date.now() + EDIT_MINUTES * 60_000) } }, { timestamps: false })
    await audit(me, 'applications', 'drive.reopened', a._id, undefined, { company: a.company, minutes: EDIT_MINUTES })
    await notifyStudents([a.student], { title: `You can update ${a.company} again`, body: `The placement team reopened your status for ${EDIT_MINUTES} minutes.`, link: '/me/jobs' })
    revalidatePath('/applications')
    revalidatePath('/me/jobs')
    return { ok: `Reopened for ${EDIT_MINUTES} minutes. The student was notified.` }
  })
}

/* ───────────── AI: job profiles ───────────── */

/** "Fill with AI" in the job form: read pasted text and/or the job link and return a draft for staff to review. */
export async function aiDraftJob(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const me = await guard(oid(fd, 'id') ? 'jobs.edit' : 'jobs.create')
    if (!aiEnabled()) throw new Invalid('AI is not set up on this server.')
    if (!(await rateLimit(`ai:${me._id}`, 30, 600))) throw new Invalid('Too many AI requests — try again in a few minutes.')
    const pasted = str(fd, 'aiText', 30_000)
    const url = str(fd, 'link', 500)
    try {
      const page = !pasted && url ? await readJobPage(url) : ''
      const source = [pasted, page].filter(Boolean).join('\n\n')
      if (!source) throw new Invalid('Paste the job description, or fill in the application link first.')
      const company = oid(fd, 'company') ? (await Company.findById(oid(fd, 'company')).select('name').lean())?.name : undefined
      const d = await draftJob(source, { company, role: str(fd, 'role', 120) || undefined })
      await audit(me, 'jobs', 'job.aiDraft', oid(fd, 'id') ?? 'new', undefined, { model: d.model, from: pasted ? 'pasted text' : 'job link' })
      return { ok: `AI filled the form from the ${pasted ? 'pasted text' : 'job page'} — please check before saving.`, data: d }
    } catch (e) {
      if (e instanceof AiError) throw new Invalid(e.message)
      throw e
    }
  })
}

const AI_FILLABLE = ['description', 'skills', 'eligibility', 'process', 'location', 'ctcText', 'deadline', 'type'] as const
/** Drives worth filling from their link: active, with a link, missing a description or skills. */
async function aiFillCandidates(onlyId?: string) {
  const q: Record<string, unknown> = onlyId ? { _id: onlyId } : { ...ACTIVE_DRIVES, link: { $nin: [null, ''] }, $or: [{ description: { $in: [null, ''] } }, { skills: { $size: 0 } }], aiFilledAt: null }
  return Job.find(q).populate<{ company: { name: string } }>('company', 'name').lean()
}
export async function aiFillCount() {
  await guard('jobs.edit')
  return aiEnabled() ? (await aiFillCandidates()).length : 0
}

/** Bulk: read each drive's official page and fill ONLY its empty fields; marks what AI filled for review. Short batches — call until remaining = 0. */
export async function aiFillFromLinks(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const t0 = Date.now()
    const me = await guard('jobs.edit')
    if (!aiEnabled()) throw new Invalid('AI is not set up on this server.')
    const jobs = await aiFillCandidates(oid(fd, 'id'))
    let filled = 0
    const failed: string[] = []
    for (const j of jobs) {
      if (Date.now() - t0 > 20_000) break // stay inside the server time limit; the button calls again
      const name = `${j.company?.name ?? ''} · ${j.role}`
      try {
        if (!j.link) throw new AiError('no link')
        const d = await draftJob(await readJobPage(j.link), { company: j.company?.name, role: j.role })
        const empty = (k: string) => { const v = (j as Record<string, unknown>)[k]; return v == null || v === '' || (Array.isArray(v) && !v.length) }
        const pkg = [d.stipend && `Stipend ${d.stipend}`, d.ctc && `CTC ${d.ctc}`].filter(Boolean).join(' · ')
        const proposal: Record<string, unknown> = { description: d.description, skills: d.skills, eligibility: d.eligibility, process: d.process, location: d.location, ctcText: pkg, deadline: d.deadline ? new Date(d.deadline) : '', type: d.type }
        const set: Record<string, unknown> = {}
        for (const k of AI_FILLABLE) if (empty(k) && proposal[k] && !(Array.isArray(proposal[k]) && !(proposal[k] as unknown[]).length)) set[k] = proposal[k]
        if (!j.ctc && d.ctcLpa) set.ctc = d.ctcLpa
        await Job.updateOne({ _id: j._id }, { $set: { ...set, aiFields: Object.keys(set), aiFilledAt: new Date() } })
        await audit(me, 'jobs', 'job.aiFill', j._id, undefined, { fields: Object.keys(set), model: d.model })
        filled++
      } catch (e) {
        failed.push(`${name}: ${e instanceof AiError ? e.message : 'error'}`)
        await Job.updateOne({ _id: j._id }, { $set: { aiFilledAt: new Date(), aiFields: [] } }) // don't retry it on every click
      }
    }
    revalidatePath('/jobs')
    const remaining = (await aiFillCandidates()).length
    return { ok: `Filled ${filled}`, data: { filled, failed, remaining } }
  })
}

/* ───────────── AI import: paste any text → create / update companies and drives ───────────── */

/** Step 1: read the text with AI and compare with MARQ. Nothing is saved. */
export async function aiImportPlan(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const me = await guard('jobs.create')
    if (!aiEnabled()) throw new Invalid('AI is not set up on this server.')
    if (!(await rateLimit(`ai:${me._id}`, 30, 600))) throw new Invalid('Too many AI requests — try again in a few minutes.')
    let found
    try { found = await findDrives(str(fd, 'text', 30_000)) } catch (e) { if (e instanceof AiError) throw new Invalid(e.message); throw e }
    const items = await planDrives(found.drives)
    await audit(me, 'jobs', 'job.aiImportRead', `${items.length} drives`, undefined, { model: found.model, create: items.filter(i => i.action === 'create').length, update: items.filter(i => i.action === 'update').length })
    return { ok: `Found ${items.length} drive${items.length === 1 ? '' : 's'} — check and save.`, data: { items, model: found.model } }
  })
}

/** Step 2: save what the staff ticked — new companies, new drives (published) and updates to existing drives. */
export async function aiImportApply(_: State, fd: FormData): Promise<State> {
  return attempt(async () => {
    const me = await guard('jobs.create')
    await guard('jobs.edit')
    let items: PlanItem[]
    try { items = JSON.parse(str(fd, 'items', 400_000)) } catch { throw new Invalid('The preview could not be read. Read the text again.') }
    if (!Array.isArray(items) || !items.length) throw new Invalid('Tick at least one drive to save.')
    const { created, updated, companies, newDrives } = await applyDrives(me, items, 'jobs page')
    for (const p of ['/jobs', '/me/jobs', '/placement', '/overview']) revalidatePath(p)
    return { ok: `Saved: ${created} new drive${created === 1 ? '' : 's'}${companies ? ` (${companies} new compan${companies === 1 ? 'y' : 'ies'})` : ''}, ${updated} updated.${newDrives.length ? ' Students were notified.' : ''}` }
  })
}
