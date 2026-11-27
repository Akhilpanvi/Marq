import { audit, can, currentUser, rateLimit, studentScope } from '@/lib/auth'
import { selectDrives } from '@/lib/drives'
import { driveAnalyticsWorkbook } from '@/lib/drive-analytics'

// GET /api/drive-analytics?drives=all | active | <id,id,…>  → colour-coded Excel: final analytics, students × drives, one sheet per drive
export async function GET(req: Request) {
  const me = await currentUser()
  if (!me || me.student || !can(me, 'applications.view') || !can(me, 'reports.export')) return new Response('Forbidden', { status: 403 })
  if (!(await rateLimit(`export:${me._id}`, 30, 600))) return new Response('Too many exports. Try again in a few minutes.', { status: 429 })
  const pick = await selectDrives(new URL(req.url).searchParams.get('drives') ?? 'all')
  if (!pick.jobs.length) return new Response('No drives selected.', { status: 400 })
  const body = await driveAnalyticsWorkbook(pick.jobs, await studentScope(me), me.name)
  await audit(me, 'reports', 'report.export', 'drive-analytics', undefined, { drives: pick.jobs.length })
  const name = `MARQ-drive-analytics-${new Date().toISOString().slice(0, 10)}.xlsx`
  return new Response(body, { headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-disposition': `attachment; filename="${name}"` } })
}
