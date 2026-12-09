# Email Worker

Minimal multi-tenant dispatch service for queued email sending via **ZeptoMail**.
Each tenant site enqueues jobs through a Bearer API key; the worker stores `send_at`
in the database; **Trigger.dev** fires one run per scheduled job at `send_at`.

## Architecture

```
FunnelBrand / client sites
    │  POST /api/v1/send       (immediate — worker sends now, no Trigger)
    │  POST /api/v1/schedule   (send_at in the future)
    ▼
Notification Worker (Next.js on Vercel)
    │  writes email_jobs (pending) in Supabase
    │  schedule → Trigger.dev task delayed until send_at
    ▼
Trigger.dev  ──at send_at──▶ POST /api/internal/process/email/{id}
    ▼
Worker sends ──▶ ZeptoMail batch API
    ▼
ZeptoMail webhook ──▶ POST /api/webhooks/zeptomail ──▶ email_deliveries
```

- **Immediate send** (`/send`, `/sms/send`) — processed in the worker on the request, no Trigger.dev
- **Scheduled send** (`/schedule`) — one Trigger.dev run per job at `send_at`

## Stack

- Next.js 15 (App Router) + TypeScript
- Supabase Postgres (service role on server only)
- ZeptoMail batch API (50 recipients per request)
- Trigger.dev tasks (`src/trigger/send-email-job.ts`, `send-sms-job.ts`)

## Setup

1. Copy env file:

```bash
cp .env.example .env.local
```

`.env.example` lists every variable the worker reads, each with a one-line comment (required or optional, defaults). Values are empty — fill in your own.

2. Run the Supabase setup (SQL editor) — see [`supabase/SETUP.md`](supabase/SETUP.md):

```
supabase/scripts/SETUP_DATABASE.sql
```

For incremental schema changes after CI is enabled, add numbered files under `supabase/migrations/` (e.g. `012_your_change.sql`).

3. Install dependencies and seed tenants:

```bash
bun install
bun run seed
```

4. Start dev server:

```bash
bun run dev
```

## ZeptoMail setup

1. Create an **Agent** in ZeptoMail and verify your sending domain (DKIM/SPF).
2. Copy the **Send Mail Token** → `ZEPTOMAIL_API_KEY` (value after `Zoho-enczapikey `, or the whole token — the worker sends it as `Zoho-enczapikey <token>`).
3. Add a **Webhook** on the Agent:
   - URL: `https://YOUR_WORKER/api/webhooks/zeptomail?key=YOUR_WEBHOOK_SECRET`
   - Events: **Open**, **Hard bounce**, **Soft bounce**, **Delivered**
   - Set `ZEPTOMAIL_WEBHOOK_SECRET` to the same `YOUR_WEBHOOK_SECRET` value. Without it the webhook still accepts unsigned calls and logs one warning, so set it. `GET /api/ops/health` reports `config.zeptomailWebhookAuth` (`true` when the secret is set).

The worker correlates webhook events to recipients via `client_reference` (the job id)
plus the recipient address — no per-recipient provider id needed.

