# Data Model

This document describes the MongoDB collections currently used by Callery.

Core collection names are defined in `src/lib/mongodb.ts`. Integration collection
names and indexes live in `src/lib/integrations/database.ts`; processing and
financial modules also define their own operational collections. This guide
summarizes maintained data shapes rather than listing every internal journal.

## Core Collections

Better Auth owns separate `user`, `account`, `session` and `verification` collections.
The Mongo adapter stores `user._id` and linked `account.userId`/`session.userId`
as ObjectIds. Permanent deletion uses those reference types and removes reset
verification records after retryable storage/billing cleanup succeeds.

The OAuth provider also owns `oauthClient`, `oauthConsent`, `oauthAccessToken`,
`oauthRefreshToken`, and its resource/client metadata collections; the JWT plugin
owns signing keys. `integration_oauth_connections` records a stable per-consent
connection ID, account owner, client/consent IDs, granted scopes/resources,
creation/last-use timestamps, and revocation. Upload sessions refer to that stable
connection, not to an individual rotating access token. Revocation and account
closure invalidate provider consent/tokens as well as this application boundary.

### `users`

Stores application profiles linked to Better Auth. `authSubject` is the stable string form of the Better Auth user ObjectId.

Important fields:

- `authSubject`
- `email`, `firstName`, `lastName`, `name`, `phoneNumber`, `photoURL`
- `role`
- `planKey`
- `disabled`
- `teamInvitationPending`, `accessRevokedAt`
- `timezone`
- `notificationSettings`
- `transcriptionSettings`
- `storageSettings`
- `billingSettings`
- `storageUsed`, `storageAllocation`, `storagePeakUsed`, `storagePeakPeriodEnd`
- `transcriptionUsed`, `transcriptionAllocation`, `grantTranscriptionStart`
- `totalContacts`, `totalRecordings`, `totalDuration`
- `billingEntitlement`, `billingReview`, `billingRecovery`, `storageRecovery`
- `localBilling` for the scoped Dodo customer, paid service terms, and allowance
- `billingAccount`, `billingLease`, `postpaidStorageCheckAt`
- `trialEndsAt`, `lastLoginAt`
- `pushSubscriptions`
- `googleSync`
- `softDelete`
- `uploadReservations`, `uploadReceipts` (atomic capacity holds and completed-upload accounting)

Email signup checks the required `system_settings` document, registration policy
and active onboarding plan before Better Auth looks up the submitted address.
Company admission also checks the invitation when creating the identity, with
an exception for bootstrap administrators. Managed defaults must be Free Trial.
Self-hosted defaults may reference any existing active plan. Signup creates all
settings objects, usage counters (including `storagePeakUsed`), and
`googleSync`. Profile edits update supplied nested fields
atomically and preserve their siblings. Google credentials and subscription
details remain optional until the corresponding service is connected.
Free Trial has a nonrenewing `trial` plan interval and one `trialEndsAt` deadline
30 days after its original grant. Existing-profile login does not reset that
deadline or consumption. The profile derives `storageUnlimited` and
`transcriptionUnlimited` from the Internal plan. Managed accounts also require
an administrator grant. Usage counters still record actual bytes and weighted
seconds. Neither a zero allocation nor the administrator role grants unlimited use.

For recurring administrator grants, `grantTranscriptionStart` identifies the
month counted by `transcriptionUsed`. Minutes renew on the original grant
anniversary in UTC. The profile reports the next boundary in
`grantTranscriptionRenewsAt`. Retained bytes carry over unchanged.

For a fully settled cancellation, `billingRecovery.endedContractId` binds the
recovery window to the expired subscription. `finalWarningAt` records the final
in-app notice. A verified replacement clears the recovery window.

For active contracts, `storageRecovery` holds the contract ID, deadline,
warnings and customer priorities. The final notice records the protected
selection in `protectedHash`. A changed selection needs a new warning or
a saved customer choice. `removingAt` blocks new usage while the recording
worker handles durable `apiDeletion` requests with channel `storage-recovery`.
The worker preserves account ownership, billing proof and covered files.

For paid accounts, `transcriptionUsed` counts delivered weighted seconds in the
current usage period, including overage. The profile response derives
`transcriptionAllowanceUsed` from the included portion and
`transcriptionAllowanceReserved` from pending commitments against remaining
included time. Together they cannot exceed the period's allowance.

`googleSync` starts with `status: 'not_connected'` and stores encrypted refresh-token material:

