import mongoose, { Schema, type InferSchemaType, type Model, type Types } from 'mongoose'

const { ObjectId, Mixed } = Schema.Types
type Doc<S extends Schema> = InferSchemaType<S> & { _id: Types.ObjectId; createdAt: Date; updatedAt: Date }
function model<S extends Schema>(name: string, schema: S, hide?: 'self' | 'student') {
  if (hide && !mongoose.models[name]) hideDemo(schema, hide)
  return (mongoose.models[name] as Model<Doc<S>>) || mongoose.model<Doc<S>>(name, schema)
}
const ts = { timestamps: true }

/* ───────────── Demo student (Super Admin preview) ─────────────
   One student + login flagged demo: true. Every read that is not about a specific record (_id / student / demo
   in the filter) leaves it out, so the demo never appears in lists, registers, reports, leaderboards or counts. */

type F = Record<string, unknown> | null | undefined
const mentions = (f: F, keys: string[]): boolean =>
  !!f && typeof f === 'object' && (keys.some(k => k in f) || ['$and', '$or'].some(op => Array.isArray(f[op]) && (f[op] as F[]).some(x => mentions(x, keys))))

let demoCache: { at: number; student?: Types.ObjectId } | null = null
export const clearDemoCache = () => { demoCache = null }
async function demoStudentId() {
  if (!demoCache || Date.now() - demoCache.at > 60_000) {
    const d = await mongoose.connection.collection('students').findOne({ demo: true }, { projection: { _id: 1 } })
    demoCache = { at: Date.now(), student: d?._id as Types.ObjectId | undefined }
  }
  return demoCache.student
}

const READS = ['find', 'findOne', 'countDocuments', 'distinct'] as const
type Q = mongoose.Query<unknown, unknown>
type A = mongoose.Aggregate<unknown>
const firstMatch = (agg: A) => (agg.pipeline()[0] as { $match?: F } | undefined)?.$match
function hideDemo(schema: Schema, hide: 'self' | 'student') {
  for (const op of READS) {
    if (hide === 'self') schema.pre(op, function (this: Q) { if (!mentions(this.getFilter(), ['_id', 'demo'])) this.where({ demo: { $ne: true } }) })
    else schema.pre(op, async function (this: Q) {
      if (mentions(this.getFilter(), ['_id', 'student'])) return
      const id = await demoStudentId()
      if (id) this.where({ student: { $ne: id } })
    })
  }
  if (hide === 'self') schema.pre('aggregate', function (this: A) { if (!mentions(firstMatch(this), ['_id', 'demo'])) this.pipeline().unshift({ $match: { demo: { $ne: true } } }) })
  else schema.pre('aggregate', async function (this: A) {
    if (mentions(firstMatch(this), ['_id', 'student'])) return
    const id = await demoStudentId()
    if (id) this.pipeline().unshift({ $match: { student: { $ne: id } } })
  })
}

/* ───────────── Identity & access ───────────── */

const roleSchema = new Schema(
  {
    key: { type: String, required: true, unique: true, lowercase: true, trim: true },
    name: { type: String, required: true, trim: true },
    description: String,
    perms: { type: [String], default: [] },
    scope: { type: String, enum: ['all', 'assigned'], default: 'all' },
    portal: { type: String, enum: ['student', null], default: null },
    system: { type: Boolean, default: false }, // built-in: can't be deleted or renamed
  },
  ts,
)
export const Role = model('Role', roleSchema)

const userSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, trim: true, lowercase: true },
    empId: { type: String, trim: true, uppercase: true, index: { unique: true, sparse: true } },
    username: { type: String, trim: true, lowercase: true, index: { unique: true, sparse: true } }, // optional sign-in name (staff)
    phone: String,
    department: String,
    designation: String,
    type: { type: String, enum: ['administrative', 'faculty', 'mentor', 'trainer', 'student'], default: 'administrative' },
    role: { type: ObjectId, ref: 'Role', required: true, index: true },
    status: { type: String, enum: ['invited', 'active', 'inactive'], default: 'invited', index: true },
    student: { type: ObjectId, ref: 'Student', index: { unique: true, sparse: true } },
    passwordHash: { type: String, select: false },
    sessionVersion: { type: Number, default: 0 },
    demo: Boolean, // the Super Admin preview login — hidden from every list and count
    failedLogins: { type: Number, default: 0 },
    lockedUntil: Date,
    lastLoginAt: Date,
    activatedAt: Date,
    // one-time activation / reset link; only the sha256 is stored
    tokenHash: { type: String, select: false, index: { sparse: true } },
    tokenPurpose: { type: String, enum: ['activate', 'reset'], select: false },
    tokenExpires: { type: Date, select: false },
    invitedAt: Date,
    createdBy: { type: ObjectId, ref: 'User' },
  },
  ts,
)
export const User = model('User', userSchema, 'self')

/* ───────────── Students & training ───────────── */

const studentSchema = new Schema(
  {
    regNo: { type: String, required: true, unique: true, trim: true, uppercase: true },
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, trim: true, lowercase: true },
    personalEmail: { type: String, trim: true, lowercase: true },
    phone: String,
    department: { type: String, index: true },
    specialization: String,
    year: String,
    section: String,
    photoUrl: String, // Google Drive share link; blank → GitHub avatar. Image bytes are never stored.
    batch: { type: ObjectId, ref: 'Batch', index: true },
    mentor: { type: ObjectId, ref: 'User', index: true },
    status: { type: String, enum: ['active', 'on_hold', 'withdrawn', 'completed', 'dropped'], default: 'active', index: true },
    // Dropped (Director): attendance shows "D" from this day on; login switched off; left out of every list and count, kept in reports
    dropped: { day: String, reason: String, by: { type: ObjectId, ref: 'User' }, byName: String, at: Date, userStatus: String },
    // student-maintained
    handles: { leetcode: String, codechef: String, codeforces: String, github: String },
    professional: { headline: String, linkedin: String, github: String, portfolio: String, resume: String, skills: [String] },
    onLeaderboard: { type: Boolean, default: true },
    demo: Boolean, // the Super Admin preview student — hidden from every list and count
    onboardedAt: Date, // set once coding profiles + profile are complete (self-registration flow)
  },
  ts,
)
studentSchema.index({ name: 'text', regNo: 'text', email: 'text' })
export const Student = model('Student', studentSchema, 'self')

const programSchema = new Schema(
  { name: { type: String, required: true, trim: true }, description: String, startDate: Date, endDate: Date, status: { type: String, enum: ['planned', 'running', 'completed'], default: 'running' } },
  ts,
)
export const Program = model('Program', programSchema)

const batchSchema = new Schema(
  { name: { type: String, required: true, trim: true }, program: { type: ObjectId, ref: 'Program', required: true, index: true }, trainers: [{ type: ObjectId, ref: 'User' }], startDate: Date, endDate: Date },
  ts,
)
batchSchema.index({ program: 1, name: 1 }, { unique: true })
export const Batch = model('Batch', batchSchema)

const sessionSchema = new Schema(
  {
    batch: { type: ObjectId, ref: 'Batch', index: true }, // null for cohort-wide daily-register periods
    register: { type: ObjectId, ref: 'DailyRegister', index: true }, // set = locked; changes only via director-approved requests
    title: { type: String, required: true, trim: true },
    topics: [String],
    trainer: { type: ObjectId, ref: 'User', index: true },
    date: { type: Date, required: true, index: true },
    start: String, // HH:MM IST
    end: String,
    mode: { type: String, enum: ['Offline', 'Online'], default: 'Offline' },
    venue: String,
    materials: [{ title: String, url: String }],
    status: { type: String, enum: ['scheduled', 'completed', 'cancelled'], default: 'scheduled', index: true },
    feedback: [{ student: { type: ObjectId, ref: 'Student' }, rating: { type: Number, min: 1, max: 5 }, comment: String, at: { type: Date, default: Date.now } }],
  },
  ts,
)
export const TrainingSession = model('TrainingSession', sessionSchema)