**One-click unsubscribe (RFC 8058).** When a recipient's `merge` has an https `unsubscribe_url`, the email carries
`List-Unsubscribe: <that url>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, so Gmail and Yahoo show their own
"Unsubscribe" button and POST to that URL. ZeptoMail's batch API takes `mime_headers` once per request and does not fill
merge tags inside headers, so each such recipient goes in a ZeptoMail request of their own; recipients without the link are
still batched by 50. `EMAIL_LIST_UNSUBSCRIBE=off` turns the headers off and batches everyone again.

### Sending domains (admin → Домейни)

`/admin/domains` lists every domain the clients send from (tenant `default_from`, the `from` of the last 90 days of
email jobs, and every domain in the ZeptoMail account) and checks three DNS records over DNS-over-HTTPS:

| Record | Where | Checked against |
| --- | --- | --- |
| DKIM | TXT at the selector ZeptoMail gives the domain | the public key from the ZeptoMail API |
| Bounce / SPF | CNAME `bounce-zem.<domain>` | the ZeptoMail target (API, else the one most domains use, else `ZEPTOMAIL_BOUNCE_CNAME`) |
| DMARC | TXT `_dmarc.<domain>` | exactly one `v=DMARC1` record |

"Провери" looks one domain up again; "Какво да попълня" shows the records to add, with copy buttons and a ready
message for the client. The same table is on each client's page. Nothing is written anywhere: the client adds the
records at their DNS host.

Optional env:

- `DMARC_REPORT_EMAIL` — adds `rua=mailto:<it>` to the suggested DMARC record. If it is on another domain, that
  domain also needs `*._report._dmarc` TXT `v=DMARC1`.
- `ZEPTOMAIL_BOUNCE_CNAME` — the bounce target (e.g. `cluster89.zeptomail.eu`) when no domain has it yet.
- `ZEPTOMAIL_OAUTH_CLIENT_ID`, `ZEPTOMAIL_OAUTH_CLIENT_SECRET`, `ZEPTOMAIL_OAUTH_REFRESH_TOKEN` — without them DKIM
  shows "?", because only ZeptoMail knows each domain's selector and key. `ZEPTOMAIL_DATA_CENTER` is `EU` when unset.

Easiest: **Домейни → „Свържи ZeptoMail“**. Make a Self Client at https://api-console.zoho.eu, generate a code with
scope `Zeptomail.Domains.ALL`, and paste Client ID, Client Secret, the code and the Mail Agent alias (ZeptoMail →
Mail Agents → agent → SMTP/API) into the form. The worker trades the code for a refresh token, checks it can list the
domains, and keeps it with the alias in `admin_zeptomail_oauth` (migrations 024 and 026, service role only). Env vars
with the same names as FunnelBrand's (`ZEPTOMAIL_MAIL_AGENT_KEY` for the alias), if set, win over the saved connection.

Once connected, the page can add a domain to ZeptoMail (`POST /v1.1/domains`, bounce prefix `bounce-zem`, linked to
that agent), show the DKIM and bounce records to publish, and ask ZeptoMail to verify them
(`PUT /v1.1/domains/<key>/verify`). It never removes a domain.

## API

All tenant endpoints require:

```http
Authorization: Bearer <tenant-api-key>
Content-Type: application/json
```

A malformed job id returns `404` "Job not found" (`GET`/`DELETE /api/v1/jobs/{id}`, recipients remove/replace); bulk cancel ignores malformed ids. A `500` carries a generic message only; the details go to the server log.

- `recipients` — array of addresses, max 50,000. The worker stores the full list on a **campaign** job (the admin view), then splits it into send jobs of 250. Do not fan out one job per person. Automations stay one job per person.
- `merge` — optional map of email → `{ key: value }` used as ZeptoMail merge fields (`{{name}}`, `{{unsubscribe_url}}`, …)
  - `merge["<email>"].unsubscribe_url` (https) is also the one way to give the worker a recipient's unsubscribe link for the
    one-click `List-Unsubscribe` headers. Same key on `/api/v1/send`, `/api/v1/schedule` and each item of `/api/v1/jobs/batch`,
    for campaigns and one-person jobs alike, even when the HTML has the link written in and never uses `{{unsubscribe_url}}`.
    No key, no headers (admin notifications, login codes). Example:
    `"merge": { "ana@x.com": { "unsubscribe_url": "https://site/api/unsubscribe?token=…&locale=bg" } }`

- `from` — sender address from the calling app, e.g. `hello@yourdomain.com` or `Brand Name <hello@yourdomain.com>` (must be a ZeptoMail-verified domain)
- If omitted, worker uses tenant `default_from` from the database (set via seed env)
- `replyTo` — optional; falls back to tenant `default_reply_to`
- `attachments` — optional, max 5. Each item is `{ filename, url, contentType }` with an **https** URL. The worker stores them on the job and fetches the files at send time (needed for scheduled mail). Max 8MB per file. Attachment URLs must also resolve to public internet hosts; otherwise that attachment fails the job permanently.
- Event hook URLs (`/api/v1/events/hook`) must resolve to public internet hosts. Private, loopback, link-local and cloud-metadata addresses are refused with `400` "Hook URL must point to a public internet host"; a host that does not resolve gets `400` "Hook URL host could not be resolved".

One worker `ZEPTOMAIL_API_KEY` sends for all tenants; each email can use a different verified `from` domain.

### Add a new app (no worker code changes)

1. Add env vars (local + Vercel):

```env
TENANT_CLIENT_B_KEY=cb_xxxxxxxx
TENANT_CLIENT_B_NAME=Client B
TENANT_CLIENT_B_FROM=Client B <mail@client-b.com>
TENANT_CLIENT_B_REPLY_TO=hello@client-b.com
```

2. Run `bun run seed`
3. Give `TENANT_CLIENT_B_KEY` value to the new app (FunnelBrand env, site env, etc.)
4. The app sends `from` in each API call from its own settings — worker code stays unchanged

Optional `TENANT_*_FROM` is only a fallback when the app omits `from` in the request.

### Send immediately

```bash
curl -X POST https://YOUR_WORKER/api/v1/send \
  -H "Authorization: Bearer fb_xxx" \
  -H "Content-Type: application/json" \
  -d '{"subject":"Test","html":"<p>Hi</p>","from":"FunnelBrand <hello@funnel-brand.com>","recipients":["you@example.com"]}'
