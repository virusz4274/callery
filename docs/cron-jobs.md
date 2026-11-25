# Scheduled jobs

Each endpoint is a `GET` handler requiring `Authorization: Bearer <CRON_SECRET>`.

| Endpoint | Schedule (UTC) | Work |
| --- | --- | --- |
| `/api/cron/process-exports` | Every 5 minutes | Generate/recover cached exports; delete expired archives and orphaned write intents |
| `/api/cron/process-usage` | Every 5 minutes | Repair usage receipts, reconcile Dodo payments and renewals, settle prepaid operations, and process billing recovery and closeout. Billing-off mode returns without processing. |
| `/api/cron/process-ingestion` | Every 5 minutes | Recover uploads, process persisted transcription work, abort expired sessions, and retry object cleanup |
| `/api/cron/process-support` | Every 5 minutes | Deliver queued managed support notifications and recover interrupted delivery |
| `/api/cron/cleanup-recordings` | Daily at 03:00 | Apply recording retention and retry expired account cleanup |
| `/api/cron/digest` | Daily at 08:00 | Send eligible weekly/monthly digests when email is configured |

Digest reporting intervals include their start and exclude their end. Monthly
digests use the previous UTC calendar month; weekly digests use the seven days
ending at the captured Monday run time. Both recording totals and top-contact
statistics apply the same interval and exclude future-dated recordings.

Set a random `CRON_SECRET` in `.env`. `EXPORT_JOB_STALE_MINUTES` defaults to 30 and `SOFT_DELETE_RESTORE_DAYS` to 30.

Compose's `selfhost` profile includes a scheduler sidecar. For Compose with external MongoDB/storage, enable it with `--profile scheduler`. It waits for app health and requires `CRON_SECRET`. Container startup still needs a smoke test on a machine with Docker Engine.

These are the schedules configured in `vercel.json` and Compose, not timers started
by the application itself. For Workers, configure a scheduler that sends authenticated HTTP requests to the app routes. A successful Dodo webhook acknowledgement means the signed delivery was saved. The scheduled usage request completes payment reconciliation. Use the production app origin `https://app.getcallery.com` for managed scheduling. [Worker setup](cloudflare-workers.md#managed-dodo-settings)

Export cron and development processing share an atomic worker claim and heartbeat. Cron can resume a stale worker within the two-generation-attempt limit. A job already marked failed requires the user's **Retry export** action; cron does not automatically spend its remaining attempt. Retried jobs keep their original archive identity and fresh-export window. Cleanup claims expired archives and abandoned writes before deleting their bytes, so it cannot delete a renewed part based on an old scan.

Each export cron request cleans up due work and processes at most one claimed
archive. Its declared route duration is 300 seconds; the hosting platform still
controls the actual request/runtime limit. A large archive may require later
invocations to recover its saved checkpoints.

Transcription uses a durable MongoDB queue and shared dispatch slot. Next.js `after(...)` wakes it after uploads, batch actions, and provider callbacks; ingestion cron recovers interrupted work and continues approved batches. Unapproved bulk imports and saved batches remain waiting. See [Transcription batches](transcription-batches.md). Support, exports and billing delivery keep persisted retry state. Failed storage cleanup retains object metadata for retry. Deletion frees capacity without lowering the period's storage peak.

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