```ts
googleSync: {
  status: 'not_connected' | 'syncing' | 'completed' | 'failed';
  connectedAt?: Date;
  lastAttemptAt?: Date;
  lastSyncedAt?: Date;
  refreshTokenCiphertext?: string;
  lastError?: string | null;
}
```

Key nested structures:

```ts
notificationSettings: {
  activityDigest: 'off' | 'weekly' | 'monthly';
}

transcriptionSettings: {
  autoTranscribe: boolean;
  defaultProvider?: 'soniox' | 'elevenlabs' | 'gemini' | 'openai_compat';
  defaultModel?: string;
}

storageSettings: {
  deletionPolicy: 'never' | '3m' | '6m' | '1y';
}

billingSettings: {
  usage: { transcription: boolean; storage: boolean; monthlyLimitMinor: number };
}
```

### `recording_shares`

Full-recording grants store owner, recording ObjectId, creation/expiry dates and
optional revocation date. Signed public tokens identify a grant; every page and
audio request checks its live state and current account/company policy. No clip
bounds or plaintext reusable storage URLs are stored.

### `recording_passages`

Derived transcript passages store owner, recording ID, generation/revision,
ordinal, source segment/character references, optional timing, denormalized
contact/date/archive filters, embedding profile, vector and provider response
receipt. Only a complete current generation is published. Recording checkpoints
reference these receipts rather than duplicating vectors. Deletion fences active
enrichment and erases grants/passages alongside recording metadata.

### `recordings`

Stores uploaded audio metadata, transcript state, embeddings, and user-facing archive state.

Important fields:

- `authSubject`
- `contactId`, `contactName`, `phoneNumber`, `normalizedPhoneNumber`
- `r2Key`, `fileName`, `standardizedDisplayName`, `fileSize`, `mimeType`, `duration`
- `ingestionId`, `integration.source`, `integration.externalId`, `integration.metadata`, `integration.fingerprint`
- `bulkImportId`, `transcriptionBatchId`, `recordingDateKey`
- `recordedAt`, `createdAt`, `updatedAt`
- `transcriptionStatus`
- `processingStatus`, `transcriptionJobId`, `transcriptionAttemptId`
- `processingLease` (recording lock, job and attempt identity, expiry and optional `reviewAt`)
- `transcriptionQueuedJobId` (server-only journal marker, projected as queued processing state)
- `transcriptionEnrichmentPending`, `transcriptionEnrichmentSteps`, `transcriptionCompletionPending`
- `aiWorkPlan`, `aiWorkCheckpoints`, `aiWorkRevision` (server-only recovery state)
- `fullTranscript`
- `languageCode`
- `transcriptionProvider`, `transcriptionModel`, `transcriptionCostMultiplier`
- `externalTranscriptionId`
- `transcriptionResultAttemptId`, `transcriptionUsageReportId`, `transcriptionReceipt`
- `summary`, `searchIndex` (generation, transcript revision, embedding profile, state and passage progress)
- `searchIndexWork` (server-only embedding-only rebuild plan and response references; erased with the recording)
- `tags`
- `isStarred`, `isArchived`

`processingStatus` identifies the current phase, known or uncertain outcome, and
permitted retry action alongside the existing transcription status.
`recordingDateKey` retains the validated call calendar date from a recognized
filename for batch grouping; it can be null or absent on older recordings.
The scoped API v1 response exposes integration source, external ID and custom
metadata, while omitting storage keys and private execution checkpoints.

Transcript segments are stored as:

```ts
fullTranscript: {
  speakerId: string;
  text: string;
  start?: number;
  end?: number;
  words: {
    text: string;
    start?: number;
    end?: number;
    speakerId?: string;
    confidence?: number;
  }[];
  transliteratedText?: string;
}[]
```

Plain text without usable segments is stored as a single segment with
`speakerId: 'Unknown'`, no timestamps and an empty `words` array. An empty
response or one exceeding the accepted transcript limits leaves the prior
transcript and corrections intact. `transcriptionResultAttemptId` identifies
the saved result. For managed audio, `transcriptionReceipt.readyAt` marks durable
delivery and `queuedAt` records that usage was reported. Recovery can replay
the same delivery when the second marker is missing.

### `contacts`

Stores normalized contact records and Google Contacts sync results.

Important fields:

- `authSubject`
- `googleContactId`
- `name`, `firstName`, `lastName`
- `phoneNumbers`, `normalizedPhoneNumbers`
- `email`
- `jobTitle`, `company`
- `createdAt`, `updatedAt`
- `totalRecordings`
- `lastRecordingAt`

