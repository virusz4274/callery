# Architecture

Callery is a Next.js 16 App Router application for ingesting, organizing, transcribing, searching, exporting, and sharing recorded conversations.

Each Next.js installation keeps authentication, recordings, APIs, and PWA behavior on its configured app origin. The public website is an independent static Astro package in `website/`, served at `https://getcallery.com` by Cloudflare Pages. [Self-hosting](setup-guide.md) · [Website deployment](website-deployment.md)

## Stack

- Frontend: Next.js 16, React 19, Tailwind CSS v4, HeroUI v3
- Marketing and phone guides: Astro 7 static HTML, Markdown content collections, structured data, and a separate build
- Auth: Better Auth backed by MongoDB, with shared client/server hooks
- Database: MongoDB
- Storage: private S3-compatible storage, including Cloudflare R2, AWS S3, and MinIO
- AI: Gemini or a compatible chat and embedding server
- Transcription: Soniox, ElevenLabs, Gemini, or a compatible Whisper API server
- Billing: Dodo hosted checkout and on-demand charges, a local postpaid usage ledger, and one-time Lifetime checkout
- Notifications: MongoDB-backed in-app notifications plus optional browser push
- Native Android developer preview built with Kotlin Multiplatform, Compose, Room and WorkManager

## High-Level Flow

```mermaid
graph TD
    User["User"] --> UI["Next.js UI"]
    UI --> SA["Server Actions"]
    UI --> API["Route Handlers"]
    UI --> R2PUT["Signed storage PUT or bounded upload route"]

    SA --> Mongo["MongoDB"]
    SA --> Gemini["Gemini or compatible text AI"]
    SA --> Dodo["Dodo Payments"]
    SA --> Providers["Transcription providers"]

    API --> Webhooks["Webhook handlers"]
    API --> Cron["Cron routes"]
    Android["Android app"] --> V1["Recording API /api/v1"]
    V1 --> Mongo

    R2PUT --> R2["S3-compatible storage"]
    Webhooks --> Mongo
    Cron --> Mongo
    V1 --> R2
    Android -->|Signed multipart uploads| R2
```

## Core Application Flows

### Authentication

- `getAuth()` initializes Better Auth lazily. Node reuses the pooled MongoDB connection. Workers scope the adapter to the event's database handle. Adapter transactions are disabled for standalone servers.
- Worker isolates remember successful index definitions and reuse OAuth resource initialization across adapters. A failed index creation remains eligible for retry. The index cache holds no database handles, sockets or pending promises.
- Better Auth resolves cookie and bearer sessions. Application ownership uses the stable `authSubject` identity.
- Public auth capabilities expose only three booleans without a database connection.
- Email signup checks registration policy, required system settings and the onboarding plan before looking up the address. Signup, verification resend and password recovery check the configured sender. Address-specific results remain private, including delivery failures. A successful request alone cannot establish inbox delivery.
- Google Contacts OAuth is a separate optional integration.
- Server actions and route handlers share identity resolution and reject disabled/deleted profiles.
- Verified bootstrap emails may create admin profiles; other admin access uses MongoDB role checks.

External clients use named API keys or Better Auth's OAuth provider. OAuth uses
PKCE, consent, short-lived access tokens, rotating refresh credentials, and
separate API/MCP resource audiences. A stable OAuth connection identity joins
permission, upload-session, and durable recovery checks; browser sessions remain
a separate principal. Revocation and account closure fence future integration
work. The remote `/mcp/v1` service calls the same authorized recording/search
services as `/api/v1`, rather than using browser cookies or exposing storage keys.
See [integration API](integration-api.md) and [MCP platform setup](mcp-platforms.md).

### Direct Uploads

The primary media path is direct to the configured S3-compatible storage:

1. The browser creates a session-authenticated durable multipart upload and reserves capacity.
2. Missing 8 MiB parts transfer directly to verified storage or through a bounded same-origin part route.
3. Completion verifies size and audio/container compatibility, publishes a finalized object and creates one recording with idempotent accounting.
4. The existing ingestion worker recovers interrupted finalization and abandoned-part cleanup.
5. Eligible ordinary uploads queue transcription; bulk imports retain their explicit approval hold.

