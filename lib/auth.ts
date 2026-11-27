import 'server-only'
import { cache } from 'react'
import { cookies, headers } from 'next/headers'
import { redirect } from 'next/navigation'
import type { Types } from 'mongoose'
import { db } from './db'
import { cookieName, MAX_AGE, seal, sign, unseal, verify } from './session'
import { hasPerm, type Perm, type Scope } from './rbac'
import { AuditLog, Batch, RateLimit, Role, Student, User } from '@/models'
import { Invalid } from './form'

export type Me = {
  _id: Types.ObjectId
  name: string
  email: string
  type: string
  roleKey: string
  roleName: string
  perms: string[]
  scope: Scope
  student?: Types.ObjectId // set for student-portal users
  preview?: { admin: string } // Super Admin viewing the portal as the demo student
}

export const previewCookie = () => `${cookieName()}-preview`
export const PREVIEW_HOURS = 8

export const currentUser = cache(async (): Promise<Me | null> => {
  const s = await verify((await cookies()).get(cookieName())?.value)
  if (!s) return null
  await db()
  const u = await User.findById(s.sub).select('name email type role status sessionVersion student').lean()
  if (!u || u.status !== 'active' || u.sessionVersion !== s.v) return null
  const role = await Role.findById(u.role).lean()
  if (!role) return null
  // Super Admin preview: act as the demo student (hidden from every list and count) until "Exit preview"
  if (role.perms?.includes('*')) {
    const pv = await unseal<{ admin: string }>((await cookies()).get(previewCookie())?.value)
    if (pv?.admin === String(u._id)) {
      const d = await User.findOne({ demo: true }).select('name email role student').lean()
      const dRole = d ? await Role.findById(d.role).lean() : null
      if (d?.student && dRole) return {
        _id: d._id, name: d.name, email: d.email, type: 'student', roleKey: dRole.key, roleName: 'Demo student (preview)',
        perms: dRole.perms ?? [], scope: (dRole.scope as Scope) ?? 'assigned', student: d.student, preview: { admin: u.name },
      }
    }
  }
  return {
    _id: u._id, name: u.name, email: u.email, type: u.type ?? 'administrative',
    roleKey: role.key, roleName: role.name, perms: role.perms ?? [], scope: (role.scope as Scope) ?? 'all',
    student: role.portal === 'student' ? (u.student ?? undefined) : undefined,
  }
})

export const can = (me: Me | null, p: Perm) => !!me && hasPerm(me.perms, p)

export async function requireUser() {
  const me = await currentUser()
  if (!me) redirect('/login')
  return me
}

/** Pages: redirect when the permission is missing. */
export async function requirePage(p: Perm) {
  const me = await requireUser()
  if (!can(me, p)) redirect('/denied')
  return me
}

/** Student portal pages. The student id always comes from the session, never the URL. */
export async function requireStudent() {
  const me = await requireUser()
  if (!me.student) redirect('/')
  return me as Me & { student: Types.ObjectId }
}

/** Server actions / route handlers: throw a user-facing error when the permission is missing. */
export async function guard(p: Perm) {
  const me = await currentUser()
  if (!me) throw new Invalid('Your session has expired. Sign in again.')
  if (!can(me, p)) throw new Invalid('You do not have permission to do that.')
  return me
}

/** Mongo filter on Student limiting what this user may see. `null` = everything. */
export const studentScope = cache(async (me: Me): Promise<Record<string, unknown>> => {
  if (me.student) return { _id: me.student }
  if (me.scope === 'all') return {}
  const batches = await Batch.find({ trainers: me._id }).distinct('_id')
  return { $or: [{ mentor: me._id }, { batch: { $in: batches } }] }
})

export async function scopedStudentIds(me: Me) {
  const f = await studentScope(me)
  return Object.keys(f).length ? Student.find(f).distinct('_id') : null
}

export async function assertStudentAccess(me: Me, studentId: string | Types.ObjectId) {
  const f = await studentScope(me)
  if (!Object.keys(f).length) return
  if (!(await Student.exists({ $and: [{ _id: studentId }, f] }))) throw new Invalid('You do not have access to this student.')
}

const cookieOptions = (maxAge: number) => ({ httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax' as const, path: '/', maxAge })

export async function startSession(u: { _id: unknown; sessionVersion: number }) {
  ;(await cookies()).set(cookieName(), await sign({ sub: String(u._id), v: u.sessionVersion }), cookieOptions(MAX_AGE))
}

export async function startPreview(adminId: unknown) {
  ;(await cookies()).set(previewCookie(), await seal({ admin: String(adminId) }, PREVIEW_HOURS * 3600), cookieOptions(PREVIEW_HOURS * 3600))
}
export async function endPreview() {
  ;(await cookies()).set(previewCookie(), '', cookieOptions(0))
}

export async function endSession() {
  ;(await cookies()).set(cookieName(), '', cookieOptions(0))
}

export async function clientIp() {
  // outside a request (scripts, the Telegram poller) there are no headers
  const h = await Promise.resolve().then(() => headers()).catch(() => null)
  if (!h) return undefined
  return h.get('x-real-ip') ?? h.get('x-forwarded-for')?.split(',')[0]?.trim() ?? undefined
}

export async function audit(me: Pick<Me, '_id' | 'name'> | null, module: string, action: string, target?: unknown, before?: unknown, after?: unknown) {
  await AuditLog.create({ actor: me?._id, actorName: me?.name ?? 'system', module, action, target: target == null ? undefined : String(target), before, after, ip: await clientIp() })
  // one line per audited action so activity shows in Vercel runtime logs (ids only — no names, emails or values)
  console.info(JSON.stringify({ event: action, module, target: target == null ? undefined : String(target), actor: me?._id ? String(me._id) : 'system' }))
}

/** Fixed-window limiter stored in Mongo so it holds across serverless instances. */
export async function rateLimit(key: string, max: number, windowSec: number) {
  const now = Date.now()
  const doc = await RateLimit.findOneAndUpdate(
    { key, expiresAt: { $gt: new Date(now) } },
    { $inc: { count: 1 } },
    { returnDocument: 'after' },
  ).lean()
  if (doc) return doc.count <= max
  await RateLimit.updateOne({ key }, { $set: { count: 1, expiresAt: new Date(now + windowSec * 1000) } }, { upsert: true }).catch(() => {}) // lost race = other request reset it
  return true
}

/** Assigned-scope staff (trainers) may only act on batches they train. */
export async function assertBatchAccess(me: Me, batchId?: string | Types.ObjectId | null) {
  if (me.scope === 'all') return
  if (!batchId || !(await Batch.exists({ _id: batchId, trainers: me._id }))) throw new Invalid('You can only manage batches you train.')
}