### `plans`

Stores installation templates used for onboarding and administrator-assigned plans. Published Dodo catalog snapshots supply commercial offers and financial terms.

Important fields:

- `key`
- `name`, `description`
- `price`, `currency`, `interval`
- `limits.storage`, `limits.transcription`
- `tariff.weightedMinute`, `tariff.storageGiB` on Standard, Pro and Founder Lifetime, in USD per weighted minute and per GiB of monthly peak storage
- `storagePacks` on Standard and Pro, with `storageBytes` and monthly `amountMinor` in USD cents
- `features`
- `isActive`

`system_settings.defaultPlanId` determines the onboarding default. The dry run lists
new paid templates under `plans.pricingToInsert`. Reruns report pricing differences
and preserve saved plans. Editing or assigning a template does not authorize
charges or change a published offer.

### `system_settings`

Singleton collection for shared platform settings. A fresh initialization uses
one fixed ObjectId so concurrent initializers use the same settings document. Initialization preserves the configured settings and reports unexpected documents as structural conflicts.

Important fields:

- `allowSignups`
- `maintenanceMode`
- `processingPaused` (optional instance pause on new provider calls)
- `team` (self-hosted company settings)
- `defaultPlanId`
- `transcriptionMultipliers.soniox`
- `transcriptionMultipliers.elevenlabs`
- `transcriptionMultipliers.gemini`
- `transcriptionMultipliers.openai_compat`
- `updatedAt`

`pnpm db:init` inserts missing settings with a required `defaultPlanId` after
seeding plans. Fresh settings omit optional `transcriptionMultipliers`, allowing
self-host environment defaults to apply until explicitly overridden. Managed
processing reads positive whole-number weights for approved providers from
`TRANSCRIPTION_PRICING_JSON` and falls back to the
[managed defaults](../shared/managed-launch-pricing.ts). The stored overrides
apply only to self-hosted instances, where positive fractional weights are also
supported. Repeat initialization preserves existing settings. Admin
edits require exactly one settings document to exist.

## Operational Collections

### `announcements`

System-wide notices shown to users.

Fields include:

- `title`
- `message`
- `type`
- `isActive`
- `startDate`
- `endDate`
- `createdBy`
- `createdAt`

### `notifications`

In-app notification entries.

Fields include:

- `userId`
- `type`
- `title`
- `message`
- `isRead`
- `link`
- `createdAt`

An optional `eventKey` deduplicates processing notifications per user through a
partial unique index; ordinary unkeyed notifications remain valid.

### `admin_logs`

Admin audit entries.

Fields include:

- `adminId`
- `adminEmail`
- `action`
- `targetId`
- `targetType`
- `details`
- `ipAddress`
- `createdAt`

### `export_jobs`

Tracks long-running export jobs.

Fields include:

- `authSubject`
- `requestedByAuthSubject` (the actor, which can be a company administrator)
- `sourceRevision`, `cacheEligible`
- `status`
- `progress`
- `totalRecordings`
- `processedRecordings`
- `parts`
- `checkpoint`
- `error`
- `failure` (safe stage/code, retry eligibility, optional transport/HTTP code, timestamp, generation and part)
- `generationAttempts`, `workerToken`, `workerLeaseUntil`
- `archiveExpiresAt`, `cleanupPending`, `abortedAt`, `cleanedAt`
- `createdAt`, `updatedAt`, `startedAt`, `completedAt`

Each part stores a signed download URL, key, size, and expiration time.
Every new job includes `parts: []` and `checkpoint: { nextPartNumber: 1 }`.
Processing persists the cursor and next part number for recovery after interruption.
An atomic claim increments `generationAttempts` and gives one worker a renewable
lease; only that worker may publish checkpoints or terminal outcomes. Eligible
failed jobs require an explicit retry and may use at most two generation attempts.
The original source revision and fresh-export window remain unchanged on retry.

### `export_object_cleanup`

Tracks each archive object before upload so interrupted writes and account erasure
can be cleaned up safely. `_id` is the storage key; fields include `subject`,
`jobId`, `owner`, `state` (`writing`, `ready`, `pending`, or `deleting`), write and
cleanup leases, and `expiresAt`. Worker-specific object keys prevent stale writes
from overwriting a replacement worker's part. Checkpoint recovery verifies a ready
object record and matching storage size. Cron claims deletion before removing
bytes and removes records only after cleanup succeeds.

### `external_service_incidents`

Stores deduplicated integration incidents for admin health visibility.

Important fields:

