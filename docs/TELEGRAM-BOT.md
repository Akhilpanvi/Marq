# MARQ Telegram Bot — KLEF MARQ (@marq_ai)

The bot connects the placement Telegram group to MARQ (https://marq.klef.me). It does two jobs:

1. **Reads drive posts:** when faculty post a drive in the group, the bot reads it with AI. An approver confirms it, and the bot adds or updates it on MARQ.
2. **Posts updates:** it sends daily drive-status updates to the group (Morning Update, Evening Digest, Last call, Weekly wins).

Live since 27 Nov 2026 in **KLU - 2027 Marquee Enhancement Group → # General**.

---

## 1. How it works

### Drive posts → MARQ

```
Someone posts a drive in # General   (text, forwarded mail, or just a job link)
        │
        ▼
Bot reads it silently with AI (Gemini). Nothing is posted in the group.
        │
        ▼
Each approver gets a private message:
   🟢 New drive + new company: Google — Student Researcher, 2027
        ⚠️ Missing: stipend / CTC
   [✅ Approve]  [✏️ Add details]  [❌ Ignore]
        │
        ├─ ✅ Approve      → drive created or updated on MARQ, students notified in the app,
        │                     bot reacts 👍 on the faculty post
        ├─ ✏️ Add details  → approver replies e.g. "Stipend 50K, apply by 5 Dec"
        │                     → bot re-reads with those details and refreshes the message
        └─ ❌ Ignore       → nothing changes
```

- **Who is read:** in the group/topic set with `/marq_here`, job posts from **anyone** (an approver always decides). Short member messages without a link are ignored. In any other group, only posts from admins or approvers.
- **Missed post:** an approver forwards it to @marq_ai privately (or pastes the text or link), and gets the same Approve message.
- **Not read:** photos and PDFs without a caption.
- **First tap wins:** when one approver taps a button, the other approver's message changes to "Approved by @…".
- **Link-only posts:** the bot opens the link and reads that **one** job. It ignores other jobs listed on the same page.
- **Matching:** this uses the same rules as the AI import on the Jobs page.
  - "SDE I Intern", "SDE" and "SDE II" are three separate drives.
  - Posting the same drive again shows "No change".
- **Facts only:** the AI uses only what is written in the post or on the page. A package without an amount (e.g. "Paid internship") counts as missing.

### Scheduled group posts

All times are IST. Messages show **counts only, never names**.

| Post | When | Content |
|---|---|---|
| ☀️ **Morning Update** | 8:30–10:00 AM, **only when something is due** | Drives closing in 1–3 days that still have people yet to answer; "Any news?" (named company) 3 days after a deadline |
| 🆕 **Fill-up Reminder** | Evening 7:30–9:30 PM, on days a **new drive** was approved | Company by company: "Yet to answer N for <Company> — <Role>", package and deadline, answered x/total. No Excel |
| 📊 **Status Reminder** | Evening, on days with **no new drive** while some drives are still pending | The pending companies with yet-to-answer counts and deadlines, an overall line, and the **answered-status Excel** |
| *(no post)* | Evening, when everyone has answered everything | Quiet day |
| 🔔 **Last call** | On a drive's **deadline day**, about 11:00 AM–1:30 PM | Only for drives that have a deadline, and only if someone hasn't answered |
| 🏆 **Weekly Update** (this week's wins) | Sunday evening | Offers, accepted offers, interview rounds, applications and new drives from the last 7 days. Zero values are left out, and nothing is posted if all are zero |

- **A drive everyone has answered** drops out of all reminders (no announcement).
- **Timing:** within each window, the post goes out when the group is active (4+ messages in 20 min). Otherwise it goes out near the end of the window.
- **Deadlines** are dates only. The bot never shows or assumes a time of day.
- **The group Excel** has these columns: Group (green / yellow / red), Reg No, Name, Batch, Answered, Out of. It has **no placement mail IDs**. Staff can get the full version from MARQ → Reports.
- **Style:** one emoji in the heading only, with bold, italic and underline for structure.

---

## 2. Commands

| Where | Command | Who | What it does |
|---|---|---|---|
| Private chat with @marq_ai | `/start` | Anyone | Approvers get "✅ You are a MARQ drive approver" (needed once, or the bot can't message them) |
| Private chat | `@username` (one or more) | Approvers | Adds approvers; replies with the full list |
| Private chat | `/approvers` | Approvers | Shows the list and who still needs to press Start |
| Private chat | `/remove @username` | Approvers | Removes an approver who was added through the bot |
| Private chat | plain words, e.g. “form filling status”, “drive status for NCR”, “placement stats” | Main approvers | The report as Excel + a short AI summary (from totals only). Add “to the group” for the form-filling reports (Answered drive status, Drive status): you get a preview with ✅ Send to group / ✏️ Change message / ❌ Cancel, and the group copy has no contact details. Other reports are private only. If the AI is busy, simple words still work and the summary is plain |
| In the group / topic | `/marq_here` | Approvers | Sets where the scheduled posts go (bot reacts 👍). The message can be deleted afterwards |

**Main approvers:** @Akhi_666 and @iSuryaPrakashh. They are set in Vercel and can't be removed from Telegram.

---

## 3. Setup (already done; kept for reference)

1. **@BotFather**
   - Bot **KLEF MARQ** (`@marq_ai`).
   - `/setprivacy` → **Disable** (so it can read group messages).
   - `/setjoingroups` → **Enable**.
2. **Vercel → marq → Settings → Environment Variables** (Production):

   | Variable | Purpose |
   |---|---|
   | `TELEGRAM_BOT_TOKEN` | Bot token from BotFather |
   | `TELEGRAM_APPROVERS` | Main approvers, comma-separated, without `@` (`Akhi_666,iSuryaPrakashh`) |
   | `TELEGRAM_TICK_SECRET` | Password for the scheduler |
   | `GEMINI_API_KEY` | AI reading (shared with the Jobs page AI) |

3. **Timers:**
   - **cron-job.org:** job `GET https://marq.klef.me/api/cron/telegram` every 15 min with header `Authorization: Bearer <TELEGRAM_TICK_SECRET>`.
   - **GitHub → Akhilpanvi/Marq → Settings → Secrets → Actions:** `TELEGRAM_TICK_SECRET` (same value as in Vercel).
   - **Vercel daily backups:** set in `vercel.json`; they use `CRON_SECRET` automatically.
4. **Webhook:** `npx tsx scripts/telegram.ts webhook https://marq.klef.me`
5. **Group:**
   1. Add @marq_ai. A normal member is fine as long as members can post.
   2. An approver sends `/marq_here` in # General.

---

## 4. Moving parts

| Piece | File |
|---|---|
| Bot logic: reading posts, approve / add details / ignore, approvers, `/marq_here` | `lib/telegram.ts` |
| Reports on request (private and group preview) | `lib/telegram-reports.ts` |
| Scheduled posts: morning, evening, last call, weekly, Excel | `lib/telegram-digest.ts` |
| AI import matching and saving (shared with the Jobs page) | `lib/drive-import.ts` |
| AI reading of text and job pages | `lib/job-ai.ts`, `lib/ai.ts` |
| Webhook (Telegram → MARQ) | `app/api/telegram/route.ts` → `https://marq.klef.me/api/telegram` |
| Scheduler endpoint | `app/api/cron/telegram/route.ts` → `https://marq.klef.me/api/cron/telegram` |
| 15-minute timer | **cron-job.org** (main) and `.github/workflows/telegram-tick.yml` (GitHub Actions, spare; GitHub often skips these runs) |
| Daily backup | `vercel.json` crons call `?slot=morning` (~9:30 IST), `?slot=lastcall` (~11:30), `?slot=evening` (~20:30): each posts that slot if it has not gone out yet that day (the slot is also read from Vercel's `x-vercel-cron-schedule` header). `?slot=weekly` posts the Weekly Update now (e.g. if Sunday's was missed) |
| Helper script | `scripts/telegram.ts` |
| Stored data | `TelegramPost` collection (each read post and its decision); `Setting` keys `telegram:*` (approver chats, added approvers, target group, activity, sent markers) |

- **Security:** Telegram sends a secret header with every webhook call; the secret is derived from the bot token. The scheduler needs `Authorization: Bearer <TELEGRAM_TICK_SECRET>`.
- **Run-once guarantee:** every scheduled post is claimed in the database first, so it goes out only once.

---

## 5. Maintenance

```bash
# Bot and webhook status
npx tsx scripts/telegram.ts info

# Point the bot at the live site (after a token change or local testing)
npx tsx scripts/telegram.ts webhook https://marq.klef.me

# Local testing against the LOCAL database (removes the webhook — set it again afterwards!)
npx tsx scripts/telegram.ts poll

# Post a message now (uses the database in .env.local)
npx tsx scripts/telegram.ts tick morning | evening | weekly | lastcall | excel
```

**Change the main approvers:** edit `TELEGRAM_APPROVERS` in Vercel, then redeploy.

**Move the posts to another group or topic:** send `/marq_here` there.

**Rotate the bot token:**
1. In @BotFather, run `/revoke`.
2. Update `TELEGRAM_BOT_TOKEN` in Vercel and `.env.local`, then redeploy.
3. Run the `webhook` command again (the webhook secret changes with the token).

**Change the post times:** edit `WINDOWS` in `lib/telegram-digest.ts` (minutes after midnight, IST).

---

## 6. Troubleshooting

| Problem | Check |
|---|---|
| Approver gets no private messages | They must send `/start` to @marq_ai. `/approvers` shows "has not pressed Start yet" |
| A faculty post was ignored | Forward it to @marq_ai privately. The reason is in the Vercel logs (kept 1 hour) as `telegram.skipped` or `telegram.post`. Photos/PDFs without text and posts from before the bot joined are not read |
| "Couldn't open the job link" | The site blocks bots or needs a login (LinkedIn, Naukri…). Paste the job text instead |
| `/marq_here` gives no 👍 | Only approvers (or an anonymous group admin) can use it. Run `scripts/telegram.ts info` to see webhook errors |
| No daily posts | Check the cron-job.org job history (it should show 200 responses every 15 min). The Vercel backups still post each slot once a day. Opening `/api/cron/telegram` with the secret should return `{"done":[...]}`, not "no group set" |
| Anything else | Vercel → marq → Logs. Each message logs one `telegram.message` line (no message text); failures log `telegram update failed` |