// Cohort-wide period attendance for one IST day, posted once and then locked.
const registerSchema = new Schema(
  {
    day: { type: String, required: true }, // YYYY-MM-DD (IST)
    batch: { type: ObjectId, ref: 'Batch', index: true }, // one register per batch per day
    periods: [{ _id: false, no: Number, start: String, end: String }],
    students: Number,
    absences: Number,
    submittedBy: { type: ObjectId, ref: 'User' },
    requests: [{
      student: { type: ObjectId, ref: 'Student' },
      period: Number,
      from: String,
      to: { type: String, enum: ['present', 'absent'] },
      reason: String,
      by: { type: ObjectId, ref: 'User' },
      byName: String,
      at: { type: Date, default: Date.now },
      status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
      decidedBy: { type: ObjectId, ref: 'User' },
      decidedByName: String,
      decidedAt: Date,
    }],
  },
  ts,
)
registerSchema.index({ day: 1, batch: 1 }, { unique: true })
export const DailyRegister = model('DailyRegister', registerSchema)

const correction = { from: String, to: String, by: { type: ObjectId, ref: 'User' }, at: { type: Date, default: Date.now }, reason: String }
const attendanceSchema = new Schema(
  {
    session: { type: ObjectId, ref: 'TrainingSession', required: true },
    student: { type: ObjectId, ref: 'Student', required: true, index: true },
    status: { type: String, enum: ['present', 'absent', 'late', 'excused'], required: true },
    date: { type: Date, required: true, index: true }, // copied from the session for monthly reports
    markedBy: { type: ObjectId, ref: 'User' },
    history: [correction],
  },
  ts,
)
attendanceSchema.index({ session: 1, student: 1 }, { unique: true })
export const Attendance = model('Attendance', attendanceSchema, 'student')

/* ───────────── Assessments & mentorship ───────────── */

const assessmentSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    category: { type: String, required: true, index: true },
    maxMarks: { type: Number, required: true, min: 1 },
    date: { type: Date, required: true, index: true },
    durationMin: Number,
    trainer: { type: ObjectId, ref: 'User' },
    batches: [{ type: ObjectId, ref: 'Batch' }],
    remarks: String,
    status: { type: String, enum: ['scheduled', 'completed'], default: 'scheduled' },
  },
  ts,
)
export const Assessment = model('Assessment', assessmentSchema)

const resultSchema = new Schema(
  {
    assessment: { type: ObjectId, ref: 'Assessment', required: true },
    student: { type: ObjectId, ref: 'Student', required: true, index: true },
    marks: { type: Number, min: 0, default: null }, // null = absent
    remarks: String,
    enteredBy: { type: ObjectId, ref: 'User' },
    history: [{ from: Number, to: Number, by: { type: ObjectId, ref: 'User' }, at: { type: Date, default: Date.now } }],
  },
  ts,
)
resultSchema.index({ assessment: 1, student: 1 }, { unique: true })
export const AssessmentResult = model('AssessmentResult', resultSchema, 'student')

const rating = { type: Number, min: 1, max: 5 }
const evaluationSchema = new Schema(
  {
    student: { type: ObjectId, ref: 'Student', required: true, index: true },
    mentor: { type: ObjectId, ref: 'User', required: true, index: true },
    date: { type: Date, default: Date.now },
    ratings: { technical: rating, coding: rating, communication: rating, aptitude: rating, attitude: rating },
    strengths: String,
    weaknesses: String,
    recommendations: String,
    remarks: String,
    followUp: { date: Date, note: String, done: { type: Boolean, default: false } },
  },
  ts,
)
export const Evaluation = model('Evaluation', evaluationSchema, 'student')

