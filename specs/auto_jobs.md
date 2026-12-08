# Spec: Daily auto-jobs from GHL first calls

**Status:** SIGNED OFF 2026-11-30 (Gergo), built. Migration `supabase/migrations/20261130_auto_jobs.sql`. Ships **off**; turn on in Settings → Pipeline after a Preview.

**Live check (2026-11-30, read-only preview against real GHL + Fireflies, 10-day window):** 18 first calls → 2 would be created (both matched the right *Business Growth Roadmap* transcript), 6 already had a hand-made job, 4 Disqualified, the rest no-show / cancelled / not yet marked. 28 seconds. With the real 3-day window over Thanksgiving: 2 appointments, 0 jobs.
**Owner:** worker (server.js), Settings → Pipeline
**Depends on:** GHL API (calendars, events, contacts, opportunities, users), Fireflies / Zoom transcript search, the existing job pipeline.

---

## 1. What This Does

Every evening it looks at the first calls held in GHL that day. It creates a Deal Forge job for each prospect who:
- actually showed up;
- is not disqualified, lost or already won;
- does not already have a job.

The rep finds the assets ready before Call 2 and only has to review them.

Today reps create jobs by hand. Of the last 20 jobs:
- most were created between a few hours and 5 days after Call 1;
- three were created on the day of Call 2 itself.

Volume is about 1.6 first calls a day: 23 showed in the last 14 days, with at most 5 in one day.

Nothing reaches the prospect automatically. A job is internal until the rep sends the link.

---

## 2. Inputs

| Input | Source | Notes |
|---|---|---|
| First-call appointments | `GET /calendars/events?locationId&calendarId&startTime&endTime`, once per first-call calendar | Event fields used: `id`, `contactId`, `assignedUserId`, `startTime` (ISO with offset), `appointmentStatus` |
| First-call calendars | Settings → Pipeline (multi-select from `GET /calendars/`) | Pre-selected on first load: the 25 active calendars named *Business Growth Roadmap Call*, *Business Evaluation Call* or *Strategy Session: Your AI Acquisition System*, minus the two test copies ("Copy for Gonzalo test…", "Test Geri Gonzalo…") |
| Contact | `GET /contacts/:id` | email, name, company, website |
| Opportunities | `GET /opportunities/search?contact_id=` | stage and status in "1. Sales Pipeline" |
| Rep | event `assignedUserId` → `sales_reps.ghl_user_id`; else the existing opportunity-owner lookup | An unmapped owner lands unassigned and is recorded, as in prefetch today |
| Transcript | existing `findFirefliesTranscripts` + `findZoomRecordings` for the email | See §4 step 5 |
| Timezone | GHL location (`America/New_York`) | Defines "today" and the run time |

---

## 3. Gates (per appointment, in order)

| # | Rule | Decision |
|---|---|---|
| 1 | `appointmentStatus !== 'showed'` | no-show / cancelled → `skipped: no_show` / `cancelled`. Still *confirmed* → `held: not_marked_showed`; the rep is told, and a later run picks up a status marked late (§4, *Held calls*) |
| 2 | Contact has no email | `skipped: no_email` |
| 3 | A Deal Forge job exists for this email, created after this call started | `skipped: already_has_job` (the rep made it by hand) |
| 4 | Any Sales Pipeline opportunity for the contact (stage *Duplicates* ignored) is in a skip stage, or has status `lost` / `abandoned` / `won` | `skipped: disqualified`, `lost` or `won` |
| 5 | No transcript of this meeting found | `held: no_transcript`. Retried by later runs inside the lookback; after that, `gave_up: no_transcript` with a rep notification |
| 6 | Run cap reached | `held: cap`, picked up by the next run |
| — | Otherwise | `created` |

**Skip stages** (Settings, multi-select over the Sales Pipeline stages). Default: *Disqualified*, *Deal Lost*, *Deal Won*.

The no-show stages are not skip stages. The appointment status already says whether the prospect showed, and opportunity stages lag. Example: one prospect still sat in *1st Call – No-Show* after showing up to a rebooked call.

