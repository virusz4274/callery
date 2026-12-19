# Scheduled jobs

Each endpoint is a `GET` handler requiring `Authorization: Bearer <CRON_SECRET>`.

| Endpoint | Schedule (UTC) | Work |
| --- | --- | --- |
| `/api/cron/process-exports` | Every 5 minutes | Generate/recover cached exports; delete expired archives and orphaned write intents |
| `/api/cron/process-usage` | Every 5 minutes | Reconcile payments and reversals and repair usage receipts when billing is enabled |
| `/api/cron/process-postpaid-usage` | Every minute | Reconcile eligible charges and account closeout when billing is enabled |
| `/api/cron/process-ingestion` | Every 5 minutes | Recover uploads, process persisted transcription work, retry API recording deletion and object cleanup, and deliver outbound recording events |
| `/api/cron/process-support` | Every 5 minutes | Recover queued email delivery when support intake is enabled |
| `/api/cron/cleanup-recordings` | Daily at 03:00 | Apply recording retention and retry expired account cleanup |
| `/api/cron/digest` | Every 10 minutes from 08:00 through 23:50 | Drain eligible weekly/monthly digests when email is configured |

Digest reporting intervals include their start and exclude their end. Monthly
digests use the previous UTC calendar month. Weekly digests use the seven days
ending Monday at 08:00 UTC. Earlier Monday requests defer the weekly send. Both recording totals and top-contact
statistics apply the same interval and exclude future-dated recordings.
The Node scheduler continues incomplete batches throughout the day. A `202` with `more`
means more work remains. Delivery failures return `502` with counts. A confirmed
rejection can retry once on a later run that day. An uncertain send keeps its claim to prevent duplicates.

Set a random `CRON_SECRET` in the app's runtime configuration. Use the same value in the scheduler's secret store. `EXPORT_JOB_STALE_MINUTES` defaults to 30 and `SOFT_DELETE_RESTORE_DAYS` to 30.

The Compose `selfhost` profile includes a scheduler sidecar that waits for app health. For Compose with external MongoDB and storage, enable it with `--profile scheduler`.

The [Workers background configuration](cloudflare-workers.md#background-processing) uses native schedules and the maintenance queue. For native Node.js and Workers without native schedules, configure an external scheduler. Self-hosts need the ingestion, export, retention, and digest routes. On Vercel, the schedules come from `vercel.json` and Vercel sends the configured `CRON_SECRET` in the authorization header. Test an endpoint with and without the bearer header and monitor recurring job results. A healthy `/api/health` confirms database connectivity. Scheduled job results confirm that the dispatcher can reach the app and authenticate. [Vercel cron authorization](https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs#securing-cron-jobs)

For a smoke check, load `CRON_SECRET` securely into the terminal environment and set `APP_ORIGIN` to your instance's origin. This endpoint returns 401 without the header. With billing disabled and the correct secret, it returns `{"billingEnabled":false}`.

```sh
curl --fail --silent --show-error \
  --header "Authorization: Bearer ${CRON_SECRET}" \
  "${APP_ORIGIN}/api/cron/process-usage"
```

Export cron and development processing share an atomic worker claim and heartbeat. Cron can resume a stale worker within the two-generation-attempt limit. A job already marked failed requires the user's **Retry export** action; cron does not automatically spend its remaining attempt. Retried jobs keep their original archive identity and fresh-export window. Cleanup claims expired archives and abandoned writes before deleting their bytes, so it cannot delete a renewed part based on an old scan.

Each export cron request cleans up due work and processes at most one claimed
archive. Its declared route duration is 300 seconds; the hosting platform still
controls the actual request/runtime limit. A large archive may require later
invocations to recover its saved checkpoints.

Transcription uses a durable MongoDB queue and shared processing pool. Workers send wake messages through Cloudflare Queues after uploads, batch actions, and provider callbacks. Node uses Next.js `after(...)`. Scheduled recovery continues approved batches and repairs interrupted work. Unapproved bulk imports and saved batches remain waiting. See [Transcription batches](transcription-batches.md). Failed storage cleanup retains object metadata for retry.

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
