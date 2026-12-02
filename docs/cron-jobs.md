# Scheduled jobs

Each endpoint is a `GET` handler requiring `Authorization: Bearer <CRON_SECRET>`.

| Endpoint | Schedule (UTC) | Work |
| --- | --- | --- |
| `/api/cron/process-exports` | Every 5 minutes | Generate/recover cached exports; delete expired archives and orphaned write intents |
| `/api/cron/process-usage` | Every 5 minutes | Repair usage receipts, reconcile Dodo payments and renewals, settle prepaid operations, and process billing recovery and closeout. Billing-off mode returns without processing. |
| `/api/cron/process-metered-usage` | Every minute | Reconcile and collect due postpaid charges, settle ending accounts, and deliver usage events for existing native metered contracts. Billing-off mode returns without processing. |
| `/api/cron/process-ingestion` | Every 5 minutes | Recover uploads, process persisted transcription work, abort expired sessions, and retry object cleanup |
| `/api/cron/process-support` | Every 5 minutes | Deliver queued managed support notifications and recover interrupted delivery |
| `/api/cron/cleanup-recordings` | Daily at 03:00 | Apply recording retention and retry expired account cleanup |
| `/api/cron/digest` | Daily at 08:00 | Send eligible weekly/monthly digests when email is configured |

Digest reporting intervals include their start and exclude their end. Monthly
digests use the previous UTC calendar month; weekly digests use the seven days
ending at the captured Monday run time. Both recording totals and top-contact
statistics apply the same interval and exclude future-dated recordings.

Set a random `CRON_SECRET` in the app's runtime configuration. Use the same value in the scheduler's secret store. `EXPORT_JOB_STALE_MINUTES` defaults to 30 and `SOFT_DELETE_RESTORE_DAYS` to 30.

The Compose `selfhost` profile includes a scheduler sidecar that waits for app health. For Compose with external MongoDB and storage, enable it with `--profile scheduler`.

The [Workers launch profile](cloudflare-workers.md#workers-launch-profile) uses native schedules and the maintenance queue. For native Node.js and Worker deployments without that profile, configure an external scheduler to make the authenticated GET requests above. On Vercel, the schedules come from `vercel.json` and Vercel sends the configured `CRON_SECRET` in the authorization header. Test an endpoint with and without the bearer header and monitor recurring job results. A healthy `/api/health` confirms database connectivity. Scheduled job results confirm that the dispatcher can reach the app and authenticate. [Vercel cron authorization](https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs#securing-cron-jobs)

For a smoke check, load `CRON_SECRET` securely into the terminal environment and set `APP_ORIGIN` to your instance's origin. This endpoint returns 401 without the header. With billing disabled and the correct secret, it returns `{"billingEnabled":false}`.

```sh
curl --fail --silent --show-error \
  --header "Authorization: Bearer ${CRON_SECRET}" \
  "${APP_ORIGIN}/api/cron/process-usage"
```

A successful Dodo webhook acknowledgement means the signed delivery was saved. The five-minute usage job reconciles it against provider records. Each minute, `/api/cron/process-metered-usage` checks saved postpaid payment operations and submits eligible USD 5 usage collections, combined renewals, or final usage charges. Its response includes `postpaidChecked` and `failed`. The Workers launch profile queues the same work every minute. Compose and Vercel call the endpoint on that cadence. Configure the same schedule for an external scheduler. Keep both jobs running while new collection is paused so they can reconcile submitted operations. [Hosted recurring proof](billing.md#hosted-recurring-proof)

For existing native metered contracts, the worker assesses retained storage in new usage windows and reuses the original event ID and timestamp for delivery retries. Review expired or unconfirmed events in `billing_metered_usage_events` and investigate delivery backlog before the one-hour ingestion window elapses. Keep the original event evidence when resolving an expired delivery. [Dodo event ingestion](https://docs.dodopayments.com/features/usage-based-billing/event-ingestion)

Export cron and development processing share an atomic worker claim and heartbeat. Cron can resume a stale worker within the two-generation-attempt limit. A job already marked failed requires the user's **Retry export** action; cron does not automatically spend its remaining attempt. Retried jobs keep their original archive identity and fresh-export window. Cleanup claims expired archives and abandoned writes before deleting their bytes, so it cannot delete a renewed part based on an old scan.

Each export cron request cleans up due work and processes at most one claimed
archive. Its declared route duration is 300 seconds; the hosting platform still
controls the actual request/runtime limit. A large archive may require later
invocations to recover its saved checkpoints.

Transcription uses a durable MongoDB queue and shared processing pool. Workers send wake messages through Cloudflare Queues after uploads, batch actions, and provider callbacks. Node uses Next.js `after(...)`. Scheduled recovery continues approved batches and repairs interrupted work. Unapproved bulk imports and saved batches remain waiting. See [Transcription batches](transcription-batches.md). Support, exports and billing delivery keep persisted retry state. Failed storage cleanup retains object metadata for retry. Deletion frees capacity without lowering the period's storage peak.

On Cloudflare Workers, a separate upload maintenance task starts every five minutes and queues a continuation while eligible work remains. Each pass gives expiry, funding recovery, finalization recovery, cleanup, and receipt and session retention their own bounded work. Failed rows and repeat mobile cleanup wait before another pass. The scheduled recording repair still runs independently. Node's authenticated ingestion endpoint runs one upload pass and its existing transcription recovery.

Managed support requests are saved before delivery. The support worker shares an
atomic lease with the immediate `after(...)` wake, processes a bounded batch, and
permits five submissions per explicitly queued delivery within 24 hours. Retry
delays are one minute, five minutes, 30 minutes and two hours; scheduled pickup
can add up to five minutes. Resend retries use the same immutable body and
idempotency key within its 24-hour window. An uncertain SMTP outcome requires
administrator review because SMTP cannot guarantee exactly-once delivery.
Recipients, senders and provider choices stay fixed for a delivery; changed
configuration requires review. Credentials are read at send time and never
stored in the queue. With email disabled, requests remain saved without sending.

Only newly versioned queue entries are processed automatically. Older pending,
sending, failed and skipped records are never replayed by deploying this change.
Administrators can read them and explicitly queue delivery in **Admin → Support**.
An uncertain delivery requires acknowledgement that another email may be sent.

Confirmed saved-transcript indexing batches also use this dispatcher. Each worker
slice checkpoints at most 20 new passage embedding calls or yields at its time
budget; ingestion cron continues the same approved job. Safe interrupted work can
be explicitly resumed from AI search. Unconfirmed provider responses stay held for
administrator review. These jobs never submit audio or increment transcription usage.

Ingestion also repairs up to 100 recordings per invocation whose old timeout
recovery left a running processing status on a failed transcription. It requires
matching terminal job/attempt evidence and preserves pending work, newer results,
the saved transcript and its error. No separate data migration is required.