/* ───────────── Coding platforms ───────────── */

const codingStatSchema = new Schema(
  {
    student: { type: ObjectId, ref: 'Student', required: true },
    platform: { type: String, enum: ['leetcode', 'codechef', 'codeforces', 'github'], required: true },
    handle: String,
    status: { type: String, enum: ['ok', 'not_found', 'error'], default: 'ok' },
    error: String,
    rating: Number,
    maxRating: Number,
    contests: Number,
    lastChange: Number,
    solved: Number,
    easy: Number,
    medium: Number,
    hard: Number,
    history: [{ _id: false, name: String, rating: Number, at: Date }],
    // GitHub only (shown, not scored)
    github: { repos: Number, stars: Number, followers: Number, contributions: Number, languages: [{ _id: false, name: String, n: Number }], top: [{ _id: false, name: String, url: String, stars: Number, language: String }] },
    points: { type: Number, default: 0 },
    fetchedAt: Date,
  },
  ts,
)
codingStatSchema.index({ student: 1, platform: 1 }, { unique: true })
export const CodingStat = model('CodingStat', codingStatSchema, 'student')

// one row per student per IST day: coding points and cohort rank, for rank history
const snapshotSchema = new Schema({ student: { type: ObjectId, ref: 'Student', required: true }, day: { type: String, required: true }, points: Number, rank: Number })
snapshotSchema.index({ student: 1, day: 1 }, { unique: true })
snapshotSchema.index({ day: 1 })
export const ScoreSnapshot = model('ScoreSnapshot', snapshotSchema, 'student')

const targetSchema = new Schema(
  { batch: { type: ObjectId, ref: 'Batch', required: true, index: true }, name: { type: String, required: true }, due: { type: Date, required: true }, points: { type: Number, required: true, min: 0 } },
  ts,
)
export const Target = model('Target', targetSchema)

/* ───────────── Placements ───────────── */

const companySchema = new Schema(
  { name: { type: String, required: true, trim: true, unique: true }, logo: String, website: String, description: String, industry: String, location: String },
  ts,
)
export const Company = model('Company', companySchema)

const jobSchema = new Schema(
  {
    company: { type: ObjectId, ref: 'Company', required: true, index: true },
    role: { type: String, required: true, trim: true },
    description: String,
    ctc: Number, // LPA
    ctcText: String,
    location: String,
    eligibility: String,
    skills: [String],
    deadline: Date,
    link: String,
    process: String,
    type: { type: String, enum: ['Full-time', 'Internship', 'Internship + Full-time', 'Contract'], default: 'Full-time' },
    status: { type: String, enum: ['draft', 'open', 'closed'], default: 'open', index: true },
    // archived = kept aside: hidden from students and left out of counts and reminders, kept in reports (lib/drives.ts)
    archivedAt: { type: Date, default: null, index: true },
    archivedAuto: Boolean,
    // fields an AI filled from the official job page; cleared when staff review and save the drive
    aiFields: [String],
    aiFilledAt: Date,
  },
  ts,
)
export const Job = model('Job', jobSchema)

const applicationSchema = new Schema(
  {
    student: { type: ObjectId, ref: 'Student', required: true, index: true },
    job: { type: ObjectId, ref: 'Job', index: true },
    company: { type: String, required: true, trim: true },
    role: { type: String, required: true, trim: true },
    key: { type: String, required: true }, // normalised company|role, blocks duplicates per student
    link: String,
    appliedOn: Date,
    nudgedAt: Date,
    editUntil: Date, // students may change a drive status freely until this time (10 min after their first save); afterwards: forward moves any time, one correction a day
    correctedAt: Date, // when the student last used their once-a-day correction (going back from an earlier answer) // last "any news?" reminder sent to the student
    source: { type: String, default: 'MARQ' },
    status: { type: String, required: true, index: true },
    remarks: String,
    docs: [{ title: String, url: String }],
    history: [{ from: String, to: String, by: { type: ObjectId, ref: 'User' }, byName: String, at: { type: Date, default: Date.now }, remarks: String }],
  },
  ts,
)
applicationSchema.index({ student: 1, key: 1 }, { unique: true })
export const Application = model('Application', applicationSchema, 'student')


