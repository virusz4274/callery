# Scheduled jobs

The Compose scheduler and `vercel.json` use the HTTP schedule below. Each
endpoint requires a `GET` request with `Authorization: Bearer <CRON_SECRET>`.
Cloudflare Workers use a [separate native schedule](cloudflare-workers.md#background-processing).

| Endpoint | Schedule (UTC) | Work |
| --- | --- | --- |
| `/api/cron/process-exports` | Every 5 minutes | Generate/recover cached exports; delete expired archives and orphaned write intents |
| `/api/cron/process-usage` | Every 5 minutes | With billing enabled, reconcile payments and reversals, repair receipts, check storage coverage, send warnings and queue eligible removals after recovery deadlines |
| `/api/cron/process-postpaid-usage` | Every minute | With billing enabled, account for retained storage, collect eligible usage charges and reconcile account closeout |
| `/api/cron/process-ingestion` | Every 5 minutes | Recover uploads, process persisted transcription work, retry API recording deletion and object cleanup, and deliver outbound recording events |
| `/api/cron/process-support` | Every 5 minutes | Recover queued email delivery when support intake is enabled |
| `/api/cron/cleanup-recordings` | Daily at 03:00 | Apply recording retention and retry expired account cleanup |
| `/api/cron/digest` | Every 10 minutes from 08:00 through 23:50 | Drain eligible weekly/monthly digests when email is configured |

Callery sends signup verification, password resets and team invitations directly
through the configured mail provider. Scheduled jobs do not retry these messages.
Follow [Signup and email recovery](setup-guide.md#signup-and-email-recovery)
if a link is missing.

## Activity digests

Digest reporting intervals include their start and exclude their end. Monthly
digests use the previous UTC calendar month. Weekly digests use the seven days
ending Monday at 08:00 UTC. Earlier Monday requests defer the weekly send. Both recording totals and top-contact
statistics apply the same interval and exclude future-dated recordings.
The Node scheduler continues incomplete batches throughout the day. A `202` with `more`
means more work remains. Delivery failures return `502` with counts. A confirmed
rejection can retry once on a later run that day. An uncertain send keeps its claim to prevent duplicates.

## Configure and check the scheduler

Set a random `CRON_SECRET` in the app's runtime configuration. Use the same value in the scheduler's secret store. `EXPORT_JOB_STALE_MINUTES` defaults to 30 and `SOFT_DELETE_RESTORE_DAYS` to 30.

The Compose `selfhost` profile includes a scheduler sidecar that waits for app health. For Compose with external MongoDB and storage, enable it with `--profile scheduler`.

For native Node.js and Workers without native schedules, configure an external
scheduler. Self-hosts need the ingestion, export and retention routes. Schedule
digests if email is enabled. On Vercel, the scheduler sends the configured
`CRON_SECRET` in the authorization header.
[Vercel cron authorization](https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs#securing-cron-jobs)

For a **billing-disabled** scheduler check, load `CRON_SECRET` securely into the terminal environment and set `APP_ORIGIN` to your instance's origin. This endpoint returns 401 without the header. With billing disabled and the correct secret, it returns `{"billingEnabled":false}`.

**With billing enabled this request runs maintenance.** It can reconcile
payments, start storage recovery, send warnings and queue recordings for
removal when recovery expires. To check connectivity without running a job,
use `GET /api/health` and inspect the scheduler logs.

```sh
curl --fail --silent --show-error \
  --header "Authorization: Bearer ${CRON_SECRET}" \
  "${APP_ORIGIN}/api/cron/process-usage"
```

Check **Admin → Settings → Processing capacity → Scheduled jobs** after the
first scheduled runs. Recording recovery and retention cleanup show the last
success and any newer failure. Workers report upload and deletion recovery
separately. Recovery is overdue after 15 minutes and retention after 26 hours
without success. If **No run recorded** persists, check the scheduler's logs
and authorization header. A healthy `/api/health` only confirms a database ping.

Inspect the job result as well as the HTTP status. Ingestion can return HTTP
200 with a nonzero `failed` count, and retention can return HTTP 200 with
`success: false`. For billing-enabled installations, the postpaid usage route
returns 503 on reported failures. The equivalent Worker task records a failed
run and still schedules a continuation when more work remains.

## Exports

Export cron and development processing share an atomic worker claim and heartbeat. Cron can resume a stale worker within the two-generation-attempt limit. A job already marked failed requires the user's **Retry export** action; cron does not automatically spend its remaining attempt. Retried jobs keep their original archive identity and fresh-export window. Cleanup claims expired archives and abandoned writes before deleting their bytes, so it cannot delete a renewed part based on an old scan.

Each export cron request cleans up due work and processes at most one claimed
archive. Its declared route duration is 300 seconds; the hosting platform still
controls the actual request/runtime limit. A large archive may require later
invocations to recover its saved checkpoints.

## Transcription recovery

Transcription uses a durable MongoDB queue and shared processing pool. Workers
send wake messages through Cloudflare Queues after uploads, batch actions and
provider callbacks. Node uses Next.js `after(...)`. Scheduled recovery continues
approved batches and repairs interrupted work. Unapproved bulk imports and
saved batches remain waiting. See [Transcription batches](transcription-batches.md).

If a provider returns an empty transcript or one that exceeds processing limits,
Callery blocks further processing of that recording until review and releases
the processing and provider slots for other work. Cron does not resubmit the audio.

1. Open **Admin → Settings → Processing capacity → Provider outcomes needing
   review**. Match the recording and **Request identifiers** to the attempt.
2. For an empty or oversized transcript, verify that Callery saved no usable
   transcript for this attempt. For an unknown outcome, confirm with the
   provider that the request failed without delivering a result. Leave it
   pending if you cannot confirm what happened.
3. Check the confirmation box and select **Confirm failure and release lock**.
   The user can then choose whether to retry. Another submission may incur a
   separate provider charge.

## Upload and search maintenance

Failed storage cleanup retains object metadata for retry.

On Cloudflare Workers, a separate upload maintenance task starts every five minutes and queues a continuation while eligible work remains. Each pass gives expiry, finalization recovery, cleanup, and receipt and session retention their own bounded work. Failed rows and repeat mobile cleanup wait before another pass. The scheduled recording repair still runs independently. Node's authenticated ingestion endpoint runs one upload pass and its existing transcription recovery.

Confirmed saved-transcript indexing batches also use this dispatcher. Each worker
slice checkpoints at most 20 new passage embedding calls or yields at its time
budget; ingestion cron continues the same approved job. Safe interrupted work can
be explicitly resumed from AI search. Unconfirmed provider responses stay held for
administrator review. These jobs never submit audio or increment transcription usage.

Ingestion also repairs up to 100 recordings per invocation whose old timeout
recovery left a running processing status on a failed transcription. It requires
matching terminal job/attempt evidence and preserves pending work, newer results,
the saved transcript and its error. No separate data migration is required.
