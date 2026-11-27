// Live check against the real Gemini API: npx tsx --conditions=react-server scripts/ai.smoke.ts   (needs GEMINI_API_KEY)
import assert from 'node:assert/strict'
import { draftJob } from '../lib/job-ai'

const jd = `Careers | Cookie settings | Accept all
Software Engineering Intern — Payments Platform
About the team: We build the systems that move money for millions of merchants.
What you'll do: Build and test backend services in Java and Go; write SQL for reporting; work with senior engineers on code reviews.
Who can apply: B.Tech students graduating in 2027 from CSE, IT or ECE with CGPA 7.5 and above. No active backlogs.
Stipend: 60,000 per month. Duration: 6 months starting January 2027.
Selection process: Online coding test, two technical interviews and an HR discussion.
Apply before 15 December 2026.
Other openings: Marketing Associate (Mumbai) · Sales Executive`
const t0 = Date.now()
const d = await draftJob(jd, { company: 'Acme Payments' })
console.log(JSON.stringify({ ms: Date.now() - t0, ...d }, null, 1))
assert.match(d.role, /Software Engineering Intern/i)
assert.ok(d.skills.some(s => /java/i.test(s)) && d.skills.some(s => /sql/i.test(s)), 'skills from the text')
assert.match(d.eligibility, /2027/)
assert.match(d.eligibility, /7\.5/)
assert.match(d.stipend, /60/)
assert.equal(d.deadline, '2026-12-15')
assert.equal(d.location, '', 'location is NOT in the text — must stay empty')
assert.equal(d.ctc, '', 'CTC is NOT in the text — must stay empty')
assert.equal(d.ctcLpa, null)
assert.doesNotMatch(d.description, /Mumbai|Marketing|Sales/i, 'ignores the other openings')
console.log('AI smoke check passed with', d.model)
