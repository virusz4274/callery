# Recording integration API

Follow the [quick start](#quick-start) to connect a CRM, sync client or other trusted
tool using the API URL and a named token from **Settings → Integrations**.
The machine-readable contract is `GET /api/v1/openapi.json`.

The public website publishes this guide and [AI assistant setup](mcp-platforms.md).
Each app instance exposes its live OpenAPI contract at `/api/v1/openapi.json`;
manage credentials in **Settings → Integrations**.
This is the external contract for native/mobile apps, phone CRMs, sync clients,
and other services. Internal Server Actions and cookie-authenticated browser
upload routes are not replacements for `/api/v1`.

The GitHub guide follows the repository version; use a matching release's guide
when running an older deployment, and inspect its live capabilities/OpenAPI
before using newer operations. API uploads transfer actual audio bytes into
private storage. A Callery app link points to an existing recording; it does not
upload a file.

## Credentials and permissions

Send `Authorization: Bearer <token>` on authenticated `/api/v1` requests. Named API
tokens begin with `callery_`. Never send the Callery token to a returned storage
URL. Tokens default to 90 days. Users can
choose a date or no expiration. The secret is displayed once and only its hash is
stored. Rotation immediately invalidates the previous credential while preserving
the integration identity and upload sessions. Revocation prevents further API
access. Disabling/deleting an account or revoking its access invalidates its tokens.

Create a separate named key for each mobile app/device or CRM connection and
select only the needed permissions. Store it in the operating system's secure
credential store or the integration service's secret store. A published mobile
application must not contain a shared Callery account key. The account owning
the key owns its uploads; there is no arbitrary upload-on-behalf-of-user field.

| Permission | Access |
| --- | --- |
| `recordings:upload` | Create, inspect, complete, and cancel this integration's uploads |
| `recordings:read` | List/read the owner's recordings, summaries, and transcripts |
| `recordings:download` | Get short-lived audio playback/download URLs |
| `recordings:transcribe` | Explicitly request transcription of an owned recording |
| `recordings:edit` | Organize recordings, read correction sources and edit text and speakers |
| `recordings:share` | Issue, list and revoke public links |
| `recordings:delete` | Request permanent deletion of an owned recording |
| `contacts:read` | Read personal contacts and connection status |
| `contacts:sync` | Sync or disconnect an existing Google Contacts connection |
| `account:settings` | Read and update profile and preferences |
| `notifications:manage` | Read, mark or clear notifications |
| `archive:export` | Request and access full personal archive exports |
| `account:usage` | Read the owner's plan and usage on instances with billing enabled |
| `webhooks:manage` | Manage outbound events for this account on supported runtimes |
| `company:recordings:read` | Read the company archive, for current company administrators |
| `company:recordings:download` | Download company audio, for current company administrators |

Company permissions are explicit and checked against the administrator's current
role on every request. All uploads belong to the token creator. API tokens cannot
manage API keys, authenticate to browser/admin APIs, or replace share/upload
completion tokens. Token management endpoints require an instance-native session.

**Automatic transcription follows account/company settings**, including for
upload-only tokens. The transcription permission controls explicit API requests.
Transcription eligibility, quotas, configured providers, and company overrides
still apply. Recording retention also follows account/company settings.

### Plan and usage

On instances with billing enabled, an API key or OAuth grant with the explicit
`account:usage` permission receives a read-only `plan` object from `GET /api/v1/me`.
Other callers receive the usual account information without `plan`. This scope
doesn't authorize purchases or billing changes. Check server discovery for
support before requesting it.

`plan.name` and `plan.status` describe the current plan. Status is `trial`,
`active`, `ending` for scheduled cancellation, `expired`, or `attention` when
the account needs review. If present, `accessUntil` gives the current trial
or paid period end in UTC. `transcriptionUsed`, `transcriptionReserved` and
`transcriptionAllocation` measure included usage in weighted seconds.
`storageAllowance` includes active storage packs in bytes. Use the top-level
`storageUsed` and `storageUnlimited` fields alongside it. The server rechecks
access and quotas when each operation starts.

For automatic uploads, an owner using Gemini 3.5 Transcribe may opt into
ElevenLabs or Soniox for recordings longer than 30 minutes. Otherwise the
audio stays in the archive. Explicit transcription requests always use the
requested or default provider within company policy. They never invoke this
automatic fallback.

### OAuth connections

OAuth lets a supported integration redirect a person to Callery to sign in and
approve access, rather than asking them to copy an API key. API keys remain
supported independently. Callery uses authorization code with S256 PKCE,
discovery, consent, resource-bound access tokens, and rotating refresh tokens.
Access tokens last 15 minutes; refresh credentials have a 30-day lifetime.

An HTTP API OAuth client requests the exact resource
`https://YOUR_CALLERY_ORIGIN/api/v1`; an MCP client requests
`https://YOUR_CALLERY_ORIGIN/mcp/v1`. Tokens are not interchangeable across these
resources. Use discovery to obtain authorization/token endpoints, retain and
validate OAuth state in the client, and register exact callback URLs. Do not use
browser session tokens or an AI tool argument as OAuth credential storage.

The initial MCP OAuth challenge requests `recordings:read` and `offline_access`
for personal recording access and token refresh. Upload, download, and explicit
transcription need separate grants. Company-wide access uses existing company
API-key permissions.
Users manage/disconnect OAuth apps alongside API keys in Settings → Integrations.
Disconnecting a grant, revoking account access, or disabling/deleting an account
prevents future authorized requests. API-key rotation does not refresh an OAuth
grant, and OAuth reconnection does not rotate an API key.

OAuth access is also bound to the Callery sign-in session used for consent.
Signing out or expiry of that session requires reconnecting the application;
the refresh credential's maximum lifetime does not override session expiry.
Settings **Disconnect** immediately revokes the connection grant for API/MCP
authorization. The standard provider revocation endpoint supports refresh-token
revocation; individual self-contained JWT access tokens are not revoked through
that endpoint. Use connection disconnect to stop those tokens immediately.

The issuer is `https://YOUR_CALLERY_ORIGIN/api/auth`. Discover it using
`/.well-known/oauth-authorization-server/api/auth`; clients first discovering a
protected resource can use
`/.well-known/oauth-protected-resource/api/v1` or
`/.well-known/oauth-protected-resource/mcp/v1`. The provider explicitly enables
dynamic registration with a limit of five requests per minute per IP. It also
supports preconfigured clients through Better Auth's session-authorized client
registration API; register exact callback URLs through that trusted flow. These
management operations are not authorized by a recording API key. Clients that
omit the initial scope receive the read/offline-access default rather than
implicit write access.

HTTP API clients request the precise permissions at registration and authorization.
Use the server's advertised scopes and check `GET /api/v1/me` after consent.
New permissions require explicit approval. An existing access or refresh token
cannot acquire them automatically. Webhook management via the integration API
and company-wide permissions remain API-key only.

For interactive ChatGPT/Claude/Gemini connections, see [MCP setup](mcp-platforms.md).

### Browser approval from a mobile app

Use the system browser on the same HTTPS Callery origin. The following pages
require a signed-in browser session matching the profile ID from `GET /api/v1/me`
(`data.user.id`). The ID selects the expected account and cannot authorize a request.
Use a URL builder and do not include bearer credentials or a return URL.

| Page outside the API prefix | Action |
| --- | --- |
| `/oauth/google-contacts?account=ID` | Review contact access, then continue to Google's read-only consent screen |
| `/oauth/account?account=ID&section=password` | Change a password with the current password for credential accounts |
| `/oauth/account?account=ID&section=close` | Review account deletion and confirm the email, with fresh sign-in when required |
| `/oauth/account?account=ID&section=integrations` | Manage named API tokens, webhooks on supported servers, and connected apps |

These pages never issue API credentials to the launching app. Google returns to
the instance's existing Contacts callback. The browser verifies the original
account and a ten-minute state before exchanging the code. Refresh account or
sync status when the app resumes. A changed password or revoked session can
require signing in again.

## Quick start

Your CRM can upload a call to your self-hosted Callery instance and poll for
the transcript and summary. No webhook or public CRM endpoint is required.

1. Open **Settings → Integrations** in the account that will own the calls.
   Copy the **API URL**. It already includes `/api/v1`.
2. Name the token after your CRM. Keep **Upload recordings** (`recordings:upload`)
   and **Read recordings and transcripts** (`recordings:read`). If the CRM will
   start transcription manually, add **Request transcription** (`recordings:transcribe`).
3. Select **Create token**. Save the token in the CRM backend's secret store.
   Callery shows it only once.

Use Bash, curl and jq in a private terminal. Replace the sample URL with the
copied API URL. The prompt keeps the token out of shell history.

```bash
API_URL=https://callery.example.com/api/v1
BASE_URL=${API_URL%/api/v1}
callery_api() {
  curl -fsS -H @- "$API_URL/$1" "${@:2}" <<<"Authorization: Bearer $TOKEN"
}
read -rsp 'Callery token > ' TOKEN
```

Check the upload limit in bytes and the account's transcription mode.

```bash
callery_api capabilities | jq '.data.simpleUploadMaxFileSize'
callery_api me | jq '.data | {scopes, processing}'
```

Use a small synthetic speech recording named `call.wav` in the current directory.
Send the metadata **before** the file. Keep the same call ID for retries and
use a new one for each new call. Transcription can incur provider charges.

```bash
CALL_ID=call-123
metadata=$(jq -cn --arg id "$CALL_ID" --argjson size "$(wc -c < call.wav)" \
  '{fileName:"call.wav", fileSize:$size, source:"crm", externalId:$id,
    metadata:{dealId:"deal-456"}}')
RECORDING_ID=$(callery_api recordings -H "Idempotency-Key: crm-$CALL_ID" \
  --form-string "metadata=$metadata" -F 'file=@call.wav;type=audio/wav' \
  | jq -er '.data.recordingId // empty')
echo "$RECORDING_ID"
```

Save the returned `recordingId` alongside your CRM call ID. In `automatic` mode,
skip to polling. Stop polling if `data.processingStatus.code` is
`automatic_duration_limit` or `duration_unverified`. Callery saved the audio
without queuing a transcription. In `manual` mode, run this once to start transcription.
If the mode is `off`, ask the administrator to enable transcription first.

```bash
callery_api "recordings/${RECORDING_ID:?}/transcribe" \
  -H 'Content-Type: application/json' -d '{}'
```

Poll by repeating this request with increasing delays. Stop on `completed`,
`failed` or a job that `needs_review`. On success, attach the available transcript,
summary and private Callery link (`url`) to the CRM call. Opening the link
requires Callery access. A summary can be `null`.

```bash
callery_api "recordings/${RECORDING_ID:?}" \
  | jq '.data | {transcriptionStatus, processingStatus, processing, transcript, summary, url}'
```

To receive notifications instead, [add a signed webhook](#receive-signed-recording-events).

### Upload limits and metadata

Send the actual positive byte count in `fileSize` and a nonblank `fileName` of
at most 255 characters. If supplied, `mimeType` must be 1–127 characters. The
default simple upload limit is 25 MiB. Deployments can lower it with
`INTEGRATION_SIMPLE_UPLOAD_MAX_BYTES`. Check capabilities before uploading.
Callery accepts MP3, WAV, M4A, MP4 and WebM recordings up to 5 GiB.
Transcription requires files of 2 GiB or less.

Explicit timestamp/contact fields take precedence over filename parsing. Timestamps
require a timezone. Contact IDs must belong to the uploader. Use `contactId: null`
to keep a recording unlinked across directory syncs. A selected ID stays linked to
that contact until it disappears. Omit the ID to follow automatic matches as
numbers change. Arbitrary metadata is an embedded JSON object limited
to 16 KiB, five nesting levels, and 100 characters per top-level key. Tags are
limited to 50 entries of 64 characters each.

## Resumable direct uploads

Check `GET /api/v1/capabilities` first. Use this flow only when `uploadModes`
includes `direct-multipart`. If the instance advertises only bounded
`multipart-form` uploads, use the one-request upload and follow the size limit
returned by capabilities. A direct upload request can also return
`503 direct_upload_unverified` while signed-length verification is unavailable.

1. `POST /api/v1/uploads` with JSON metadata and a stable `Idempotency-Key`.
2. `POST /api/v1/uploads/{id}/parts` with `{"partNumbers":[1,2]}` to get signed URLs.
3. PUT each byte range to its returned URL. Each part is 8 MiB except the final
   part. Use the returned headers, method, and expected byte count.
4. After a restart or network interruption, `GET /api/v1/uploads/{id}` reports
   storage-confirmed part numbers. Upload only missing parts. Request fresh URLs
   when a signed URL expires.
5. `POST /api/v1/uploads/{id}/complete`. The server verifies parts, audio/container
   compatibility, and object size, then returns the recording ID.

Sessions last 24 hours and storage URLs last 15 minutes. Sessions belong to one
integration, and token rotation preserves access to them. Cancel unfinished work
with `DELETE /api/v1/uploads/{id}`. Expiration/cancellation aborts storage uploads
and releases reserved capacity. Finalized recordings use separate keys, so an old
upload URL cannot overwrite them. Existing signed storage URLs remain usable until
expiry or storage-side cancellation; token revocation alone cannot invalidate them.

Example for a trusted Node.js client (store session IDs locally for recovery):

```js
import { open, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const origin = process.env.CALLERY_URL.replace(/\/$/, '');
const token = process.env.CALLERY_TOKEN;
async function api(path, method = 'GET', body, key) {
  const response = await fetch(`${origin}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
}

const path = 'call.wav';
const metadata = { fileName: 'call.wav', fileSize: (await stat(path)).size, source: 'sync', externalId: 'device-1:recording-123' };
// Persist this key with the recording; reuse it after timeouts/restarts.
const requestKey = randomUUID();
const session = await api('/uploads', 'POST', metadata, requestKey);
if (session.state !== 'completed') {
  const status = await api(`/uploads/${session.id}`);
  const existing = new Set((status.parts || []).map(part => part.partNumber));
  const file = await open(path);
  try {
    for (let part = 1; part <= session.partCount; part++) {
      if (existing.has(part)) continue;
      const { parts: [target] } = await api(`/uploads/${session.id}/parts`, 'POST', { partNumbers: [part] });
      const bytes = Buffer.alloc(target.size);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, (part - 1) * session.partSize);
      if (bytesRead !== bytes.length) throw new Error('Local file changed during upload');
      const response = await fetch(target.url, { method: target.method, headers: target.headers, body: bytes });
      if (!response.ok) throw new Error(`Part upload failed: ${response.status}`);
    }
  } finally { await file.close(); }
}
const completed = await api(`/uploads/${session.id}/complete`, 'POST');
console.log(completed.recordingId);
```

### Retries and duplicate prevention

Upload creation and simple uploads require `Idempotency-Key` (1–200 printable
non-space ASCII characters); keep it stable across retries. The key is scoped to
the owner and integration identity, which survives token rotation. Matching retries
return the original session/result. Changing request metadata or switching between
simple and direct upload modes with the same key returns `409 idempotency_conflict`.
Keys are retained for at least seven days. Completion can be retried without an
idempotency header.

Supply `source` plus `externalId` for persistent duplicate protection across token
rotation, app reinstalls, or different request keys while the recording exists.
Their pair is unique within the owner's recordings. Reusing it with conflicting metadata returns
`409 external_id_conflict`; it never overwrites the existing recording.

Clients should back off on `409 upload_busy`, `429`, and `503`, honoring
`Retry-After`. Inspect the existing session after a timeout. A cancelled/expired
session requires a new upload key. Simple uploads restart the transfer on retry;
resumable uploads retain confirmed parts. A temporary initialization failure can
be retried with the same key. For `incomplete_upload`, supply the missing parts
and complete the same session. A rejected assembled file or simple upload with
a byte count different from the declaration is cancelled. Start corrected data
with a new key. Multipart ETags are not whole-file hashes.

### Mobile restart and CRM synchronization

Keep a durable local queue containing the instance origin, local file reference,
stable `source`/`externalId`, original metadata, idempotency key, upload session ID,
and resulting recording ID. Keep credentials separately in secure storage. A
useful external ID is the CRM's call ID or a device-qualified immutable recording
ID; a filename alone is not a reliable identity.

After a timeout or process restart, read the saved session first. If it is
completed, save its `recordingId` instead of starting another upload. If it is
uploading, ask for storage-confirmed parts, request fresh URLs for missing parts,
and continue. Expired/cancelled sessions require a new request key; preserve the
same source/external ID so a retry cannot silently create another logical call.
Do not reuse a request key for a changed local file or changed metadata.

Only use large-file resumability if capabilities advertises `direct-multipart`.
The ordinary `multipart-form` path retries the complete bounded request; it does
not become resumable by calling the browser's cookie-authenticated upload routes.
Make this limitation visible to native clients before sending a file. A direct
upload is finalized through Callery, which validates storage contents and applies
account policy; uploading a storage part alone does not create a recording.

For CRM context, for example:

```json
{
  "fileName": "call-123.m4a",
  "fileSize": 16044,
  "recordedAt": "2026-11-12T09:00:00+05:30",
  "phoneNumber": "+15551234567",
  "source": "my-phone-crm",
  "externalId": "call-123",
  "tags": ["sales"],
  "metadata": { "customerId": "customer-456", "dealId": "deal-789" }
}
```

Replace the sample byte count with the actual file length. Retain the metadata
for retries. IDs inside arbitrary metadata do not grant access to another
Callery account or implicitly create contacts.

## Import history without starting automatic transcription

Use `POST /api/v1/transcription/imports` with `{}` and `recordings:upload`.
The response contains `importId` and `mode: "held"`. Include that UUID as
`bulkImportId` in the metadata of **every** historical upload, for either
multipart form or direct upload. Check the echoed ID on the receipt. Preserve
it alongside the idempotency key for retries. If the server lacks held imports,
stop the import and let the owner decide how to proceed. Ordinary uploads can
trigger paid processing immediately. Held recordings still consume storage.

All paths in the following table are relative to `/api/v1/transcription`.
Reads require `recordings:read`. Batch and indexing writes also require
`recordings:transcribe`.

| Request | Behavior |
| --- | --- |
| `GET /workspace` | Read waiting calls, batches, providers, counts and independent cursors. Pass `waitingAfter` and `batchesAfter` from the previous response, or `end` for a finished list. Where present, `providerWeights` estimates weighted seconds by compatible provider. |
| `GET /progress?id=ID&id=ID` | Poll up to ten batches in one request. |
| `POST /batches` | Save a draft with `recordingIds` (1–1000 unique IDs), `name`, `provider`, and `reviewedMultiplier`. |
| `POST /batches/{id}` | Send `action` with `edit`, `remove`, `pause`, `exclude_deleted`, `adopt_policy`, `start`, `resume` or `retry`. Use the draft fields when editing. |
| `POST /indexing` | Send `{"scope":{}}` for search indexing status. Scope accepts archive, star, tag, contact and date filters. To queue work, add `approvedMaximum` (1–100) and `approveProcessing: true`. |

Starting, resuming or retrying a batch requires explicit review. Send the
ordered `recordingIds`, `provider`, `model`, `reviewedMultiplier` and
`approveProcessing: true` together. For retries send only failed members
and acknowledge an uncertain provider outcome only after review. Reload
changed selections and prices before asking for approval again.

## Read, download, and process recordings

```sh
curl -H "Authorization: Bearer $TOKEN" "$BASE_URL/api/v1/recordings?source=crm&externalId=call-123"
curl -H "Authorization: Bearer $TOKEN" "$BASE_URL/api/v1/recordings/RECORDING_ID"
curl -H "Authorization: Bearer $TOKEN" "$BASE_URL/api/v1/recordings/RECORDING_ID/download"
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{}' "$BASE_URL/api/v1/recordings/RECORDING_ID/transcribe"
```

List results support `page` (default 1), `limit` (default 20, max 100), `search`,
`source`, `externalId`, `contactId`, `startDate`, `endDate`, `archiveState=active|archived|all`,
`isStarred=true|false`, and repeated `tags` parameters. Every requested tag must
match, ignoring case and surrounding whitespace. Use at most 50 tags of 64
characters. Set `sort=newest|oldest|longest|shortest` (default `newest`) or
`needsTranscription=true` to narrow the list. Keyword matching is literal and
case-insensitive. The default `archiveState` is `active`. `page` is capped
at 100000 and `search` at 200 characters. Date-only end bounds include the whole UTC
day. Company read scope makes the list cover the company archive. Otherwise,
results belong to the token creator. Download URLs expire after five minutes.

An explicit transcription request returns `202` with `data.jobId`,
`data.recordingId` and `data.state` set to `queued`. Poll recording detail
with backoff until `data.transcriptionStatus` is `completed` or `failed`.
The active or most recent job appears under `data.processing`. If a job
fails or enters `needs_review`, check `data.processingStatus` before retrying.

| Result | Client action |
| --- | --- |
| `retryAction: "resume_enrichment"` | When `transcriptRefreshPending` is true, use the correction refresh endpoint with `mode: "resume"`. Otherwise request transcription again. Both resume from the saved transcript. |
| `409 transcription_review_required` | Ask the owner to check the previous provider outcome. Only after explicit approval, repeat the request with `"acknowledgeProviderOutcome": true`. The provider may charge again. |
| `409 processing_review_required` | Contact the administrator. Acknowledgment cannot release a held reservation. Wait for the review to finish before requesting a retry. |
| `409 batch_approval_required` | Ask the owner to start or retry the batch in **Transcription**. |

For `empty_transcript` or `transcript_envelope_exceeded`, a previous transcript
can remain available while the new attempt needs review. Check the status
before treating text as a new result. To replace a completed transcript, first
confirm the cost and loss of edits with the owner. Include `reprocess: true` and
`replaceTranscriptEdits: {expectedRevision, expectedVersion}` in the transcription
request. This requires read and edit permissions in addition to transcription.

### Recording organization, corrections and sharing

The following paths are relative to `/api/v1/recordings/{id}`. All require
`recordings:read` and operate only on recordings owned by the signed-in user.
Organization and transcript editing also require `recordings:edit`.

- `POST /organize` accepts `isStarred`, `isArchived` or a replacement `tags`
  array paired with the original `expectedTags`. On conflict, preserve the draft
  and reload. A successful write returns the updated recording.
- `GET /editor` returns `revision`, `version` and `originalTexts` keyed by
  segment index. The first two fields also appear on recording detail as
  `transcriptRevision` and `transcriptVersion`. Use those values for editing.
  Search and transcript page cursors have a separate reader revision.
- `POST /transcript` takes `expectedRevision`, `expectedVersion`, optional
  `speakerNames` keyed by speaker ID (empty name removes an alias), and
  up to 100 `changes` within a 64 KiB JSON request. Each change uses a zero-based
  `index` and either `text` or `reset: true`. The response is the updated
  recording. Saving text marks affected AI output stale without queuing work.
- `POST /transcript/refresh` takes `expectedRevision` and `mode` set to
  `search`, `all` or `resume`. This may incur processing charges and requires
  `recordings:transcribe`.
- `POST /shares` takes a future ISO timestamp with timezone in `expiresAt`.
  `GET /shares` returns `shares` with IDs, URLs, expiration and status. Both
  require `recordings:share` and `recordings:download`. Anyone with an active
  link can access the shared recording. Treat URLs as secrets.
  `DELETE /shares/{shareId}` requires read and share permission and revokes
  that link. Public sharing is disabled in company mode.

### Reconcile processing status in batches

`POST /api/v1/recordings/status` accepts `{"recordingIds":["<Callery recording ID>"]}`
with up to 100 IDs per request. Use the IDs saved alongside your source's
external call IDs. The response contains one entry per distinct ID in request
order. It reports whether the recording was found, its current processing
status, `processingProgress.transcriptAvailable`,
`processingProgress.enrichmentState`, `summaryAvailable` and `deletionPending`.
A missing or inaccessible recording returns `found: false`. This
endpoint returns status only. Fetch recording detail to read the result.

Use this endpoint to reconcile outstanding work after a restart or missed event.
The key needs `recordings:read` or a current administrator's
`company:recordings:read` permission.

### Delete a completed recording

`DELETE /api/v1/recordings/{id}` requires an explicit `recordings:delete` grant on
a named API key or OAuth connection. The caller must own the recording.
Company archive mode also requires that account to be a current company
administrator. The server returns `202` and `state: "pending"` when permanent
deletion is queued. Callery's scheduler retries interrupted removal.
Reissue the same request to check progress. `200` with `state: "deleted"` means
there is no recording under that ID for the authenticated owner. While deletion is
pending the API blocks new audio download URLs and explicit transcription.
Previously generated Callery export archives can contain the recording until
their seven-day expiry. Remove the integration's own copies separately.

### Personal library and account endpoints

Paths below are relative to `/api/v1`. `GET /me` includes `company` to identify
company-managed settings. Account password changes, account closure and
credential management use the session-only browser pages above.

| Request | Permission and result |
| --- | --- |
| `GET /dashboard` | `recordings:read` returns `totalRecordings`, `newThisMonth`, `unknownCallers` and `avgDuration`. |
| `GET /files` | `recordings:read` browses active calls. Repeat `folder` for caller, year and month, in order. Pass `cursor` to continue. |
| `GET /providers` | `recordings:read` lists currently available providers, multipliers and limits. |
| `GET /contacts`, `GET /contacts/{id}` | `contacts:read` reads a personal contact or lists contacts with `search`, `skip` and `limit` (1–100). The list includes total count and sync status. |
| `POST /contacts/sync`, `POST /contacts/disconnect` | `contacts:sync` updates or disconnects a previously authorized Google Contacts connection. |
| `GET /preferences`, `POST /preferences` | `account:settings` reads effective settings or updates `firstName`, `lastName`, `phoneNumber`, `timezone` and nested preferences. |
| `GET /notifications` | `notifications:manage` lists messages, unread count and next cursor. Pass `cursor` for the next page. |
| `POST /notifications/read`, `POST /notifications/clear` | `notifications:manage` marks a message with `{id}` or all with `{"all":true}`. Clearing requires `{"confirm":true}`. |
| `GET /exports`, `POST /exports` | `archive:export`, `recordings:read` and `recordings:download` are all required. Send `{}` to start or `{jobId}` to retry. The receipt includes `success`, `jobId`, `emailAvailable` and optional `cached`. Poll GET for the current job and keep temporary archive links private. |

Preference writes use `notificationSettings.activityDigest` (`off`, `weekly`, `monthly`),
`storageSettings.deletionPolicy` (`never`, `3m`, `6m`, `1y`), and
`transcriptionSettings` (`autoTranscribe`, `defaultProvider`, `defaultModel`,
`longRecordingProvider`). Storage changes also require `recordings:delete`.
Processing changes require `recordings:transcribe`. Confirm the effect on
existing recordings and future charges before applying these changes.

### Receive signed recording events

Check `outboundWebhooks` in `GET /api/v1/capabilities`. Node.js and Docker
deployments support signed delivery through the ingestion scheduler. Cloudflare
Workers deployments use polling or batch status.

Callery sends events to your CRM. To set up delivery in **Settings → Integrations**,
choose or create an active token with **Manage recording webhooks** (`webhooks:manage`).
Under **Webhooks**, enter the CRM's public HTTPS receiver URL, select that token and
choose **Add webhook**. Save the one-time signing secret in the receiver's secret
store. Select **Send test** to send a signed synthetic event containing only
`id`, `type` (`webhook.test`) and `occurredAt`. Verify its signature and return
a 2xx response without looking up a recording.

For programmatic registration, use a key with `webhooks:manage` to call
`POST /api/v1/webhooks` with `{"url":"https://integration.example.com/callery"}`.
The response includes a `signingSecret` once. Keep it with the receiving
service's credentials. Each owner can register up to five public HTTPS
destinations on port 443. Each endpoint remains tied to its creating key.
Key rotation preserves the endpoint. Key expiry, revocation or account disablement
stops further sends. The registration applies to new events for that account.
Preserve the instance authentication secret when restoring a backup. If that secret
is replaced, recreate the endpoints to issue new signing secrets.

Recording events have `id`, `type`, `occurredAt`, `recordingId`, and `status`. Types
are `recording.processing_completed`, `recording.processing_failed` (including
`needs_review`), and `recording.deleted` after API, library or scheduled
retention deletion completes. Use a separate
read key to retrieve the available transcript or summary.

Verify `Callery-Webhook-Signature` against `v1=` followed by the hex HMAC-SHA256
of the literal `Callery-Webhook-Timestamp`, a period, and the raw request body.
Use the returned secret as text, check timestamp freshness in Unix seconds, and
compare signatures in constant time. Deduplicate on the event ID (also available
in `Callery-Webhook-Id`). Respond with a 2xx status once the event is saved.
Deliveries may repeat or arrive out of order. Fetch current state before applying
an event to the external call record.

List endpoints with `GET /api/v1/webhooks`. Inspect up to 50 deliveries ordered by latest attempt with
`GET /api/v1/webhooks/{id}/deliveries`. Requeue a retained delivery with
`POST /api/v1/webhooks/{id}/deliveries/{deliveryId}/replay`. Replays keep the
event ID, cumulative attempt count and last outcome. Replay starts a fresh retry schedule.
Delivery summaries are retained for 30 days. Connection errors,
408, 429, and 5xx responses retry with backoff. Remove an endpoint with
`DELETE /api/v1/webhooks/{id}`.

### Search recordings and read transcript pages

When a request names a person, resolve the contact before filtering by `contactId`.
The resolver requires personal `recordings:read`. It checks normalized names of
contacts linked to your recordings and tries prefix matches if there is no exact
match.

```sh
curl -G -H "Authorization: Bearer $TOKEN" \
  --data-urlencode 'name=Alex Rivera' \
  "$BASE_URL/api/v1/recordings/contacts/resolve"
