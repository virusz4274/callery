# API Reference

Callery uses Server Actions for most authenticated product behavior and route handlers for auth, webhooks, billing, mobile sync, support, and scheduled jobs.

This is the internal application reference. Third-party/mobile/CRM developers
should start with the website's [Integration API](integration-api.md) and
[AI assistant connection instructions](mcp-platforms.md).
The deployed machine-readable contract is `/api/v1/openapi.json`; private browser
routes and Server Actions below are not public integration endpoints.

## Public integration interfaces

- `/api/v1` accepts scoped API keys and resource-bound OAuth access tokens.
- `POST /api/v1/recordings/search` calls the existing passage/keyword retrieval
  service and returns whitelisted recording DTOs, evidence, coverage, and app links.
- `GET /api/v1/recordings/[id]/transcript` provides revision-aware bounded pages.
- `/mcp/v1` exposes remote tools through stateless Streamable HTTP, backed by the
  same authorized services. Audio playback and manual uploads link to Callery.
- OAuth discovery, sign-in, consent, and connection management are distinct from
  Google sign-in/Contacts consent. See [platform setup](mcp-platforms.md).

## Server Actions

Primary action directories:

- `src/app/actions`
- `src/app/actions/admin`
- `src/app/actions/upload`

## Product Actions

### Recordings

File: `src/app/actions/recordings.ts`

`getRecordingsAction` accepts `page` (1-based), `limit`, and `search`, along with
archive, contact, date, and sort filters. The REST endpoint uses the same
pagination and search parameter names. The recordings page uses `q` in its
browser URL and passes that value as `search` to the action.

- `getRecordingsAction`
- `getRecordingDetailsAction`
- `updateRecordingAction`
- `deleteRecordingAction`

### Upload

Files:

- `src/app/actions/upload/direct-upload.ts`
- `src/app/actions/upload/transcription.ts`
- `src/app/actions/upload/prepare-upload-context.ts`

The browser uses cookie-authenticated resumable routes:

- `POST /api/uploads` initializes/reuses an idempotent session.
- `GET /api/uploads/[id]` reconciles state and storage-confirmed parts.
- Part authorization and bounded part PUT routes transfer missing parts.
- `POST /api/uploads/[id]/complete` finalizes the same session idempotently.
- `DELETE /api/uploads/[id]` cancels unfinished work.

Binary parts are 8 MiB, with an exact shorter final part. Mutations enforce
same-origin checks and every operation revalidates ownership/account access.
Before saving a browser queue entry, Callery checks for a file of 1 byte to
5 GiB, a nonblank name of at most 255 characters, a MIME type of at most
127 characters and a nonnegative integer modification timestamp.
The retained mobile direct-upload contract and scoped integration API continue
using the shared ingestion service.

### Search And Transcription

Files:

- `src/app/actions/search-actions.ts`
- `src/app/actions/transcription.ts`
- `src/app/actions/transcription-providers.ts`

Main actions:

- `searchRecordingsAction`
- `transcribeRecordingAction`
- `getAvailableProviders`
- `getProviderMultiplier`

To update account transcription preferences, use `PATCH /api/user/profile`.

`searchRecordingsAction` accepts `{query, page, pageSize, contactId, startDate,
endDate, expectedMode}` and returns recording results, per-recording passage matches with source
segments/timing/revision, indexing coverage, `hasMore`, and explicit `mode` /
`fallbackReason`. Ranked totals describe the bounded candidate window.
When paging, send the first response's `mode` as `expectedMode` to keep the ordering
consistent. Omit it to start a new search.

### Contacts And Google Sync

Files:

- `src/app/actions/google-auth.ts`
- `src/app/actions/save-contacts.ts`

Main actions:

- `getGoogleAuthUrl`
- `saveContactsToMongoDB`

Google Contacts refresh and disconnection use `POST /api/contacts/sync` and
`POST /api/contacts/disconnect`; they are route handlers, not exported actions.

### Sharing, Stats, Export, Notifications, Plans

Files:

- `src/app/actions/sharing.ts`
- `src/app/actions/stats.ts`
- `src/app/actions/export.ts`
- `src/app/actions/notifications.ts`
- `src/app/actions/plans.ts`

Main actions:

- `createShareLink`
- `listRecordingShares`
- `revokeShareLink`
- `getStatsAction`
- `startExport`
- `getExportStatus`
- `retryExport`
- `fetchNotifications`
- `readNotification`
- `readAllNotifications`
- `clearAllNotifications`
- `sendTestNotification`
- `getPublishedPlans`
- `getUpgradeablePlans`

`fetchNotifications({ limit?, cursor? })` returns
`{ notifications, unreadCount, nextCursor }`. The default page size is 20, with a
maximum of 100. Pass the returned opaque cursor to load older notifications in
descending creation-time/ID order. The unread count covers the current user's
whole history; reading or clearing all notifications also covers unloaded pages.

`startExport(targetUserId?)` and `getExportStatus(targetUserId?)` default to the
current account. The optional employee target requires company archive access.
`retryExport(jobId, targetUserId?)` resumes the same eligible failed archive;
it preserves the original fresh-export window and permits at most two generation
attempts in total. Status responses include `retryAvailable` and, when retry is
unavailable, `retryUnavailableReason`. Retry rechecks access, the source revision,
archive expiry, and saved parts before queuing work. A failed job is not retried
automatically by cron. See [exports](user-guide.md#exports).

## Admin Actions

Current admin action files:

- `src/app/actions/admin-health.ts`
- `src/app/actions/admin-settings.ts`
- `src/app/actions/admin-announcements.ts`
- `src/app/actions/admin-plans.ts`
- `src/app/actions/admin-local-offers.ts`
- `src/app/actions/processing-queue.ts`
- `src/app/actions/audit-log.ts`
- `src/app/actions/admin/stats.ts`
- `src/app/actions/admin/recordings.ts`
- `src/app/actions/admin/users.ts`
- `src/app/actions/admin/users/queries.ts`
- `src/app/actions/admin/users/mutations.ts`
- `src/app/actions/update-contact-plan.ts`
- `src/app/actions/delete-recordings.ts`
- `src/app/actions/team.ts`

Main admin capabilities:

- health checks and incident clearing
- company setup, employee invitations, and company archive queries
- test email through the configured SMTP or Resend backend
- plan CRUD
- billing catalog review, product discovery, verified offer publication and Founder sales controls
- announcement CRUD
- system settings updates
- [processing limits and provider review](admin-guide.md#review-a-provider-result) through `getProcessingQueueStatus`, `saveProcessingQueueLimits` and `reconcileProcessingQueueReview`
- audit log retrieval
- user search, role changes, disable/restore, limits, usage edits, and deletion
- orphaned recording cleanup and bulk deletion

## Route Handlers

### Versioned integration API

The `/api/v1` recording API supports scoped API tokens, resumable and simple
uploads, status polling, downloads, and explicit transcription. See
[integration setup and examples](integration-api.md) and `/api/v1/openapi.json`.
Manage named credentials in Settings → Integrations. Existing routes below keep
their instance-session/mobile-token authentication contracts.

### Auth And User

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/api/auth/capabilities` | public googleEnabled, emailVerificationRequired, passwordResetEnabled; Cache-Control: no-store |
| `POST` | `/api/auth/sign-up/email` | email signup; no session when verification is required |
| `POST` | `/api/auth/sign-in/email` | email/password sign-in |
| `POST` | `/api/auth/sign-in/social` | starts optional Google login/signup |
| `GET` | `/api/auth/callback/google` | Better Auth Google identity callback |
| `GET` | `/api/auth/get-session` | resolves cookie or bearer session |
| `POST` | `/api/auth/sign-out` | revokes the current session |
| `GET` | `/api/auth/list-accounts` | linked login methods; credential accounts enable password changes |
| `POST` | `/api/auth/send-verification-email` | requests a new verification link when email is configured |
| `GET` | `/api/auth/verify-email` | completes verification and verified admin bootstrap |
| `POST` | `/api/auth/change-password` | changes credential password and revokes other sessions |
| `POST` | `/api/auth/request-password-reset` | generic recovery request; disabled with EMAIL_PROVIDER=none |
| `POST` | `/api/auth/reset-password` | consumes recovery token and revokes all sessions |
| `GET` | `/api/auth/google/callback` | handles Google Contacts OAuth callback |
| `GET`, `PATCH` | `/api/user/profile` | reads or updates the current profile via cookie or bearer sessions |
| `POST` | `/api/user/ensure-profile` | ensures a MongoDB user exists for the current authenticated identity |
| `GET` | `/api/system-settings/public` | returns maintenance-mode state and enabled company settings; falls back to maintenance off on a settings read failure |

Email signup can return `403` when registration is disabled or `503` when
the installation settings or onboarding plan are unavailable. Missing sender
or provider configuration can also return `503` for signup, verification resend
and password recovery. Anonymous responses keep account eligibility private.
A successful response does not guarantee mail delivery. See
[email troubleshooting](admin-guide.md#incidents-and-email-testing).

### Product Data

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/api/contacts` | returns contacts for the current user |
| `GET` | `/api/contacts/[id]` | returns an owned contact |
| `POST` | `/api/contacts/sync` | runs a foreground Google Contacts refresh for the current user |
| `POST` | `/api/contacts/disconnect` | removes the current user's saved Google Contacts connection |
| `GET` | `/api/filesystem` | returns a folder page for the current user. Repeated `folder` parameters select caller, year and month. Omit `folder` for the root. Use `limit` (1–100) and `cursor` for pagination. |
| `GET` | `/api/recordings` | lists/searches the current user's recordings |
| `GET` | `/api/recordings/[id]` | returns an owned recording, or company recording when authorized |
| `GET` | `/api/recordings/[id]/play` | returns a signed playback URL after recording access checks |
| `GET` | `/api/stats` | returns the current user's dashboard statistics |
| `POST` | `/api/transcribe` | persists an authorized manual transcription request |
| `PUT` | `/api/uploads/content` | streams the bounded upload fallback with a matching upload token and an authenticated instance session or mobile sync token. Browser requests require the configured Origin. Native requests without an Origin require verified bearer authentication. |
| `POST`, `DELETE` | `/api/notifications/subscribe` | registers, checks or removes a browser push subscription |
| `POST` | `/api/support` | accepts managed-site support requests; billing-disabled instances return `403` with the GitHub support URL |

### Transcription Workspace

These routes require an instance cookie or bearer session. See
[batch behavior](transcription-batches.md) for approval, pause, and retry rules.

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `POST` | `/api/transcription/imports` | creates the user's persisted bulk-import identity |
| `GET` | `/api/transcription/workspace` | lists waiting recordings and batches with pagination cursors |
| `GET` | `/api/transcription/workspace/progress` | reads progress for 1–10 owned batches using repeated `batch` query parameters |
| `POST` | `/api/transcription/batches` | saves a batch selection |
| `PATCH` | `/api/transcription/batches/[id]` | edits, starts, pauses, resumes, retries or removes a batch, excludes deleted recordings, or adopts the current company policy |

### Integration Credential Management

These routes require an instance session and allowed Origin, rather than an API
token. They are limited to 30 credential operations per owner per minute.

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET`, `POST` | `/api/user/api-tokens` | lists named credentials or creates one, displaying its secret once |
| `DELETE` | `/api/user/api-tokens/[id]` | revokes an owned credential |
| `POST` | `/api/user/api-tokens/[id]/rotate` | rotates an active owned credential; send `{}` as JSON |

### Billing

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/api/public/pricing` | returns the public pricing snapshot, including available pack sizes and prices |
| `POST` | `/api/billing/checkout` | starts checkout for a published offer, optionally with a storage pack |
| `GET` | `/api/billing/purchases/[id]` | reads the signed-in customer's purchase status |
| `POST` | `/api/billing/subscription/cancel` | requests subscription cancellation at renewal |
| `POST` | `/api/billing/portal` | opens the current customer's available payment portal |
| `GET` | `/api/billing/invoices` | lists the signed-in customer's scoped Dodo payment history |
| `GET` | `/api/billing/usage-statement` | reads the customer's itemized usage statement |
| `GET` | `/api/billing/status` | returns billing and processing status, including postpaid balances, pending payments and itemized receipts where applicable |
| `PATCH` | `/api/billing/settings` | updates overage consent, opens Lifetime usage setup, or confirms the exact amount of an eligible postpaid retry |
| `PATCH` | `/api/billing/storage-addon` | schedules a storage pack change for the next paid Standard or Pro renewal |
| `GET`, `PATCH` | `/api/billing/storage-recovery` | previews uncovered recordings or saves which recordings to keep first |
| `POST` | `/api/billing/webhooks/dodo` | verifies and queues signed Dodo events |

Self-hosted installations keep billing disabled. The public pricing endpoint
returns `404` when billing is disabled and `503` when the snapshot cannot be
produced. Customer routes require a signed-in account. Send an allowed app
`Origin` for customer mutations. [Dodo webhooks](#dodo-webhook-delivery) use
separate signature checks.

#### Checkout

Use the signed-in buyer's `getUpgradeablePlans()` result. Send the selected
plan's `key` as `planKey` together with its `catalogVersion`. For an initial
Standard or Pro purchase, optionally send one `storageAddonVersion` from
`plan.storageAddons[].version`. Omit it for the base plan alone. Callery
verifies the combined price before granting capacity. For an eligible new
subscription after closeout, use `getUpgradeablePlans('replacement')` and
send `replacementSubscription: true` without a pack.

Checkout responds with `{ operationId, status, url? }` and HTTP `200` when a
redirect URL is available or `202` otherwise. The optional same-origin
`returnUrl` defaults to `/settings?tab=billing`. The return query parameter
`paymentOperation` carries the operation ID. Check fulfillment through
`GET /api/billing/purchases/[id]` using that ID before showing paid access.

#### Paid usage and retries

Read `postpaidOverage` from `GET /api/billing/status`. To update consent,
send the complete `usage` object to `PATCH /api/billing/settings`. For example,
the following enables only paid transcription with a USD 5 monthly limit.

```json
{ "usage": { "transcription": true, "storage": false, "monthlyLimitMinor": 500 } }
```

The two choices share one monthly limit in integer USD cents. It must be
positive when either is enabled and may be zero when both are off. If
`postpaidOverage.storagePreview` is present, show the current additional cost
(`currentMicros`) and projected monthly cost (`monthlyMicros`) before enabling
paid storage. Send the reviewed preview's `id` as `storageQuoteId` alongside
`usage`. A changed quote or insufficient limit can return `409`. Reload status
and review the new amounts before resubmitting.

For Lifetime accounts with `requiresSetup`, enabling usage starts a separate
card authorization. Follow the returned `url` when present and refresh billing
status to check setup. For a failed charge, only offer a retry when
`postpaidOverage.retry` is present. After confirmation, send that exact
`{ operationId, amountMinor }` object as `postpaidRetry` in a separate settings
request.

Fields ending in `Micros` use millionths of a US dollar.
`GET /api/billing/usage-statement` returns `reservedMicros` separately from
`outstandingMicros`. For audio with a positive charge, `transcription` entries
report `weightedSeconds` and the portion covered by `includedSeconds`.
`transcription_released` records a released reservation. Its `amountMicros`
does not add to the amount due.

#### Storage packs and recovery

Eligible accounts receive a `storageAddons` object from billing status. It
lists available tiers with versions, capacity in bytes and monthly USD cents,
plus the active pack and any scheduled change. To schedule a change, send
`PATCH /api/billing/storage-addon` with the chosen
`version` from `tiers` or `null` for removal, `expectedRenewalAt` from
`renewalAt`, and `expectedChangeId` from `scheduled.id` or `null`. A reduction
must accommodate retained files and staged uploads. Reload billing status
after a successful response or conflict. Capacity changes when the renewal
payment is confirmed.

When `postpaidOverage.storageRecoveryDeadline` is present, fetch
`GET /api/billing/storage-recovery`. The response contains `version`,
`deadline`, `capacityBytes` and `files` in newest-upload-first order. Each
file includes `id`, `name`, `bytes`, `createdAt`, `pinned` and `keep`. Files
with `keep: false` are marked for removal after the deadline if coverage
remains insufficient.

Before the deadline, send `PATCH /api/billing/storage-recovery` with
`{ version, pinned }` using the latest preview version (64 lowercase hex
characters) and the full array of prioritized file IDs (24 lowercase hex
characters each). Up to 1,000 distinct files may be pinned within the
covered capacity. An empty array clears priorities. Callery keeps pinned
files first, then the newest remaining files that fit. With zero capacity,
no files fit. Saving returns an updated preview without deleting files.
Malformed requests return `400`. On `409`, reload status and the review
before making a new selection.

### Mobile Sync

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `POST` | `/api/mobile/sync-session` | creates a short-lived mobile sync token for the authenticated user |
| `POST` | `/api/mobile/direct-upload/init` | initializes client mobile direct upload |
| `POST` | `/api/mobile/direct-upload/complete` | finalizes client mobile direct upload |

Mobile upload routes accept an instance session or the limited sync token created
by `/api/mobile/sync-session`. The sync token expires after `24 hours`.
Upload tokens expire after `2 hours`. Both token types require valid issuance
and expiration claims. For the bounded upload fallback, see the [mobile upload
instructions](android-app.md).

### Webhooks

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `POST` | `/api/webhooks/soniox` | handles Soniox transcription callbacks |
| `POST` | `/api/webhooks/elevenlabs` | handles ElevenLabs transcription callbacks |

Security:

- Soniox expects `X-Soniox-Secret`
- ElevenLabs expects a valid `ElevenLabs-Signature`
- both providers persist idempotency state in `transcription_webhook_events`

Managed Soniox callbacks can return `received` while the notification waits
for processing. A `queued` result means Callery saved the transcript for
enrichment. Plain text can be accepted without word timings. If a matched
result contains no usable text or exceeds its transcript limits, Callery
requests [administrator review](admin-guide.md#review-a-provider-result)
without replacing a previous transcript or settling new audio usage.
ElevenLabs webhook bodies over 4 MiB are rejected earlier with `413`.

### Cron

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/api/cron/process-exports` | claims pending or stale export workers and cleans up expired archives |
| `GET` | `/api/cron/cleanup-recordings` | enforces cleanup and retention rules |
| `GET` | `/api/cron/process-ingestion` | recovers uploads and persisted transcription work |
| `GET` | `/api/cron/process-usage` | reconciles payments, repairs usage receipts, issues recovery warnings and can claim eligible uncovered recordings for removal |
| `GET` | `/api/cron/process-postpaid-usage` | reconciles and processes eligible charges and closeout when billing is enabled |
| `GET` | `/api/cron/process-support` | sends queued support email and retries eligible failed deliveries on the managed service |
| `GET` | `/api/cron/digest` | sends eligible weekly/monthly activity digests |

All cron routes require:

```http
Authorization: Bearer <CRON_SECRET>
```

## Public Signed Access

- `/s/[token]`: read-only shared recording page

This is a page route, not an API route.

## Current Upload Rules

- maximum upload size: `5 GiB`
- maximum transcription-eligible size: `2 GiB`
- supported upload formats: `mp3`, `wav`, `m4a`, `mp4`, `webm`
- direct upload URL lifetime: `15 minutes`

These are accepted recording limits, subject to account capacity. Versioned simple
uploads default to `25 MiB`; direct integration uploads are advertised only when
the deployed bucket permits them. See [integration capabilities](integration-api.md).

## Support Route Behavior

With billing disabled, `POST /api/support` returns `403` with `error` and
`supportUrl`, without validating or storing a submission or sending email.
On the managed site (`NEXT_PUBLIC_ENABLE_BILLING=true`), it:

- validates the JSON body with `zod`
- rejects submissions that fill the honeypot `companyWebsite` field
- rejects cross-origin submissions that do not match the public app origin
- rate limits by client IP
- stores every accepted request in `support_messages`
- resolves the recipient from `SUPPORT_EMAIL`, falling back to the site's support address
- stores `pending` delivery state only when that recipient exists and `EMAIL_PROVIDER` is not `none`, otherwise `skipped`
- sends eligible support email after the response with Next.js `after(...)`

## Dodo webhook delivery

`POST /api/billing/webhooks/dodo` authenticates Dodo deliveries with `webhook-id`, `webhook-timestamp`, and `webhook-signature`. Callery verifies the signature against the raw body using `DODO_PAYMENTS_WEBHOOK_KEY` for the configured mode, checks the business ID and any included brand ID, and stores the event in `billing_provider_event_inbox`.

Register the endpoint in the Dodo dashboard for the matching `DODO_PAYMENTS_MODE` (`test` or `live`). Setting `DODO_PAYMENTS_COLLECTION_ENABLED=false` pauses new checkouts and charges while the configured receiver and reconciliation stay active.

Subscribe to `payment.*`, `subscription.*`, `refund.*`, and `dispute.*` for payment, on-demand authorization, and reversal reconciliation. Callery records signed `invoice.*` events as metadata only. Dodo generates checkout invoices after successful payment. [Dodo webhook events](https://docs.dodopayments.com/developer-resources/webhooks/intents/webhook-events-guide) · [Dodo invoicing](https://docs.dodopayments.com/features/invoice-based-billing#overview)

| Status | Meaning |
| :--- | :--- |
| `204` | The event is durably recorded. An identical redelivery also receives `204`. |
| `401` | Webhook verification failed, the delivery had a business or brand mismatch, or its event ID conflicts with a stored delivery. |
| `404` | Billing or the Dodo connection is disabled. |
| `413` | The request body exceeds 256 KiB. |
| `503` | The receiver encountered an error while handling the delivery. |

Reconciliation runs asynchronously and checks the provider's current records before applying purchases, renewals, refunds, and disputes. Node and Docker process the inbox through the authenticated `GET /api/cron/process-usage` job. Workers with background processing use the maintenance queue and scheduled recovery. [Scheduled jobs](cron-jobs.md)

## Deployment authentication and retained APIs

Better Auth serves `/api/auth/*` for every deployment. Browser API requests send cookies through `authFetch`; other clients may send `Authorization: Bearer <session-token>`. The shared product APIs resolve either the instance's cookie or bearer session and reject disabled/deleted profiles.

`POST /api/mobile/sync-session` accepts instance-native cookie/bearer auth. The upload init/complete endpoints accept that identity or a limited sync token; upload completion tokens cannot be used for sync authentication.

`POST /api/transcribe` accepts `recordingId`, optional `provider`/`model`, and
`acknowledgeProviderOutcome` for an eligible reviewed retry. Configured providers
are `soniox`, `elevenlabs`, `gemini` and `openai_compat`. Successful scheduling
returns `202`. The route returns `400` for a blocked request. Acknowledgment
cannot override an administrator hold or authorize replacing saved corrections.
Use the app to confirm edits before retranscribing. The [versioned API](integration-api.md#read-download-and-process-recordings)
uses separate credentials and error codes.

`GET /api/recordings` accepts `page`, `limit`, and `search` for owner-scoped search
with Atlas/regex fallback and inclusive full-day date filters. Set `archiveState`
to `active`, `archived`, or `all`. The default is `active`.
`GET /api/recordings/[id]/play` returns a public-host signed playback URL, valid for
five minutes in company mode or one hour otherwise. API v1 download links have
their separate five-minute lifetime.

`GET /api/health` checks process/database readiness. The authenticated
[cron routes](#cron) perform scheduled work, including payment collection
and storage recovery. See [scheduled jobs](cron-jobs.md).