- `provider`, `service`, `operation`
- `errorKind`
- `severity`
- `status`
- `retryable`
- `httpStatus`
- `dedupeKey`
- `message`
- `firstSeenAt`, `lastSeenAt`
- `occurrenceCount`
- `cooldownUntil`
- `resolvedAt`, `staleAt`

### `support_messages`

Stores submissions from `/api/support`.

Important fields:

- `authSubject` (`null` for anonymous submissions)
- `name`, `email`, `subject`, `message`
- `userAgent`, `ipAddress`
- `deliveryStatus`: `pending`, `sending`, `sent`, `failed`, `skipped`
- `deliveryAttempts`
- `lastDeliveryError`
- `emailedAt`
- `createdAt`

### `rate_limit_buckets`

Stores short-lived rate limit counters.

Important fields:

- `_id`
- `count`
- `expiresAt`
- `createdAt`
- `updatedAt`

## Integration And Idempotency Collections

### `integration_tokens`

Named API credentials contain `owner`, stable `integrationId`, display `name`,
hashed secret and visible `prefix`, allowed `scopes`, credential issue/expiration
dates, and optional revocation/last-use timestamps. Rotation replaces the hash
without changing the integration identity. Only the creation/rotation response
contains the raw secret; it is not persisted.

### `integration_uploads`

Durable upload sessions contain the owner/integration identity, hashed
`requestKey`, metadata fingerprint, validated input/prepared metadata, staging and
final object keys, storage upload ID, reservation/lease state, expiry, and eventual
recording ID. Browser and mobile uploads use `integrationId` values of `browser`
and `mobile` in the same collection. States are `initializing`, `uploading`, `finalizing`, `completed`,
`cancelled`, and `expired`. Cleanup is explicit rather than TTL deletion, so object
references and capacity holds survive until recovery finishes. Completed sessions
retain idempotency keys for at least seven days; cleaned terminal sessions can be
removed after 30 days, and completed upload-accounting receipts compact after one day.

### `integration_jobs` and `processing_coordinator`

Manual, automatic and approved batch transcription share `integration_jobs`.
Each job stores its owner, recording ID, options, state, attempt identity, lease,
safe processing status, optional batch ID, and bounded attempt history. States are
`pending`, `running`, `submitted`, `completed`, `failed`, and `needs_review`.
The `processing_coordinator` document with `_id: 'pool'` stores a revision,
capacity limits, active execution `slots` and asynchronous provider `waits`.
Each slot or wait identifies a job and attempt. An asynchronous request releases
its execution slot while awaiting a callback. When a provider responds without
a usable transcript, `recordings.processingLease.reviewAt` keeps that exact
attempt available for administrator review after both types of capacity are
released.

### `transcription_imports` and `transcription_batches`

Imports retain their owner and creation time. A batch retains its owner, selected
recording IDs, name/date grouping, provider/model, total duration, status, and
standalone MongoDB reservation-recovery markers. Batch states are `draft`,
`running`, `paused`, `completed`, and `needs_review`. Creating an import or draft
does not itself authorize provider calls; see [transcription batches](transcription-batches.md).

### Other operational records

`team_invitations` stores company admission state with unique invitation email.
`search_embedding_cache` stores expiring search-query embeddings with an expiry
TTL. `processing_execution_policies` and `processing_provider_calls` retain accepted
execution limits and provider-call observations; `ai_cost_receipts` retains AI
receipt evidence. These are distinct from the recording's user-visible transcript.

### `transcription_webhook_events`

Tracks Soniox and ElevenLabs callback processing state.

It exists specifically to prevent duplicate transcript application and duplicate usage side effects across webhook retries.

Fields include:

- `_id` as `<provider>:<recordingId>:<externalTranscriptionId>:<deliveryStatus>`
- `provider`
- `recordingId`
- `externalTranscriptionId`
- `deliveryStatus`
- `status`
- `attempts`
- `receivedAt`
- `processedAt`
- `lastError`
- `updatedAt`

## Index And TTL Highlights

The current init code creates:

- unique indexes on `users.authSubject`, `recordings.r2Key`, and `plans.name`
- unique `plans.key` and financial idempotency and payment-claim constraints
- contact uniqueness by `authSubject + googleContactId`
- unique API token hashes, upload request keys by owner/integration, recording ingestion IDs, and recording source/external IDs by owner
- unique team invitation emails; processing and batch work/owner indexes
- sort/filter indexes for recordings, contacts, notifications, logs, export jobs, and incidents
- payment scope and operation indexes for checkout, collections, and settlement recovery
- a receipt-time TTL on transcription callback history
- TTL on `rate_limit_buckets.expiresAt`