```

The resolver returns `status` (`matched`, `ambiguous`, or `not_found`), `contacts`,
and `hasMore`. It returns up to five candidates with `contactId`, `name`, and
`lastRecordedAt`. Ask which person the user meant when the result is ambiguous.
Use a selected `contactId` on either list or semantic search requests.

Semantic search is an additive endpoint; the existing list `search` parameter
keeps its literal matching behavior. Search requires personal `recordings:read`
permission and excludes archived recordings by default. Company-wide semantic search is not
part of this release.

```sh
curl -X POST "$BASE_URL/api/v1/recordings/search" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"query":"we agreed to move the delivery date","page":1,"pageSize":10,"startDate":"2026-11-01","endDate":"2026-11-12"}'
```

The JSON body accepts `query` (1–2000 characters), `page` (1–100000, default 1),
`pageSize` (1–50, default 10), optional owned `contactId`, and optional
`startDate`/`endDate` as UTC dates (`YYYY-MM-DD`) or ISO UTC timestamps ending in
`Z`. A date-only end includes the entire UTC day. For a local calendar day,
convert the start and inclusive end to UTC timestamps. It also accepts `archiveState`, boolean
`isStarred`, and a `tags` array with the same all-tag matching rules as listing.
The start cannot be after the end. It returns
`recordings`, `page`, `pageSize`, `totalCount`, `hasMore`, `mode`, `coverage`, and
where applicable `resultLimit` and `fallbackReason`. Each recording has an app
`url`, summary, and `matches` with text, segment index, transcript revision,
available timestamps, and a link to that passage. The optional `offset` is a
zero-based UTF-16 text position within the matching segment. Indexed matches
include `sources` with each contributing `segmentIndex` and its UTF-16 range
`from` (inclusive) to `to` (exclusive). A literal match points to the matching
segment. A paraphrase points to the start of the passage. If a source falls
outside the returned context, request that segment with its `from` as `offset`.

To keep the same ranking while paging, send the first page's `mode` as
`expectedMode` on subsequent requests. A value of `fallback` keeps keyword
ordering even if vector search recovers. With `vector`, an interruption returns
HTTP 409 (`search_mode_changed`). Retry the page or restart at page one without
`expectedMode` to allow keyword fallback.

Search reuses Callery's transcript-passage and keyword retrieval. `coverage`
reports ready/pending/failed/total transcript indexing; unavailable vectors
produce explicit keyword fallback. The semantic result window is bounded. Search
reads existing recording indexes and transcripts. Keep contact identity, speaker
labels, and names mentioned in speech distinct when presenting evidence.

For context around a hit, send its `segmentIndex`, any available `offset`, and a
nonempty `transcriptRevision` as `revision`. The context endpoint requires personal `recordings:read` and
returns the corrected passage with up to three neighboring segments on each side
and a limit of 8,000 UTF-16 characters of transcript text. Each fragment includes
its source offsets and a Callery link. If `revision` no longer matches, the
endpoint returns `409 transcript_changed`. Search again before verifying the
passage.

```sh
curl -G -H "Authorization: Bearer $TOKEN" \
  --data-urlencode 'segmentIndex=42' --data-urlencode 'offset=180' \
  "$BASE_URL/api/v1/recordings/RECORDING_ID/transcript/context"