The app-scoped queue keeps File references across navigation and account-scoped
session metadata in IndexedDB. It uses two active files and four global part
transfers, supports pause/cancel/reconnect, and requires reselecting the original
file after reload. The retained mobile and integration contracts share the same
underlying ingestion/accounting service.

### Transcription

Self-hosted deployments support four provider choices:

- Soniox
- ElevenLabs
- Gemini
- compatible Whisper API servers (`openai_compat`)

Important design points:

- upload and transcription are separate steps
- manual, automatic, and approved batch requests enter a persisted MongoDB queue
- a MongoDB coordinator defaults to two active recording jobs. [Processing capacity](admin-guide.md#processing-capacity) controls live admission within deployment ceilings
- the dispatcher admits one operation per recording, rotates among eligible accounts, and queues large batches in bounded groups
- asynchronous ASR releases its execution slot while awaiting a callback. The separate default limits are four outstanding requests globally, two per provider, and two per account
- Self-hosted installs use Soniox or ElevenLabs callbacks for recordings over 300 seconds when the provider webhook secret is configured. Other requests run within a claimed dispatcher attempt.
- webhook processing is idempotent through `transcription_webhook_events`, and attempt identities fence stale responses
- a provider response with usable text but no usable segments becomes one untimed segment. Empty results and results outside the accepted transcript limits go to review before replacing previous content or settling audio usage
- the dispatcher retains the exact recording and attempt under review while releasing shared execution and callback capacity for these unusable results. Confirmation of non-delivery releases the corresponding usage reservation. A retry requires a separate request
- weighted transcription usage is recorded once per accepted result. The original attempt identity survives callback replay and enrichment retries
- ingestion cron recovers interrupted work; uncertain provider outcomes require explicit review before retry
- callbacks save accepted transcripts before queueing enrichment. Uncertain attempts retain their per-recording review lock after releasing shared capacity

See [transcription batches](transcription-batches.md) for pause, retry, and enrichment recovery behavior.

### Search And Retrieval

The archive supports:

- standard listing and filtering
- contact-linked browsing
- transcript and summary review
- semantic search backed by embeddings from the configured text AI provider

Passage vectors and provider response receipts live in `recording_passages`.
The recording holds the active generation/revision and compact checkpoints.
Checkpointed enrichment indexes the complete transcript; only complete matching
profiles are published. Retrieval combines lexical and vector ranking, applies
owner/contact/date/archive constraints and rechecks live recording revisions.
MongoDB Vector Search requires a search-enabled deployment and the passage index;
the action exposes explicit keyword fallback and coverage otherwise.

Explicit saved-transcript rebuilds use `search_index` jobs in the same processing
pool, with job identities scoped to recording, profile and transcript revision.
Their `searchIndexWork` plan pins a separate operation generation and embedding
requests without modifying transcription receipts, summaries or audio usage.
Workers yield between saved responses after 20 new passage calls or their bounded
execution window, then continue the approved job. Known failures resume explicitly;
uncertain calls require outcome review. Keyword fallback paginates all matches;
semantic ranking discloses its 200-conversation candidate window.

Public sharing uses persisted, expiring, revocable full-recording grants. Shared
audio streams through an authorized range-capable route, so future requests honor
revocation without exposing a separately reusable storage URL.

### Exports

Exports are modeled as background jobs:

- `startExport()` reuses an eligible cached archive or creates an `export_jobs` record, with at most one fresh archive per account per 24 hours
- Node development uses `after(...)` to wake processing, and Node production uses `GET /api/cron/process-exports`
- the Workers launch profile wakes a dedicated export Workflow and uses scheduled recovery. Exports run separately from recording and maintenance queue consumers
- an atomic worker lease and heartbeat prevent competing workers from publishing checkpoints
- `retryExport()` can resume an eligible failed job within its two-generation-attempt limit, after verifying its source revision and saved parts
- generated parts stay in private S3-compatible storage for seven days after completion, with renewable 15-minute download URLs

Each archive part contains audio, JSON metadata, transcript text files, `README.txt`, and `viewer.html`.
The archive groups recordings toward a 500 MiB source-size target. An
individual recording can make a part larger. Node exports write ZIP files to
the operating system's temporary directory before upload. The Workers launch
profile streams ZIP64 to R2 in bounded multipart writes.

### Billing code

The application includes optional checkout, usage, and payment reconciliation
code. Self-hosted installations use administrative plan assignments, with billing
disabled.

Provider selection and admission use the same weight policy. Managed admission
rounds each recording up to 15-second blocks and multiplies the block count by
the configured whole-number weight. The receipt freezes the provider, model,
weight and quoted usage before submission.

The paid account ledger reserves included time and any potential overage together.
Delivery consumes the accepted period's remaining included time first. When jobs
overlap, only the excess already established by successful deliveries accrues.
The account revision check commits changes to outstanding usage, remaining holds
and finalized receipts together. A later failure can release a hold without
reversing a previous charge. Collection thresholds use outstanding usage alone.
The live collection query excludes soft-deleted accounts before limiting each
batch. Erased accounts follow a separate financial closeout path.

[API reference](api-reference.md#billing) · [Data model](data-model.md#financial-records) · [User guide](user-guide.md#weighted-transcription-minutes)

### Post-Response Work

- uploads, batch actions, and provider callbacks wake the transcription dispatcher after it has durable work. Node uses `after(...)` and ingestion cron, and the Workers launch profile uses Cloudflare Queues and native schedules
- support delivery persists an immutable payload before waking a leased worker. Scheduled recovery handles interruptions
- failed exports require an explicit eligible retry
- billing delivery and reconciliation retain persisted state and scheduled recovery

### Native Android developer preview

The [Android app](android-app.md) uses the same [recording API](integration-api.md)
as other authorized clients. Android handles browser sign-in, scoped file access,
WorkManager scheduling and playback. Shared Kotlin code manages the API, local
Room queue, transfer recovery and portable Compose components. The server owns
file validation, caller matching, storage policy and transcription.

## Repository Layout

```text
src/
  app/
    actions/            Server Actions
    api/                Auth, billing, cron, filesystem, mobile, support, webhook routes
    (app)/admin/        Admin pages inside the authenticated route group
  components/           UI and page components
  hooks/                Client-side hooks
  lib/
    db/                 Collections, types, indexes, init, query helpers
    export-processor/   Export packaging and lifecycle
    integrations/       API tokens, durable uploads, transcription queue and dispatcher
    transcription/      Batch approval, processing policy and enrichment recovery
    auth/               Better Auth configuration, server and client hooks
    billing/            Offer, usage, and payment policies
    billing-runtime/    Checkout, settlement, and ledger orchestration
  services/
    ai/                 Gemini and compatible text AI integration
    google/             Google Contacts sync and OAuth helpers
    transcription/      Provider abstraction and adapters
mobile/                 Independent Gradle build with shared and androidApp modules
docs/                   Maintained docs
scripts/                Operational helper scripts
```

## Security Boundaries

- Upload completion is protected with signed upload session tokens.
- The versioned integration API uses named, scoped API tokens; token management requires an instance session. Company archive scopes also require current company administrator access.
- Android uses scoped OAuth or a named API token. Separately signed sync tokens apply to the retained `/api/mobile` endpoints.
- Public share pages use signed, time-limited tokens.
- Checkout return URLs use the configured app origin.
- Provider webhooks require secrets or signature validation.
- Cron routes require `Authorization: Bearer <CRON_SECRET>`.
- Support submissions enforce origin checks, a honeypot field, and IP-based rate limiting.
- Next.js responses include security headers. A Content Security Policy is applied in production, either in enforced mode (`Content-Security-Policy`) or report-only mode (`Content-Security-Policy-Report-Only`) based on the `CSP_REPORT_ONLY` env flag. Vercel preview deployments automatically use report-only mode. The CSP directives and mode logic live in `src/lib/security-headers.ts`.

## Deployment Notes

- The build uses `output: 'standalone'`.
- Server Actions are configured with a `1mb` body limit; audio bytes use signed storage uploads or streaming route handlers.
- Production adds HSTS headers.
- Google login uses `/api/auth/callback/google`; separate Contacts authorization uses `/api/auth/google/callback`.