Financial records have no blanket TTL. Unresolved payments, usage, and settlement records remain available for reconciliation.
The safety inspection includes user profiles and every existing `billing_*`
collection, including collections without secondary index definitions. Unsafe
TTL or other index conflicts stop initialization without changing data or
indexes. Explicit `db:init` recreates missing required indexes despite a warm
runtime initialization cache, then refreshes that cache after successful setup.

`pnpm db:init --dry-run` inspects seeds, indexes, preserved differences,
onboarding references and the local Dodo catalog without writes or provider calls. Missing bootstrap data is planned creation; missing managed prerequisites
are warnings. Structural conflicts fail in both inspection and normal modes.

## Core And Integration Collection Summary

Financial collections and selected additional operational records are described
separately above and below.

```text
users
recordings
contacts
team_invitations
plans
export_jobs
export_object_cleanup
system_settings
announcements
admin_logs
notifications
external_service_incidents
support_messages
rate_limit_buckets
transcription_webhook_events
integration_tokens
integration_uploads
integration_jobs
processing_coordinator
transcription_imports
transcription_batches
search_embedding_cache
```

## Financial records

The initializer creates installation plan templates and indexes. The billing
schema separately stores published offers, paid entitlements, and funds created
by payment flows.

| Collection or field | Purpose |
| --- | --- |
| `billing_offer_publications`, `billing_offer_pointers` | Versioned offer snapshots and the active publication scoped to the Dodo business and mode |
| `billing_founder_sales` | Founder sale mode (closed by default) and unused account invitations scoped to the Dodo business and environment. Changing modes clears unused invitations. A started checkout remains in the purchase journal. |
| `users.localBilling.feeWaiver` | Administrator, reason, approval date, published offer and waived amount for a Founder gift. Gifts have no initial payment. A verified usage mandate binds the customer after consent. |
| `users.localBilling` | Verified provider references, paid-through dates and storage pack, scheduled storage pack change, allowances, tariffs, and Lifetime usage setup |
| `users.billingAccount` | Revision-fenced usage reservations, periods, receipts, and postpaid collection state |
| `users.billingAccount.localUsage` | Per-period allowances, delivered usage, tariff accumulators, audio reservations and staged uploads |
| `users.billingAccount.postpaidUsage` | Scoped Dodo authorization, required usage plan, monthly usage boundary, reserved exposure, earned unpaid usage, pending collection and payment allocations |
| `billing_provider_attempts` | Original transcription receipt, provider references and available provider usage evidence |
| `billing_local_erased_audio` | Durable delivery evidence for removed recordings awaiting or completing settlement |
| `billing_provider_purchases`, `billing_provider_payment_claims` | Recoverable purchase requests and unique verified payment claims |
| `billing_provider_event_inbox`, `billing_provider_reversal_cursors` | Durable signed deliveries, discovered reversals, and retry checkpoints |
| `billing_usage_receipts`, `billing_financial_archive` | Usage evidence and compacted accounting history |
| `billing_retired_postpaid_contracts`, `billing_retired_postpaid_payments` | Prior contracts and any late payment evidence after a replacement checkout |
| `billing_deleted_accounts`, `billing_settlements` | Minimal records for payment and contract closeout after account erasure |

The accepted audio receipt retains its provider, multiplier, rounded weighted
seconds, included seconds and maximum quoted price. The paid reservation points
to the original period and its tariff. Each delivered recording increments
`consumedSeconds` once. Only the portion covered by the allowance increments
`includedSeconds`.

During overlapping work, a reservation in `localUsage.audio` can have a
`delivery` while another attempt still holds included time. `remainingHold`
tracks the current included guarantee and exposure separately from the original
quote. Confirmed excess appears in the usage statement immediately. The rest
stays reserved until the competing attempt succeeds or releases its hold.
The account revision check covers changes to holds, balances and finalized
deliveries in `billingAccount.receipts`. Compaction archives older receipts in
`billing_usage_receipts`. `postpaidUsage.reservedMicros` limits new spending and
`outstandingMicros` drives collection.

Storage measures the monthly chargeable peak above allowance in milliGiB.
Deletion frees current capacity while the ledger preserves the period's peak.

Processing policies and saved checkpoints preserve the limits and evidence of current jobs across retries. Notifications may include an `eventKey`. A partial unique index scopes those keys to `userId` for deduplicated delivery.