```

Use bounded transcript pages to read sequentially through a longer section.

```sh
curl -H "Authorization: Bearer $TOKEN" \
  "$BASE_URL/api/v1/recordings/RECORDING_ID/transcript?limit=50"
```

The response contains `recordingId`, app `url`, `revision`, `transcriptionStatus`,
`totalSegments`, `segments`, and `nextCursor`. Each segment entry includes
`segmentIndex`, source text offsets `from`/`to` (UTF-16, end exclusive), `text`,
`speakerId`, user-assigned `speakerLabel` when available, optional `start`/`end`,
and an app link. When Soniox or ElevenLabs supplies only plain text, Callery
saves a single untimed segment with `speakerId: "Unknown"`.
`limit` is 1–100 entries (default 50). Each page also caps text at 16,000
UTF-16 characters. Long segments can
be split across pages, so concatenate by the offsets rather than assuming an
entry is a complete segment.

Pass the returned `nextCursor` as `cursor`, URL-encoded, to continue. Stop when it
is `null`. A client may provide `revision` to require a particular transcript;
changes to text or speaker labels invalidate the revision. Stale cursors or revisions return `409 transcript_changed`. Restart paging from
the first page rather than joining text from different transcript versions.

Recording and transcript responses include `speakerNames` keyed by speaker ID
and `derivedContentStale` flags. Readers receive corrected transcript text;
original correction sources and editor identities remain private to the editor.
A summary awaiting refresh after a correction is returned as `null`. Assigned
speaker names are labels supplied by a user, not verified participant identity.
The same reader content is used by MCP and newly generated export archives.

### App links and private audio

Recording and evidence URLs open the Callery app. The browser may need to sign in
and must have access to the recording; the link does not grant public access.
Transcript links preserve a segment/time target when the revision still matches.
These are the normal links to display in a CRM or assistant result. They are not
permanent R2/S3 URLs and do not automatically create public shares.

If a trusted client needs audio bytes, explicitly use the separate download
permission and `/recordings/{id}/download`. Treat its short-lived signed URL as a
credential, keep it out of logs, and request a fresh one after expiry. Never send
the Callery bearer credential to object storage. AI chat uploads in this release
open `/upload`; native apps and CRMs upload actual bytes using the API above.

Responses use `{ "success": true, "data": ..., "requestId": ... }` or
`{ "success": false, "error": { "code": ..., "message": ... }, "requestId": ... }`.
The request ID is also returned in `X-Request-Id`. Authenticated responses are not
cached. Limits are 120 requests/minute per token, 600 per owner, 10 new uploads/minute
per token, and 10 simultaneously reserved uploads per owner, with a combined
reservation size capped at 5 GiB. Instance account access checks also apply.

## Self-hosting and operations

- Set the client base URL to the instance's configured `NEXT_PUBLIC_APP_URL`.
  Preserve existing OAuth and webhook destinations when configuring a client.
- Storage supports R2, MinIO, and S3-compatible backends with multipart create,
  list, complete, abort, head, get, and copy operations. `S3_PUBLIC_ENDPOINT` must
  be reachable by clients; internal and public endpoints can differ.
- Browser integrations need bucket CORS allowing their trusted origins, PUT,
  and required headers. Expose `ETag` when a browser reads it. Native/server clients
  do not need browser CORS. The bearer-only versioned API allows browser preflights
  without cookie credentials; never embed a long-lived account token in a public site.
- Run `pnpm db:init` during deployment. Required unique indexes are also checked
  lazily; API requests return `503 api_not_ready` if index setup fails.
- On Node and Docker, schedule `GET /api/cron/process-ingestion` every five
  minutes with the existing `CRON_SECRET` bearer header. Compose and Vercel
  schedules include it. Workers with background processing use native scheduling
  and Cloudflare Queues for recording recovery and upload maintenance. MongoDB
  retains pending work across application restarts.
- Proxy/platform body limits can be lower than 25 MiB. Set the effective simple
  upload limit accordingly and use direct uploads for larger files. The simple
  upload endpoint bypasses Next Proxy request-body cloning and buffers at most
  one storage part rather than the whole recording.
- Failed cleanup keeps its durable object references for retry. Successful upload
  sessions are kept for 30 days; settled accounting receipts compact after one day.
  Neither rotation nor API versioning changes existing browser/mobile contracts.
- Configure the bucket to abort incomplete multipart uploads through a lifecycle
  rule. This covers storage creation requests that succeed before a lost response
  prevents the application from receiving or persisting the upload ID.

## Verification

`pnpm test` includes schema, token, error-envelope, and DTO regression tests.
For concurrency and crash recovery, provide an isolated MongoDB service via
`VOSIFT_TEST_MONGODB_URI` and run `src/lib/integrations/ingestion.integration.test.ts`.
The test creates and drops a random database; it never changes deployment `.env`
files. `storage.integration.test.ts` additionally accepts an isolated S3-compatible
service through its `VOSIFT_TEST_STORAGE_*` process variables.

`http.integration.test.ts` exercises the actual Next route with
`VOSIFT_TEST_API_BASE_URL` and `VOSIFT_TEST_API_MONGODB_URI`. Start a separate app
process with that database first. Both targets must use loopback hosts, and the
database name must start with `callery_api_`. The test removes only its fixtures.
The browser test is `e2e/integration-settings.spec.ts`; `TEST_BASE_URL` may point
to an isolated preview with process-only configuration.

Run standalone packaging checks with dependencies installed inside that workspace.
A junction to another checkout makes Next copy an external dependency link, which
`prepare-standalone.mjs` correctly rejects. Such a preview can verify compilation
and browser behavior, but does not verify standalone packaging. Full storage
compatibility testing must run without `VOSIFT_TEST_STORAGE_PARTS_UNSUPPORTED`;
the explicit S3rver mode omits unsupported list-parts and abort operations.