```

Response:

```json
{ "jobId": "uuid", "status": "sent", "sent": 1, "failed": 0 }
```

### Schedule for later

```bash
curl -X POST https://YOUR_WORKER/api/v1/schedule \
  -H "Authorization: Bearer fb_xxx" \
  -H "Content-Type: application/json" \
  -d '{"subject":"Reminder","html":"<p>Tomorrow</p>","from":"FunnelBrand <hello@funnel-brand.com>","recipients":["a@b.com"],"sendAt":"2026-06-15T09:00:00.000Z","idempotencyKey":"campaign-123"}'
```

Response:

```json
{ "jobId": "uuid", "status": "pending", "sendAt": "2026-06-15T09:00:00.000Z" }
```

### Job status + open tracking

```bash
curl https://YOUR_WORKER/api/v1/jobs/JOB_ID \
  -H "Authorization: Bearer fb_xxx"
```

Response includes a `tracking` summary: `opened`, `notOpened`, `sent`, `failed`.
A campaign job also returns `kind: "campaign"` and `jobs` — the 250-recipient send pockets. Tracking is the union of those pockets.

Per-recipient details:

```bash
curl "https://YOUR_WORKER/api/v1/jobs/JOB_ID?recipients=true" \
  -H "Authorization: Bearer fb_xxx"
```

Only emails not opened yet:

```bash
curl "https://YOUR_WORKER/api/v1/jobs/JOB_ID?notOpened=true" \
  -H "Authorization: Bearer fb_xxx"
```

Returns `notOpenedEmails: ["a@b.com", ...]` plus the `tracking` summary.

### Cancel pending job

Cancel a pending send job, or a campaign. Cancelling a campaign sets it to `canceled` at once, so no new send jobs (pockets) are created for it, and it also cancels pockets that are sending right now. Such a pocket stops at its next heartbeat (about every 15 s, plus at most one in-flight ZeptoMail request). Mail already handed to ZeptoMail stays sent.

```bash
curl -X DELETE https://YOUR_WORKER/api/v1/jobs/JOB_ID \
  -H "Authorization: Bearer fb_xxx"
```

### Cancel many pending jobs (signup / unsubscribe)

Cancel by job id and/or the idempotency key used when the job was scheduled (`platform-auto-{automationId}-{email}`). Pending rows become `canceled`; already-sending standalone jobs are left alone. A campaign id behaves as in the cancel above.

```bash
curl -X POST https://YOUR_WORKER/api/v1/jobs/cancel \
  -H "Authorization: Bearer fb_xxx" \
  -H "Content-Type: application/json" \
  -d '{"jobIds":["JOB_ID"],"idempotencyKeys":["platform-auto-AUTO_ID-user@example.com"]}'
```

### Remove recipients (unsubscribe)

```bash
curl -X POST https://YOUR_WORKER/api/v1/jobs/JOB_ID/recipients/remove \
  -H "Authorization: Bearer fb_xxx" \
  -H "Content-Type: application/json" \
  -d '{"emails":["user@example.com"]}'