A contact with no Sales Pipeline opportunity is not blocked, because nothing says they are disqualified.

---

## 4. Processing Logic

1. **Schedule.** A check runs every 5 minutes inside the worker. When auto-jobs are on, the local time (New York) has passed the run time, and today's run row does not exist, it claims today's run by inserting the row (unique `run_date`; a second instance's insert fails) and runs.
2. **Window.** Appointments that started from 3 days ago up to now, on the selected calendars. The lookback catches show statuses marked late and transcripts that arrive late.
3. **Already decided.** An appointment with a final decision (`created`, `skipped:*`, `gave_up:*`) in `auto_job_candidates` is not looked at again. `held:*` ones are retried.
4. **Gates 1–4** from §3.
5. **Transcript of this meeting.** Run the same Fireflies + Zoom search as prefetch for the email. Keep candidates that:
   - match the prospect (`exact_email` or `domain`);
   - started within 3 hours of the appointment start, on the same day in New York time;
   - have a transcript.

   Pick the best by the existing ranking. If none qualifies, hold (gate 5). This is stricter than the modal's suggestion, which ignores the meeting time.
6. **Create the job.** This reuses `createJob` and Stage 1 `createTasks`, exactly like `POST /api/jobs` with an empty brief (the Grokbot `create_job` path; extract builds the brief from the transcript):
   - portal **v2**, TAM method **research**, the rep slug, the website from GHL;
   - `brief._source = {source, id, picked_by: 'auto_daily', picked_at}`;
   - `brief._auto = {appointment_id, calendar_name, first_call_at, run_id}`.
7. **Notify the rep** (in-app notification, `type: 'auto_job_ready'`, `repId` = slug): "Deal Forge assets ready: <company>. From the first call on <date>. Review the brief, ICP and numbers before you send it."
8. **Record** the decision per appointment, and the run summary.

Jobs are created one at a time; the pipeline worker runs them as usual.

### Held calls are flagged, never dropped (added 2026-12-07)

The first runs held a call whose status was still *confirmed* (never marked showed or no-show). Once it left the 3-day window, no run saw it again, and nobody was told.

- **Who and what.** A call held as `not_marked_showed` still gets the rep (appointment assignee → `sales_reps.ghl_user_id`) and the contact's company and email. That is one GHL contact read, so the rep can be told and the dashboard can show it.
- **Tell the rep at once.** The first time a call is held as `not_marked_showed`, notify its rep (`type: 'auto_job_held'`): "Mark the first call with <company> on <date> as showed or no-show in GHL. If it showed, tonight's run makes the job."
- **Every held call ends in a decision.** On the last run that can still see a held call (any reason, including `not_marked_showed` and `cap`), it becomes `gave_up`. The rep gets the `auto_job_failed` notification, worded by reason, which says to create the job from New Job.
- **Sweep.** Each run also takes every `held` row that GHL's calendar query did not return and reads that appointment by id (`GET /calendars/events/appointments/:id`). It then decides it again like any other call, so a status marked late still makes a job. If the appointment is gone (404 or deleted), the row becomes `skipped: appointment_deleted`. If the read fails, the row keeps its reason and still goes through the give-up rule. So no held row stays held forever.
- **Dashboard.** The Jobs dashboard shows a *Calls waiting* panel above the job list, with a count badge. It lists:
  - every `held` call;
  - every `gave_up` call from the last 14 days, unless a job exists for that email made after the call.

  Each row shows the company, email, rep, call date, a WAITING or NO AUTO JOB badge, what is needed in plain words, and a **Create job** button that opens New Job for that email. The rep filter and search apply to it. Data comes from `GET /api/auto-jobs/attention`, which returns the same fields the jobs list already shows (no contact ids, no tokens).

**Manual controls (Settings → Pipeline):**
- **Preview today's run:** runs §4 steps 2–5 with no writes and lists what would be created or skipped, and why.
- **Run now:** a real run, ignoring the time of day.

---

## 5. Output

- **Jobs:** normal jobs, plus `extracted_data._auto`. The dashboard list shows an **Auto** badge on them; the portal is unchanged.
- **Calls waiting** panel on the Jobs dashboard: held calls and recent give-ups (§4, *Held calls*).
- **`auto_job_runs`**, one row per run: counts per decision, started/finished, and an error if any. Shown in Settings as "Last runs".
- **`auto_job_candidates`**, one row per appointment seen: decision, reason, job id, rep, calendar, call time. Settings shows the last run's rows (prospect company, rep, decision, reason).

---

## 6. Output Validation

- Never more than the cap per run (Settings, default 15).
- Never two jobs for one appointment (unique `appointment_id`), and never a job for an email that got a job after that call (gate 3).
- A run that throws marks its row `failed` with the error. Appointments it did not finish stay undecided and are retried by the next run.

---

## 7. Settings → Pipeline (new card "Daily auto-jobs")

| Field | Default |
|---|---|
| On / off | **Off** until Gergo turns it on after the first previews |
| Run time (New York) | 21:00 |
| First-call calendars | the 25 listed in §2 |
| Skip stages | Disqualified, Deal Lost, Deal Won |
| Max jobs per run | 15 |

Buttons: Preview, Run now. Also shown: last runs and the last run's decisions.

Stored in `pipeline_config` (no env vars).

---

## 8. Error Handling

| Scenario | Behavior |
|---|---|
| GHL 401/403 (for example the key lacks calendar scope) | Run `failed: ghl_auth`; Settings shows it. No jobs |
| GHL 429 / 5xx on one calendar | 3 retries with backoff, then that calendar is skipped this run; its appointments are retried next run |
| Transcript search errors | `held: transcript_search_failed`, retried |
| Job creation fails | `held: create_failed`, retried; after the lookback, `gave_up` with a rep notification |
| Anthropic out of credits | Jobs are created, and their tasks fail as any job's would (existing handling) |
| Deploy overlap / two instances | The unique `run_date` insert lets only one run |

---

## 9. Schema Change Required (run /schema-review before applying)

- `pipeline_config` gains columns:
  - `auto_jobs_enabled BOOL DEFAULT false`
  - `auto_jobs_run_at TEXT DEFAULT '21:00'`
  - `auto_jobs_calendar_ids TEXT[]`
  - `auto_jobs_skip_stage_ids TEXT[]`
  - `auto_jobs_max_per_run INT DEFAULT 15`
- New table `sales_assets.auto_job_runs`:
  - `id`
  - `run_date DATE UNIQUE`, plus manual runs, which get `run_date NULL` and `kind 'manual'`
  - `kind`, `status`, `started_at`, `finished_at`, `summary JSONB`, `error TEXT`
- New table `sales_assets.auto_job_candidates`:
  - `appointment_id TEXT UNIQUE`
  - `contact_id`, `email`, `calendar_id`, `first_call_at`, `rep_slug`
  - `decision TEXT`, `reason TEXT`, `job_id UUID NULL`, `run_id`, `attempts INT`, `updated_at`
- Grants to `service_role`, as for `pipeline_config`. Additive only; rollback = drop the two tables and the columns.

---

## 10. Idempotency

- Unique `appointment_id` in `auto_job_candidates`.
- Unique `run_date` for scheduled runs.
- Gate 3 against hand-made jobs.

Re-running the same day, or "Run now" after the scheduled run, creates nothing new for appointments already decided.

---

## 11. Cost and Time

- About 1.6 jobs a day (at most around 5). Per job: about $1 of Claude (TAM research on Sonnet 5.5, plus extract, invite copy and the rest) and about 25 Apollo enrichment credits. **Around $2–3 a day.**
- Waste: prospects disqualified after the run, and Call 2 cancellations. The run is at day's end so same-day disqualifications are already in GHL.
- GHL calls per run: 25 calendars + about 3 per appointment. A run takes seconds before the jobs queue.

---

## 12. What's Not in v1

- No email or Slack notice. Notifications are in-app, as today.
- No auto-send to the prospect, ever.
- No Call 2 awareness. Gergo's rule is that showed and not disqualified is enough.
- Re-running a job when the opportunity changes later (for example disqualified after the job was made) is left to the rep.