/* ───────────── Communication, money, audit ───────────── */

const announcementSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    body: { type: String, required: true },
    category: { type: String, enum: ['Training', 'Assessment', 'Placement', 'Opportunity', 'Interview', 'General'], default: 'General' },
    roles: [String], // role keys; empty = everyone
    batches: [{ type: ObjectId, ref: 'Batch' }],
    createdBy: { type: ObjectId, ref: 'User' },
  },
  ts,
)
export const Announcement = model('Announcement', announcementSchema)

const notificationSchema = new Schema(
  { user: { type: ObjectId, ref: 'User', required: true }, title: String, body: String, link: String, read: { type: Boolean, default: false } },
  ts,
)
notificationSchema.index({ user: 1, read: 1, createdAt: -1 })
export const Notification = model('Notification', notificationSchema)

const feedbackSchema = new Schema(
  {
    name: { type: String, required: true },
    email: { type: String, required: true, lowercase: true },
    role: String, // e.g. "Student · 2300030001", or "Visitor"
    user: { type: ObjectId, ref: 'User' },
    category: { type: String, enum: ['Suggestion', 'Bug', 'Question', 'Praise', 'Other'], default: 'Suggestion' },
    rating: { type: Number, min: 1, max: 5 },
    message: { type: String, required: true },
    page: String,
    status: { type: String, enum: ['new', 'resolved'], default: 'new', index: true },
    resolvedBy: { type: ObjectId, ref: 'User' },
  },
  ts,
)
export const Feedback = model('Feedback', feedbackSchema)

/* Telegram: a faculty drive post in the group, read by AI and waiting for an approver (one per group message). */
const telegramPostSchema = new Schema(
  {
    chatId: { type: Number, required: true },
    messageId: { type: Number, required: true },
    chatTitle: String,
    fromId: Number,
    fromName: String,
    text: String,
    model: String,
    items: Mixed,
    status: { type: String, enum: ['reading', 'pending', 'approved', 'ignored', 'nothing', 'failed'], default: 'reading', index: true },
    note: String,
    card: String,
    source: String,
    head: String,
    single: { _id: false, url: String, title: String },
    extra: [String],
    asks: [{ _id: false, chatId: Number, messageId: Number }],
    dms: [{ _id: false, chatId: Number, messageId: Number }],
    decidedBy: String,
    decidedAt: Date,
    result: String,
  },
  ts,
)
telegramPostSchema.index({ chatId: 1, messageId: 1 }, { unique: true })
export const TelegramPost = model('TelegramPost', telegramPostSchema)

const settingSchema = new Schema({ key: { type: String, required: true, unique: true }, value: Mixed }, ts)
export const Setting = model('Setting', settingSchema)

const auditSchema = new Schema({
  actor: { type: ObjectId, ref: 'User', index: true },
  actorName: String,
  action: { type: String, required: true },
  module: { type: String, required: true, index: true },
  target: String,
  before: Mixed,
  after: Mixed,
  ip: String,
  at: { type: Date, default: Date.now, index: true },
})
// Append-only: the app never edits or deletes audit entries.
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'deleteOne', 'deleteMany', 'findOneAndDelete', 'replaceOne'] as const)
  auditSchema.pre(op, () => {
    throw new Error('Audit logs are append-only')
  })
export const AuditLog = model('AuditLog', auditSchema)

const rateSchema = new Schema({ key: { type: String, required: true, unique: true }, count: { type: Number, default: 0 }, expiresAt: { type: Date, expires: 0 } })
export const RateLimit = model('RateLimit', rateSchema)