```

`emails` has 1 to 50,000 addresses. The response has `jobId`, `status`, `recipientCount`, `recipients` and `notRemoved`: addresses still on the campaign because their pocket does not exist yet or is already sending. `409` if the job is not found or not pending.

### Change the text of scheduled jobs (automation edited)

Rewrites `subject` and `html` of jobs that are still `pending`. Recipients, sender and `sendAt` are not accepted — a content edit cannot move or re-address a scheduled email. Up to 100 jobs per call.

The update is guarded by `status = 'pending'` in the same statement as the claim, so each job either takes the new text or has already started with the old one. Only standalone send jobs: a campaign parent and its pockets answer `not_editable`.

```bash
curl -X POST https://YOUR_WORKER/api/v1/jobs/update \
  -H "Authorization: Bearer fb_xxx" \
  -H "Content-Type: application/json" \
  -d '{"jobs":[{"jobId":"JOB_ID","subject":"New subject","html":"<p>New text</p>"}]}'
```

Response — always 200, one outcome per job:

```json
{
  "updated": 1,
  "results": [
    { "jobId": "JOB_ID", "outcome": "updated" },
    { "jobId": "OTHER", "outcome": "not_pending", "status": "sent" }
  ]
}
```

Outcomes: `updated`, `not_pending` (claimed / sent / failed / canceled — it goes, or went, with the old text), `not_editable` (campaign), `not_found`, `error` (that row only).

### SMS (Notifier)

- `POST /api/v1/sms/send` / `POST /api/v1/sms/schedule` — `{ body, recipients, sendAt?, shortenLinks?, idempotencyKey? }`. Phones are normalised to E.164 (`00359…`, `+359 (0)…`, `+3590…` become `+359…`). A future `sendAt` goes to Notifier as its own `sendAt`: Notifier holds the SMS, so once accepted the job is `sent` and can no longer be canceled here.
- `POST /api/v1/sms/links` — `{ url }` → `{ cleanedUrl, shortUrl }`. Makes the Notifier short link **before** sending, so the caller can count the SMS with the real link and then send with `shortenLinks: false` (the worker no longer re-shortens such a job).
- `GET /api/v1/sms/config` — `{ notifierConfigured, sender, maxSegments }`. Never returns the key.
- `GET` / `DELETE /api/v1/sms/jobs/{id}` — status, or cancel a pending scheduled SMS.

**Sending as another client.** A key whose client has *“Platform key: may send email and SMS as any other client”* ticked (admin → client, column `can_act_for_tenants`, migration 013) may add `X-Act-As-Tenant: <slug>` to `POST /api/v1/send` and to every SMS route above. The job, short link, Notifier key, default sender (email and SMS) and rate limit are then that client's. Any other key gets `403`; an unknown slug is `404`, never a fallback to the caller. `GET /api/v1/tenants` lists every client (`slug`, `name`, `smsReady`, `sender`, `emailFrom`) for such a key — the platform's admin panel assigns its users from it.

Length is counted as the operator counts it (`lib/sms/segments.ts`): GSM-7 160 / 153 per part, UCS-2 70 / 67; `€ [ ] { } ~ ^ | \` take two GSM-7 positions, and one non-GSM character (Cyrillic, `„“`, `–`) makes the whole text UCS-2. `SMS_MAX_SEGMENTS` (default `1`, max `6`) is how many parts one SMS may take — raise it only once Notifier accepts long SMS, and set the same value in the platform.

Links are cleaned before they are counted or shortened (`lib/sms/links.ts`): tracking params (`utm_*`, `fbclid`, `gclid`…) are dropped and Cyrillic / `~ [ ] { } | \ ^` are percent-encoded, so a link never turns the text into UCS-2.

A Notifier send (POST) is never retried, because a retry is a second SMS; every Notifier request times out after 20 s. Results are recorded every 50 recipients. A job stuck in `processing` for over 10 minutes is closed as failed and never re-sent.

### Webinars (Notifier)

Per client, in **Admin → Clients → Settings**: „Webinars through Notifier“ and a
default webinar. With it on, a signup is handed to Notifier, which sends the
reminders with the join link and records who joined Zoom.

```http
POST /api/v1/webinars/registrants
Authorization: Bearer <client key>        # or the platform key + X-Act-As-Tenant
{ "webinarId": "xi52mkgrtq3rxz1r9xxkvb65", "name": "…", "phone": "+359…", "email": "…" }
```

Every webinar has its own id, so the page names it, and a named webinar goes
through whether or not the switch is on: the client's Notifier subscription
accepts or refuses it. Without `webinarId` the client's default is used, and
only with the switch on (otherwise 409). A join link (`/join/<code>`) is not an
id and is refused. No Notifier key → 412; already registered at
Notifier → `{ ok: true, duplicate: true }`. `GET /api/v1/webinars/config` says
whether the method is on and which webinar is the default.

### Internal process (Trigger.dev only)

When a scheduled job fires, Trigger.dev calls:

```bash
curl -X POST https://YOUR_WORKER/api/internal/process/email/JOB_ID \
  -H "Authorization: Bearer ${CRON_SECRET}"
