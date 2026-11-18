# Setup Guide

Callery supports free AGPL-3.0 self-hosting and paid managed individual accounts from one codebase. Company archives are a separate self-host feature; organizations and seats are not part of the managed launch. Managed Lifetime access retains the billing and processing limits described in [billing](billing.md).
The Docker deployment uses Next.js standalone on Node. Set public settings
before building; `NEXT_PUBLIC_*` values are compiled into the browser bundle.
`.env.example` is the shared starting template for native self-hosting, Docker
Compose, and managed deployments. Copy it once and follow the profile comments.
Advanced billing acceptance flags and API upload limits are documented in the
[billing](billing.md) and [integration API](integration-api.md) guides.

Copy the template only for a new installation. Preserve an existing `.env`,
including its credentials, provider choices, and public URLs; update only the
settings you intend to change.

## Prerequisites

*   **Node.js**: v24.22.0, with **pnpm 12.14.0** (pinned in `package.json`). `.nvmrc` and Docker select the same Node release.
    Docker users need Docker Engine/Desktop with Compose v2.20 or later. Builds also fetch pinned Node/Go base images, package dependencies and the optional MinIO source. No host Go installation is required.
*   **MongoDB**: local, Docker (compose `selfhost` profile), or Atlas. The bundled
    and currently verified baseline is 8.0.34. Vector search additionally requires
    MongoDB Search support and the index described in [Search setup](#search-setup).
    The bundled `mongo:8` service has no `mongot` search process, so it provides
    regex keyword search. A separately configured self-managed search deployment
    can support vectors too; follow MongoDB's version and deployment requirements.
    Older external MongoDB versions are not certified by the current verification results.
*   **S3-compatible storage**: MinIO, Cloudflare R2, AWS S3, or similar.
*   **Transcription**: a Soniox, ElevenLabs, or Gemini key, or a local
    Whisper-compatible server (see below). Organizing and playing recordings
    do not require transcription.

Other integrations are optional for self-hosting. Managed paid billing has
additional required configuration and release checks described below.

## Quickstart (self-host without Docker)

Use your MongoDB server or Atlas cluster and an existing S3-compatible bucket
(such as Cloudflare R2). Set a database name in `MONGODB_URI`; `db:init` creates
the collections, indexes and initial settings, so you do not need to create the
database manually. MongoDB credentials must permit those operations.

```bash
# New installation only; skip this if .env already exists.
cp -n .env.example .env
# PowerShell: if (!(Test-Path .env)) { Copy-Item .env.example .env }
# Keep billing disabled. Set BETTER_AUTH_SECRET, ADMIN_EMAILS,
# MONGODB_URI and the four R2_* values. Follow the storage recipe in the template.
# Configure every REQUIRED IF field for the optional integrations you enable.
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm run db:init --dry-run
pnpm run db:init
pnpm run dev
```

Open `http://localhost:9000`. The template defaults to this app URL, R2's `auto`
region and path style off. It leaves storage endpoints and credentials blank
so you can supply your own backend. For an upload/playback-only test, disable
automatic transcription in Settings → Processing before uploading.

For a tunnel or deployed site, open the saved `NEXT_PUBLIC_APP_URL` instead.
It is the public browser origin used for authentication, callbacks, email and
share links; it is independent of the server's listening address. Keep the
public HTTPS origin even when Next.js listens on localhost. Register OAuth and
webhook URLs with that public origin, and preserve the Contacts callback override.

### What database initialization does

`pnpm db:init` adds missing ordinary indexes, installation plan templates and
one shared settings document. It preserves existing prices, allowances, Stripe
IDs, settings, published catalogs and customer records. Its output distinguishes
created records from preserved records and reports configuration differences.
The starter paid templates are Standard USD 10/month with 60 weighted minutes
and 2 GiB, Pro USD 20/month with 120 weighted minutes and 5 GiB, and Lifetime
USD 250 once with no recurring allowance. Free Trial, Internal and Custom
templates are also retained.
New Free Trial templates use a nonrenewing trial interval: 10 weighted minutes,
100 MiB, and one 30-day deadline. Internal uses an explicit unlimited
transcription policy instead of a disguised high numeric limit. Existing seed
differences are still reported and preserved.

Use `pnpm db:init --dry-run` to inspect missing records/indexes, preserved
differences, onboarding references and local catalog configuration without
writing to MongoDB or contacting Stripe. Missing bootstrap records are reported
as planned creation. Missing managed billing configuration is a setup warning;
structural conflicts, including duplicate settings or conflicting indexes,
produce a nonzero exit in either mode. Resolve those conflicts explicitly;
initialization never chooses or deletes one of several settings documents.
Explicit initialization rechecks and repairs missing indexes even when the
running process has already cached successful index setup. Unsafe TTL indexes
on user profiles or any existing `billing_*` collection are structural conflicts;
the conflict check preserves data and indexes for explicit operator review.

Fresh settings reference the active Free Trial plan and omit optional
transcription multiplier overrides. Self-hosted installations therefore use
their environment defaults until an administrator saves an override. Managed
signups require an active Free Trial default; self-hosted defaults must reference
an existing active plan. Existing users and entitlements are not reassigned.

Initialization does not seed Stripe IDs, paid ownership, prepaid balances,
credit grants, published financial terms or acceptance evidence. A managed
installation cannot sell a seeded plan until its real Stripe catalog has been
imported, reviewed and published in `/admin/plans`.

For native production, build first, then start on the intended listening port:

```bash
pnpm run build
pnpm run start --port 9000
```

The example keeps the native development port. `pnpm run start` without a port
argument listens on 3000; configure the public origin for the deployment before
building rather than deriving it from the internal port.

Run `corepack enable pnpm` once to use the package manager version pinned by this
repository, or prefix commands with `corepack pnpm` if another pnpm version is
installed globally.

## Quickstart (self-host with Docker Compose)

```bash
# New installation only; preserve an existing deployment's .env.
cp -n .env.example .env
# Apply the Docker Compose settings listed at the top of the template.
# Set BETTER_AUTH_SECRET, CRON_SECRET, ADMIN_EMAILS, and MinIO credentials.
# Configure a transcription backend if you want transcription.
docker compose --profile selfhost up --build -d   # app (port 3000) + MongoDB + MinIO
docker compose ps -a
```

Generate the auth secret with `openssl rand -base64 32`, or with Node:
`node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`.
The bundled MinIO bucket (`R2_BUCKET_NAME`) is auto-created on first start; external backends need the bucket pre-created. Compose
starts MongoDB, waits for it to be healthy, then runs the idempotent `db-init`
service to create indexes and seed missing plans. The app starts only after
initialization succeeds. `docker compose logs db-init app` shows startup errors.

The community MinIO project is archived. Its optional server and initialization client are now built from pinned upstream source, rather than floating `latest` images. Use maintained external S3-compatible storage for production when ongoing vendor support/security maintenance is required. See [storage image provenance and limitations](releases.md#storage-and-image-provenance). This change does not alter an existing external bucket or its credentials.

Open `http://localhost:3000`, sign up with your `ADMIN_EMAILS` address, and test
upload → playback → transcription → search → delete with a sample recording.
`GET /api/health` returns 200 when the app can reach MongoDB, or 503 otherwise;
it does not verify storage credentials or transcription providers. Ordinary
keyword search has a fallback for self-hosted MongoDB. Semantic vector search
still requires a search-enabled MongoDB deployment with the configured vector
search index. `db-init` creates ordinary indexes and seed data; it only prints
the Search/Vector Search definitions. Create those indexes separately below.

With external MongoDB/storage, retain those endpoints, run `pnpm run db:init`
against the external database, then use
`docker compose --profile scheduler up --build -d`. This runs the app and
scheduler without starting the bundled MongoDB/MinIO services. The native
`db:init` command requires the Node/pnpm prerequisites; all endpoints must also
be reachable from the app container.

The app and MongoDB run locally; hosted transcription and AI providers still
receive audio/text. Choose the local Whisper + Ollama recipe below when those
operations also need to stay on your infrastructure.

For access from another computer, replace both localhost URLs with the
browser-reachable app/storage addresses. Use HTTPS for a remote deployment
and PWA installation. `EMAIL_PROVIDER=none` skips email verification and cannot
send password resets; configure SMTP or Resend for those features.

When changing public settings, run the Compose command with `--build` again.
Runtime secrets are excluded from the Docker build context and supplied via
`env_file`. For a direct `docker build`, pass the corresponding public settings
using `--build-arg`; the Dockerfile defaults to billing disabled.

Compose binds published app/storage/console ports to `127.0.0.1` by default. For another deployment, use a distinct project name and unoccupied `APP_PORT` (default 3000), `MINIO_API_PORT` (9000), and `MINIO_CONSOLE_PORT` (9001). Keep the public HTTPS origin separate from these internal addresses. An external reverse proxy can reach the loopback ports; a proxy in another container needs a shared Docker network. Deliberate LAN/public binding uses `APP_BIND_ADDRESS` or `STORAGE_BIND_ADDRESS`; protect storage administration access. Existing servers must be preserved when choosing ports.

## Deployment profiles

| Concern | Self-host | Managed (SaaS) |
|---|---|---|
| Auth | Better Auth + MongoDB (email/password and optional Google) | Same |
| Billing | Off by default (set nothing, or `NEXT_PUBLIC_ENABLE_BILLING=false`) | `NEXT_PUBLIC_ENABLE_BILLING=true` + reviewed Stripe catalog and release prerequisites |
| Email (`EMAIL_PROVIDER`) | `smtp` / `resend` (`none` for private testing) | `smtp` / `resend` |
| Transcription | Your Soniox / ElevenLabs / Gemini key or compatible Whisper server | Approved Soniox / Gemini / ElevenLabs models, metered at 1× / 3× / 5× |
| Storage | Any S3-compatible backend | Same |
| Database | Your MongoDB (compose includes one) | Same (usually Atlas) |

Auth notes:

*   Better Auth stores users, linked accounts and sessions in MongoDB for both
    deployment types. Standalone MongoDB works with adapter transactions disabled.
*   Set a randomly generated `BETTER_AUTH_SECRET` of at least 32 characters.
    `ADMIN_EMAILS` grants admin access after verified authentication, including
    email-verification completion. Signup restrictions and disabled/deleted
    profiles are enforced on the server. Missing profiles are repaired idempotently.
*   Google sign-in is enabled when both Google OAuth credentials exist.
    `GET /api/auth/capabilities` reports login, verification and recovery availability
    without connecting to MongoDB or disclosing credentials.

### External API and MCP connections

The public website publishes the [integration API](integration-api.md) and
[AI assistant connection instructions](mcp-platforms.md). Each app instance exposes
its live contract at `/api/v1/openapi.json` and credential controls in
**Settings → Integrations**. New mobile and CRM clients use `/api/v1` with a named
API key or an OAuth access token for that API resource. AI clients use `/mcp/v1`; their OAuth
resource must match that full public URL. Do not change the saved public origin
to a server listening address while configuring either integration.

Callery's Better Auth provider owns `/api/auth/oauth2/*`, including authorization,
token, refresh/revocation, and registration operations. The issuer is the public
origin plus `/api/auth`; discovery is exposed at
`/.well-known/oauth-authorization-server/api/auth` (with a root discovery alias).
Protected-resource metadata is at
`/.well-known/oauth-protected-resource/api/v1` and
`/.well-known/oauth-protected-resource/mcp/v1`. Keep those routes and the MCP
endpoint reachable from the client's cloud service through the same trusted
HTTPS origin. OAuth sign-in/consent is separate from optional Google sign-in and
Contacts authorization.

Run `pnpm db:init` as part of deployment to establish the provider/integration
indexes; no replacement deployment environment file is needed. Preserve the auth
secret and persisted signing keys during upgrades. Use the client setup and
publication checklists in [AI assistant connections](mcp-platforms.md). Platform
account/device tests and public directory approval are not implied by a locally
reachable endpoint. For native clients, direct resumable storage uploads must be
advertised by capabilities; otherwise honor the bounded form-upload limit.

Billing notes:

*   Billing is **off unless** `NEXT_PUBLIC_ENABLE_BILLING=true`. When off,
    quotas don't enforce, Stripe is never called, and pricing/billing UI hides.
*   Managed billing requires a server-only `STRIPE_SECRET_KEY`, separate
    `STRIPE_WEBHOOK_SECRET` and `STRIPE_METER_WEBHOOK_SECRET` destinations, and
    a restricted `STRIPE_PORTAL_CONFIGURATION_ID`. The hosted payment-page flow
    does not require a browser publishable key.
*   Configure the three base prices and four physical-quantity meter prices,
    approved provider credentials/models, verified private storage and upload
    lifecycle rules, email delivery and
    authenticated reconciliation jobs. Set cycle-invoice finalization grace to
    72 hours. Import, review and publish the complete catalog; a successful seed
    or pasted Stripe ID alone does not enable purchases.
*   Included usage needs a valid paid plan and remaining allowance; overage and
    Lifetime usage need prepaid retail credit. There is no required provider-cost
    policy, profit target, expense-funding reserve or operator spending cap.
*   Live collection requires reviewed real Stripe sandbox payment/metering,
    accounting, processing-limit and storage/recovery acceptance. Follow the
    setup and automatic price-change procedures in [billing](billing.md).
*   Provider request limits, retry/concurrency limits and optional manual
    processing pause remain enforced. Monitor costs/alerts in provider dashboards;
    pricing and profitability are business decisions outside runtime billing.

The static website owns marketing, guides, developer documentation, changelog and
legal pages. Set the optional `NEXT_PUBLIC_MARKETING_URL` to that website's public
origin before building to enable external links and redirects for legacy
informational GET/HEAD routes. Without it, documentation links use the GitHub
guides, legacy `/developers` GET/HEAD requests redirect to the integration guide
on GitHub, and removed legal/changelog routes return 404.

The app's `/` always opens `/recordings` (preserving query parameters), with the
usual login flow for signed-out visitors. Its sitemap is empty, crawling is
disallowed, and all app page metadata requests no indexing. Pricing and support
remain part of the managed app when `NEXT_PUBLIC_ENABLE_BILLING=true`. When billing
is off or unset, pricing returns 404, and support links and `/support` lead to
[GitHub Issues](https://github.com/virusz4274/callery/issues), where users can review
existing issues or raise a new one. In that mode, `POST /api/support` returns 403 with `error`
and `supportUrl` without storing a message or sending email. Rebuild production
browser bundles after changing either public setting. There is no separate
deployment-mode setting.

## Storage recipes

The app speaks plain S3 (`R2_ENDPOINT`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`) plus three knobs:

*   `S3_REGION` (default `auto` — right for R2; MinIO/AWS want `us-east-1`-style).
*   `S3_FORCE_PATH_STYLE=true` for MinIO and most S3 clones
    (`http://host:9000/bucket/key`); R2/AWS use virtual-hosted style (`false`/unset).
*   `S3_PUBLIC_ENDPOINT` — the URL the **browser** uses for presigned playback.
    Set it whenever the browser reaches storage at a different address than the
    server (e.g. server: `http://minio:9000`, browser: `http://localhost:9000`).
    URLs are *signed* with this host; omit it when both use the same address.

**Bundled MinIO** (compose `selfhost` profile): included automatically —
`R2_ENDPOINT=http://minio:9000`, `S3_REGION=us-east-1`,
`S3_FORCE_PATH_STYLE=true`, `S3_PUBLIC_ENDPOINT=http://localhost:9000`
(see the Docker Compose recipe in `.env.example`); the bucket is created on first start.
MinIO root credentials come from environment variables at startup. If you rotate
them, recreate the affected containers and update clients using those credentials;
preserve the `minio-data` volume. See
[MinIO's configuration reference](https://github.com/minio/minio/blob/master/docs/config/README.md).

**External MinIO** (if you run it yourself outside compose):

Run your S3-compatible storage separately, listening on host port 9000, and
create the private `vosift` bucket using its administration tools. For a service
on the Docker host, use `R2_ENDPOINT=http://host.docker.internal:9000`,
`S3_REGION=us-east-1`, `S3_FORCE_PATH_STYLE=true`, and
`S3_PUBLIC_ENDPOINT=http://localhost:9000`. Compose adds the host gateway mapping
for Linux. On Linux, storage must listen on an address reachable from the Docker
bridge, rather than only 127.0.0.1. If storage is instead a container on the
app's Docker network, use its service name for `R2_ENDPOINT`.

Native development also uses port 9000. When storage runs on the same host,
choose an available storage port and update both endpoint URLs accordingly.

`S3_PUBLIC_ENDPOINT` must also be reachable by hosted transcription services
when they fetch audio by URL. For Soniox/ElevenLabs, localhost playback URLs
cannot be fetched by their servers; use a reachable HTTPS storage endpoint.
Gemini and local Whisper download audio through the app using `R2_ENDPOINT`;
browser playback uses `S3_PUBLIC_ENDPOINT`. Those hosts may differ.

**Cloudflare R2**: `R2_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com`,
`S3_REGION=auto`, path style off, no public endpoint.

**AWS S3**: the regional endpoint, your region, path style off, no public endpoint.

Keep the bucket private. Configure provider-side lifecycle rules to expire
`_staging/` objects and abort incomplete multipart uploads after 48 hours.
The bundled initializer creates the bucket but does not install these rules.
Ingestion cron separately expires application upload sessions after 24 hours.
Managed direct uploads also require verified signed-length enforcement; keep
the bounded upload path until that bucket passes the [billing acceptance checks](billing.md).

## Transcription providers

`TRANSCRIPTION_PROVIDER` sets the instance default (`soniox`); each user can
override it in Settings → Processing when company policy permits. Keys: `SONIOX_API_KEY`,
`ELEVENLABS_API_KEY` (+ optional `ELEVENLABS_MODEL_ID`, default `scribe_v2`),
the Gemini key with optional `GEMINI_MODEL_TRANSCRIPTION`
(default `gemini-3.8-flash`), or any Whisper-API server via `openai_compat`
(`TRANSCRIPTION_COMPAT_BASE_URL` + `TRANSCRIPTION_COMPAT_MODEL`).

Managed processing uses the approved model policy and canonical weights:
Soniox 1×, Gemini 3× and ElevenLabs 5×. Audio duration rounds up to 15 seconds
before weighting; the app allocates included usage locally and reports only
chargeable weighted blocks to Stripe. Self-hosted multiplier overrides cannot
change managed prices or weights, and compatible/local models are not managed
billing offers. See [billing](billing.md) for the exact approved models and units.

Self-hosted deployments retain configurable provider/model choices.
`TRANSCRIPTION_PRICING_JSON` supplies their multiplier defaults
(`{"soniox":1,"elevenlabs":5,"gemini":0.5,"openai_compat":0.1}`); an explicit
administrator override takes precedence. Fresh seeds omit those overrides, so
changing an environment default takes effect until an override is saved.
Billing-off deployments do not enqueue Stripe usage events.

Provider tiers: Soniox and ElevenLabs provide word timestamps and speaker
diarization. Set `GEMINI_MODEL_TRANSCRIPTION=gemini-3.5-transcribe` for Gemini's
dedicated speech-to-text model with native speaker labels and word timestamps.
The app uses verbatim mode with both features enabled, which limits recordings
to 30 minutes; Google describes speaker attribution for 3+ speakers as experimental.
For longer recordings, use `gemini-3.8-flash` (the blank-value default): its
prompted timestamps are best-effort and diarization is approximate. See Google's
[transcription guide](https://ai.google.dev/gemini-api/docs/transcribe).
`openai_compat` (Whisper-API servers) gives word
timestamps with no diarization — the fully self-hostable tier.

## Text AI (summaries, transliteration, embeddings)

`AI_PROVIDER` selects the backend: `gemini` (default, one
`GOOGLE_GENERATIVE_AI_API_KEY` serves transcription, summaries,
transliteration, and embeddings) or `openai_compat` (any OpenAI-API chat +
embeddings server: `OPENAI_COMPAT_BASE_URL` with `/v1`, `OPENAI_COMPAT_API_KEY`
if needed, `OPENAI_COMPAT_CHAT_MODEL`, `OPENAI_COMPAT_EMBEDDING_MODEL`).

All Gemini features have independent server-side model settings:

| Feature | Environment variable | Default when blank or unset |
| --- | --- | --- |
| Audio transcription | `GEMINI_MODEL_TRANSCRIPTION` | `gemini-3.8-flash` |
| Summary | `GEMINI_MODEL_SUMMARY` | `gemini-3.8-flash` |
| Transliteration | `GEMINI_MODEL_TRANSLITERATION` | `gemini-3.8-flash` |
| Embeddings / semantic search | `GEMINI_MODEL_EMBEDDING` | `gemini-embedding-001` |

For example, choose the dedicated transcription model and a separate text model:

```dotenv
GEMINI_MODEL_TRANSCRIPTION=gemini-3.5-transcribe
GEMINI_MODEL_SUMMARY=gemini-3.5-flash-lite
GEMINI_MODEL_TRANSLITERATION=gemini-3.5-flash-lite
GEMINI_MODEL_EMBEDDING=gemini-embedding-001
```

Summary and transliteration settings do not change the audio model. Restart the
app after editing `.env` (recreate the app container for Docker deployments).
Changing summary/transliteration models does not change the embedding dimensions.

Choose models available to your API key and check Google's
[deprecations guide](https://aistudio.google.com/docs/deprecations) for model-specific
access restrictions, retirement dates and automatic routing changes.
Changing the embedding model requires re-embedding recordings and matching the
Atlas vector index dimensions. The model settings do not expose Gemini's full
generation API: task prompts, response formats, and native transcription options
are defined in code.

Fully-local example: [Ollama](https://ollama.com) with a chat model plus an
embedding model covers summaries, transliteration, and embeddings; pair it
with a Whisper-API server (e.g. Speaches, faster-whisper-server) for
transcription and the whole pipeline runs offline. Base URLs must include the
version path (`http://localhost:11434/v1`, not the bare host).
These servers are operator-run (not bundled in compose); point the *_COMPAT_* variables at them.

In Docker, replace localhost with `host.docker.internal` for AI servers running
on the host, or use their service names on a shared Docker network. Both AI
servers must be reachable from the app container. They are not bundled here.

## Search setup

Ordinary recording and contact searches query MongoDB before pagination, within
the authenticated account. Recording text search covers transcript text,
summaries, contact names, numbers, filenames and tags; contacts search covers
names, numbers, companies and job titles. These searches work without Search
indexes. The recording page uses MongoDB regex queries; `/api/recordings` also
tries the optional full-text index before regex fallback.

AI search combines lexical matches with vectors from the complete saved
transcript, divided into overlapping passages. Each passage keeps its source
segment references and real timestamps when available. MongoDB Vector Search
is required for meaning-based retrieval. Atlas supplies it; self-managed search
requires a separate `mongot` deployment, which is not bundled in Compose.
Ordinary MongoDB continues to support explicitly labelled keyword results.

### Required passage vector index

Set up the embedding provider/model before processing recordings. The default
`gemini-embedding-001` profile uses 3072 dimensions. Set
`SEARCH_EMBEDDING_DIMENSIONS` explicitly for a custom Gemini or compatible model.
The document and query profiles must match: equal widths alone do not make
models compatible. Existing deployment configuration remains operator-owned.

In the application's MongoDB database, create a Vector Search index named
`recording_passages_vector_search` on `recording_passages`. Use this definition
for the default profile, replacing 3072 with your configured dimension:

```json
{
  "fields": [
    { "type": "vector", "path": "vector", "numDimensions": 3072, "similarity": "cosine" },
    { "type": "filter", "path": "owner" },
    { "type": "filter", "path": "profileId" },
    { "type": "filter", "path": "contactId" },
    { "type": "filter", "path": "recordedAt" },
    { "type": "filter", "path": "isArchived" },
    { "type": "filter", "path": "isStarred" },
    { "type": "filter", "path": "normalizedTags" },
    { "type": "filter", "path": "published" }
  ]
}
```

`pnpm db:init` creates ordinary indexes and prints the vector definition; it does
not provision Mongo Search. Wait until this search index is queryable. Passage
indexing runs as checkpointed enrichment after transcription. Saved vectors and
provider receipts are stored outside the recording document. Partial indexing
can resume without retranscribing audio; only complete generations are published.
Changing the embedding profile requires regenerating matching passage vectors
before those recordings become eligible for semantic matching.

For existing transcripts or an embedding-profile change, open **Recordings → AI
search → Index saved transcripts**. Apply contact/date filters if needed, select
**Index next … recordings**, and confirm **Start indexing**. Each approval queues
at most 100 eligible recordings. Repeat for the remaining library; already queued
or review-held jobs do not block later batches. The status panel shows the
workspace queue and reports provider outcomes requiring administrator review.

Reindexing calls only the configured embedding provider. It preserves audio,
transcript text, summaries, original transcription receipts and audio usage.
Provider charges can still apply. Jobs share the existing single-pipeline
dispatcher and ingestion cron, retain passage checkpoints, and resume known
failures without repeating saved responses. An unconfirmed provider call stops
for review rather than automatically being submitted again. No database migration
or deployment environment change is needed beyond the passage index/profile
configuration described above.

Keyword fallback paginates all matching recordings, including matches beyond 200.
Search by meaning ranks a bounded 200-conversation candidate window and labels
that limit; narrow contact/date filters for a larger library. Readiness checks
validate dimensions, cosine similarity and every required scope filter.

### Upgrade existing organization filters

For an archive with existing passage vectors, update the vector index definition
above to include `isStarred` and `normalizedTags`, and wait for it to become
queryable. Existing passage rows also need their current organization metadata.
Review a read-only preview against the intended deployment first:

```bash
pnpm recording:backfill-metadata --limit=1000
pnpm recording:backfill-metadata
```

Apply only after reviewing the aggregate counts:

```bash
pnpm recording:backfill-metadata --apply --batch-size=100
```

The command is a dry run unless `--apply` is present. It reads the saved
deployment configuration without overriding environment values and never edits
environment files. It updates only existing passage metadata for each recording's
live owner and generation, rechecks concurrent organization changes, and never
changes original tag spelling, transcript content, vectors, receipts or publication
state. It makes no AI requests and does not consume processing usage. Repeating
the command is safe; `failed` or `skippedChanged` counts call for another dry run
after resolving connectivity or concurrent changes. Output contains counts only.
Use `--help` for bounded batches, a recording limit or explicit ID-based resume.

Without the updated index, semantic search reports keyword fallback. Without the
metadata backfill, preexisting vectors can be absent from star/tag filtered
semantic results. Keyword retrieval and newly indexed recordings remain available.

### Optional full-text index

The API's fuzzy full-text search uses a separate **Search** index named
**`recordings_text_search`**, on the same collection. It is optional for AI
vector search and is not needed for ordinary recording-page or contact search.
Its definition is:

```json
{
  "mappings": {
    "dynamic": false,
    "fields": {
      "authSubject": { "type": "string" },
      "summary": { "type": "string" },
      "contactName": { "type": "string" },
      "fileName": { "type": "string" },
      "standardizedDisplayName": { "type": "string" },
      "tags": { "type": "string" },
      "fullTranscript": {
        "type": "document",
        "fields": { "text": { "type": "string" } }
      }
    }
  }
}
```

Phone-number queries use the API's regex path because `phoneNumber` is not in
this full-text mapping.

### Verify readiness and stored embeddings

**Admin → Dashboard → Semantic search** checks the index readiness and configured
width without making a paid provider request. `/api/health` remains a database
connectivity check. In `mongosh`, inspect the application's database:

```javascript
db.recording_passages.aggregate([
  { $listSearchIndexes: { name: "recording_passages_vector_search" } }
]).toArray()

db.recording_passages.aggregate([
  { $match: { published: true, "vector.0": { $exists: true } } },
  { $group: { _id: { profile: "$profileId", dimensions: { $size: "$vector" } }, passages: { $sum: 1 } } }
]).toArray()
```

Then test a paraphrase of a detail inside a completed recording, including a
detail omitted from its summary. Verify its excerpt, timestamp, contact/date
filters and the search coverage display. Index readiness alone does not measure
retrieval quality. Query/provider failures and unavailable indexes explicitly
report keyword mode; no relevance percentage or exhaustive semantic total is
claimed.

Browser uploads use 8 MiB parts. A deployment using the proxied-part fallback
must accept requests of that size; verified direct storage transfers avoid that
app-body requirement. Bucket CORS for direct uploads must allow the app origin,
PUT and required headers, and expose `ETag`. Upload sessions expire after 24 hours
and use the existing ingestion cron for finalization and abandoned-part cleanup.

## Configuration boundaries

`src/lib/config.ts` owns lazy server defaults and validation. Existing `env.ts`
imports delegate to it; `public-env.ts` contains only explicit browser-safe
settings. Optional integrations are validated when used, so a self-hosted
installation without Stripe or SMTP does not need their credentials to build or
read recordings. Public settings remain compiled at build time; configuration
cleanup does not change saved deployment values or the public HTTPS origin.

## Operations

MongoDB data persists in the `mongo-data` volume. Recordings persist in the
`minio-data` volume (bundled MinIO) or your external object-storage bucket
if `R2_ENDPOINT` points elsewhere. Back up the database and whichever
storage you use.
`docker compose down` keeps named volumes; `down -v` deletes them.

Transcription uses a persisted MongoDB queue. Next.js `after()` wakes processing and ingestion cron recovers interrupted work. Uncertain provider outcomes require review before retry to avoid duplicate charges. One recording pipeline runs at a time across the instance, including cloud work awaiting callbacks; measure capacity before expanding the managed service. See [transcription batches](transcription-batches.md).

Scheduled exports, billing retries, retention and activity digests use the protected
routes documented in [Cron Jobs](cron-jobs.md). Compose includes the scheduler
under the `selfhost` or `scheduler` profile; set `CRON_SECRET` before starting it.

Next.js builds generate and verify the Serwist service worker. The experimental
vinext/Cloudflare build is separate and is not required for self-hosting.

Before switching embedding models/providers, plan to regenerate all stored
summary embeddings with that same model and update the vector index width as
needed. See [Search setup](#search-setup) for index creation and verification.

## Email

Better Auth sends verification and password-reset mail via `EMAIL_PROVIDER`:

*   `resend` — Resend API delivery. Needs `RESEND_API_KEY` + `EMAIL_FROM`.
*   `smtp` — your own relay (`SMTP_HOST` + `EMAIL_FROM`, optional port/secure/user/pass).
*   `none` — testing only: accounts verify automatically and recovery is unavailable.

Configure SMTP or Resend for deployed verification and recovery. Signup without
a session shows a check-email confirmation; duplicate signup responses stay generic.
Verification returns to login with the sanitized destination preserved.
Password resets revoke existing sessions. Password controls appear only for linked
credential accounts; Google-only accounts have no current password to change.
Deliverability (SPF/DKIM/domain warmup) is the operator's job.

## Google login and Contacts

Create one OAuth **Web application** client and set `NEXT_PUBLIC_GOOGLE_CLIENT_ID`
and server-only `GOOGLE_CLIENT_SECRET`. Register both exact callbacks on that client:

| Flow | Native development callback |
|---|---|
| Login/signup | `http://localhost:9000/api/auth/callback/google` |
| Contacts connection | `http://localhost:9000/api/auth/google/callback` |

Use your HTTPS app origin for deployments (Compose defaults to localhost:3000).
`NEXT_PUBLIC_GOOGLE_REDIRECT_URI` overrides only the Contacts callback. Enable
the People API, configure the consent screen and add test users when required.
Login requests identity permissions only; users connect Contacts separately in
Settings to authorize `contacts.readonly`. Login does not start Contacts sync.
Partial credentials produce an error naming the missing variable without its value.
Each request's redirect URI must exactly match its registered callback; see
[Google OAuth guidance](https://developers.google.com/identity/protocols/oauth2/web-server).

## Optional integrations

All of these can be absent — the app stays fully usable:

*   **Google Contacts sync** — configure `NEXT_PUBLIC_GOOGLE_CLIENT_ID`,
    `GOOGLE_CLIENT_SECRET`, and `GOOGLE_TOKEN_ENCRYPTION_KEY` together in the
    template's Google section. `GOOGLE_TOKEN_ENCRYPTION_KEY_VERSION` defaults
    to `v1`. The callback is `${NEXT_PUBLIC_APP_URL}/api/auth/google/callback`
    unless `NEXT_PUBLIC_GOOGLE_REDIRECT_URI` is set; register the exact callback
    URL in your Google OAuth client. Keep the encryption key stable or reconnect
    Google accounts after replacing it. Authorization requires both OAuth
    credentials. Recordings can still be uploaded, searched, and played without
    synced contacts. The Gemini API key is separate from this integration.
*   **AI features** (summaries, transliteration, embeddings) — need
    `GOOGLE_GENERATIVE_AI_API_KEY` or an `openai_compat` server (see Text AI
    above). Without either, transcripts save without AI extras.
*   **Sentry** — set `SENTRY_DSN` for server errors and `NEXT_PUBLIC_SENTRY_DSN`
    for browser errors. Optional build-time source-map uploads require all three
    of `SENTRY_ORG`, `SENTRY_PROJECT`, and `SENTRY_AUTH_TOKEN`. See the template's
    Sentry section. Native builds can read those build-time credentials; the stock
    Docker/Compose build forwards only public build arguments, so runtime
    `env_file` credentials do not enable source-map uploads. With both DSNs absent,
    error reporting is disabled.

## Scripts

*   `pnpm run dev`: Start dev server (port 9000).
*   `pnpm run build`: Production build (runs the PWA check after).
*   `pnpm run start`: Start the built production server (port 3000 by default).
*   `pnpm run lint`: Run ESLint.
*   `pnpm run typecheck`: Generate Next.js route types, then run the TypeScript compiler check.
*   `pnpm run db:init`: Create ordinary indexes, seed plans/settings, and print
    Search index definitions; exits nonzero on failure. Does not create Search indexes.
*   `pnpm run db:init --dry-run`: Report planned initialization, preserved
    differences and local setup warnings without database writes or Stripe calls.
*   `pnpm acceptance:selfhost` / `pnpm acceptance:managed`: Run Docker acceptance
    against disposable loopback services and a temporary source copy. Managed
    acceptance verifies that fresh seeds cannot sell unpublished offers; its
    blank provider keys and isolated network deliberately prevent real Stripe
    or paid provider calls. It does not certify live payment money movements.

`pnpm check` runs typechecking, lint, tests, dependency checks, and the security
audit. MongoDB integration tests are opt-in: set `VOSIFT_TEST_MONGODB_URI` to a
reachable test MongoDB before running it. Each integration suite creates and
drops a randomly named database; it does not use the application database.
Without that variable, the integration suites are reported as skipped.
Browser tests read the saved `.env` public origin unless `TEST_BASE_URL` overrides
their target. Use a separate fixture deployment for tests that write data;
changing only `TEST_BASE_URL` does not isolate the application's database or providers.

Current verification results and outstanding dependency-audit findings are
recorded in the [dependency review](dependency-review.md#verification--2026-11-03).

The historical auth-unification validation on 2026-10-06 used `pnpm run check` (112 application
tests, including isolated standalone MongoDB auth/cleanup tests, and five dependency
tests), production builds with billing off/on, and eight Playwright browser tests.
Browser upload/transcription checks used local storage and AI fixtures. Verification
and recovery used captured email fixtures. Google credentials were saved during
verification and preserved untouched. Live Google login succeeded, preserved the
requested destination, and left Contacts disconnected; the registered callbacks
were verified on the same web client. Live Contacts sync was skipped at the user's
request; no Contacts permission was granted or contacts imported. Callback, scope
and redirect separation was also checked with fixtures.
Docker container startup and live SMTP/Resend delivery were not exercised.