```

## Scheduling: Trigger.dev

Per scheduled job, the worker calls Trigger.dev with `delay: sendAt`.
At that time Trigger hits `POST /api/internal/process/email/{id}` (or `/sms/{id}`). The `send-sms-job` task allows 360 s; the SMS route allows 300 s.

**Vercel env:** `TRIGGER_SECRET_KEY` is required for delayed email (`/schedule`, `/jobs/batch`); SMS scheduling does not need it. Without it the worker returns **503** instead of pretending the job is queued.

**Trigger.dev project env:**

- `WORKER_URL` — e.g. `https://notification-worker-phi.vercel.app`
- `CRON_SECRET` — same value as the worker

```bash
bun run trigger:dev      # local dev (syncs tasks to Trigger.dev)
bun run trigger:deploy   # production — redeploy after task changes
```

Disable or delete any old Trigger.dev scheduled tasks (e.g. `process-emails`, `process-queue-backup`) in the dashboard: the only schedule is the safety net below.

### Safety net (`drain-email-safety-net`)

Per-job runs can get lost: a trigger call that failed, a step cut off by the Vercel timeout, a retry that came back before the job counted as stale. Without a net such a job stays `pending` or `processing` for good.

Every 5 minutes (production only) Trigger.dev calls `POST /api/internal/drain/email`, which:

- heals open campaigns that are due (never one planned for later) and fills in missing pockets only once a campaign is 2 minutes old (`HEAL_MIN_PARENT_AGE_MS`); a campaign whose pockets all finished is closed even if two finished at the same moment,
- closes SMS jobs stuck in `processing` for over 10 min (never re-sent; response field `smsStaleClosed`),
- resumes send jobs stuck in `processing` for 6+ min (a Vercel function stops after 300 s),
- runs pending send jobs whose work has been due for 5+ min with nobody touching them; jobs waiting for a planned retry are left alone,
- starts at most one unstarted pocket per campaign, and none while another pocket of it is sending,
- reads standalone emails separately from campaign pockets, so a big campaign cannot crowd them out,
- touches only jobs sent or active in the **last 24 h**. Older ones stay for the owner (`POST /api/ops/drain`), so the net never sends weeks-old drip mail,
- stops starting new jobs after 200 s; the rest go in the next run.

Also: the `send-email-job` retry waits 3–4 min (`maxTimeoutInMs`, otherwise Trigger.dev caps it at 60 s), and a run that finds its job still `processing` but not yet stale schedules a check-back instead of returning for good.

After changing anything under `src/trigger/`, Trigger.dev must be redeployed. The GitHub Action `Trigger.dev deploy` does it on every push to `main` that touches the tasks (and by hand from the Actions tab); it needs the repo secret `TRIGGER_ACCESS_TOKEN`. Locally: `bun run trigger:deploy`.

The drain writes `worker_meta.last_drain_run_at` on every run. `/api/ops/health` warns `drain-missing` when it never ran (schedule not deployed) and `cron-silent` when it is quiet for 20+ min. Stuck (20+ min) and overdue (30+ min) jobs from the last 24 h are critical; older leftovers are listed once as `stale` (warn), for the owner to send again or cancel.

## Admin panel

Sign in with the form at `/admin` (it POSTs the secret). `/api/admin/login?secret=…` still works but leaves the secret in browser history and server logs, so prefer the form. The cookie holds an HMAC token, never the secret itself; after this release everyone signs in once more.
Shows last processed send, 24h job counts, per-tenant activity, pending queue, recent jobs with
open counts, failed jobs, and cancel for pending scheduled jobs.

Worker stats live in the admin panel — not in GitHub Actions.

## Supabase CI migrations

On push to `main`, when files under `supabase/migrations/` change, GitHub Actions runs
`supabase db push` against production. The workflow baselines migrations `001`–`010`
(already applied manually via `SETUP_DATABASE.sql`) and only runs new ones such as
`011_ci_test.sql` and anything after.

Add these **repository secrets** (Settings → Secrets and variables → Actions):

| Secret | Where to get it |
|--------|-----------------|
| `SUPABASE_ACCESS_TOKEN` | [supabase.com/dashboard/account/tokens](https://supabase.com/dashboard/account/tokens) |
| `SUPABASE_PROJECT_ID` | Project → Settings → General → Reference ID |
| `SUPABASE_DB_PASSWORD` | Project → Settings → Database → Database password |

After the secrets are set, merge to `main` — the first run should apply only
`011_ci_test.sql` (a no-op notice). Future schema changes: add `012_your_change.sql`,
push to `main`, CI applies it automatically.

**CI results:** GitHub → **Actions** → workflow **„Supabase migrations“**.

Migrations `029`–`031` add indexes for frequent queries, revoke table access for `anon`/`authenticated` on side tables, and add the `recipient_count(email_jobs)` function used by the admin lists; the admin falls back to the old query until `031` is applied.

Details: [`supabase/SETUP.md`](supabase/SETUP.md).

## Pacing and retries

A burst of ~250 abv.bg addresses came back as `bad-domain: Host not reachable` — abv.bg refuses ZeptoMail when too much arrives at once. With `TRIGGER_SECRET_KEY` set, the worker therefore:

- **Sends per domain per minute** (`lib/email/throttle.ts`, migration `017`): every send step asks the database for quota per mail domain (`gbg.bg` counts as `abv.bg`, same servers). Defaults per minute: `abv.bg` 40, `mail.bg` 60, `dir.bg` 60, any other domain 600. Override with `EMAIL_DOMAIN_LIMITS="abv.bg=40,mail.bg=60,*=600"`. What does not fit stays *Waiting to send* and goes out in the next minute (a delayed Trigger.dev run of the same job).
- **Sends pockets one after another**: a campaign starts its first pocket; each pocket starts the next when it has nothing left to send right now.
- **Retries temporary failures** (`lib/deliveries/retry.ts`, migration `016`): a hard bounce whose cause is temporary (host not reachable, connection refused, greylisted, 4xx…) puts the address back in the queue after 15 min, 1 h, 4 h (3 tries). A failed ZeptoMail API call is retried after 1, 5, 20 min. Typos (`NXDOMAIN`), unknown mailboxes and spam blocks are never retried.
- **Soft bounces** are recorded as `Soft bounce: …`; ZeptoMail keeps trying, and a later open, click or delivered event marks the address as delivered again.

Admin → campaign → **Retry temporary bounces (N)** puts the temporary failures of an older send back in the same job's queue, paced the same way.

Sending limits: a send step stops starting new ZeptoMail requests about 200 s after it began, and the rest continue in the next step. One ZeptoMail request times out after 30 s. A network error before the request left this server (`ZeptoMail unreachable (not sent)`) is retried automatically, like a temporary bounce. A dropped connection after sending (`delivery unknown`) is never retried automatically, so nobody gets the mail twice. The job is touched at most every 15 s while sending.

Without `TRIGGER_SECRET_KEY` nothing is paced: there is no way to come back later, so everything goes out at once as before.

## Ops API for Jarvis

The owner's assistant (Jarvis) watches the worker and can fix the usual problems. It has its own key, separate from `CRON_SECRET` and tenant keys:

```env
OPS_API_KEY=<random, at least 24 characters>   # Vercel env; the same value goes to Jarvis as MAIL_WORKER_OPS_KEY
```

Without `OPS_API_KEY` every `/api/ops/*` route answers `401`.

| Route | What it does |
|-------|--------------|
| `GET /api/ops/health` | Read-only. `status` ok / warn / critical, `problems` (stable `key`, `level`, `text`, `jobIds`), failed jobs in 24h, send jobs stuck in processing > 10 min (campaign rows are not counted: their pockets are), pending jobs > 30 min past `send_at` (not counting planned retries), addresses with a temporary bounce, last cron run. Recent jobs heal through the safety net before these limits, so what shows here usually needs the owner. |
| `POST /api/ops/retry` `{ jobId }` | Same as admin “Retry temporary bounces” for a send job or campaign. Typos and dead mailboxes are never resent; sends are paced per domain. |
| `POST /api/ops/drain` | Like the safety net, email and SMS, but with **no age limit**: heals open campaigns, resumes jobs stuck in processing and sends what is due but was never picked up, however old. |
| `POST /api/ops/process` `{ jobId, channel }` | Runs one pending or stuck job now (a stale “processing” job is released first). |

`GET /api/ops/issues?channel=email|sms&reason=overdue|stuck|failed&page=1` lists undismissed issues using the same grouping as the admin Problems tab (100 per page; reason optional).

`POST /api/ops/dismiss` with `{ "channel": "email", "jobIds": ["uuid"] }` acknowledges up to 100 selected notifications. Each result reports `dismissed`, `unchanged`, or `error`. It changes only `dismissed_at`: sending and job history remain intact. Use cancel to stop delivery. A dismissed campaign child can reveal the next problematic child; refresh page 1 after a batch. Health alerts and retryable-delivery alerts exclude dismissed jobs.

Jarvis only reads on its own. Every POST runs after the owner approves it in Telegram or the panel.

## Limits (v1)

- Max 50,000 recipients per HTTP request. The worker keeps that list on a parent campaign job and sends in pockets of 250 (ZeptoMail is batched 50/request).
- Admin lists the campaign. Open / expand it to cancel the campaign, one pocket, or one address, and to resend failures.
- Max 500 jobs/minute per tenant (override with `MAX_JOBS_PER_MINUTE`)
- Allowed From domains (migration `032`, column `tenants.allowed_from_domains`, admin → client): when the list is set, `send`, `schedule` and `jobs/batch` answer `400` (`From domain x.com is not allowed for this tenant`) for a `from` outside it. Matching is case-insensitive: the domain itself or any subdomain. NULL or empty = every domain allowed (the default). The tenant's own `default_from` address is never blocked, also when a request passes it as `from`. Before the migration runs the setting reads as empty.
- Idempotency: same `tenant + idempotencyKey` returns the existing job
- Optional `merge`: `{ "person@x.com": { "name": "Ivan", "unsubscribe_url": "https://…" } }` for ZeptoMail `{{name}}` tags in subject/html
- `POST /api/v1/jobs/:id/recipients/remove` drops addresses from a pending job (unsubscribe)
- Recipient address max 320 characters; merge fields max 200 per recipient and 100,000 characters per value; subject max 998 characters. Line breaks in subject and from are replaced by spaces.
- A changed or revoked tenant key stops working within 15 s.

## Project structure

```
app/api/v1/send/route.ts
app/api/v1/schedule/route.ts
app/api/v1/jobs/[id]/route.ts
app/api/internal/process/email/[id]/route.ts
app/api/internal/process/sms/[id]/route.ts
app/api/webhooks/zeptomail/route.ts
app/api/admin/login/route.ts
app/admin/page.tsx
lib/db/supabase.ts
lib/email/send.ts          # ZeptoMail batch adapter
lib/deliveries/store.ts    # per-recipient open/bounce tracking
lib/auth/tenant.ts
lib/auth/admin.ts
lib/jobs/process.ts
lib/jobs/query.ts
lib/rate-limit/tenant.ts
lib/validation/email-job.ts
src/trigger/send-email-job.ts
src/trigger/send-sms-job.ts
trigger.config.ts
scripts/seed.ts
scripts/migrate.ts
supabase/scripts/SETUP_DATABASE.sql
supabase/migrations/*.sql
```
