# Callery managed hosting

Operator runbook for Callery's paid service. Use the [self-hosting guide](setup-guide.md) for the shared setup procedures and apply the production profile and billing steps below. Set the managed flag before initializing the new database so it seeds **Free Trial** as the onboarding default. Managed plans serve individual accounts.

| Component | Production destination |
| --- | --- |
| Static Astro website | `https://getcallery.com` on Cloudflare Pages project `callery-website` |
| App, sign-in, uploads, APIs, billing, and support | `https://app.getcallery.com` |
| Dodo Test Mode app | A separately provisioned HTTPS origin with its own database, bucket, provider keys, and scheduler |

Use Node/Next.js, natively or in Docker, for the supported launch path. The Vinext Worker profile is experimental and requires the checks in [Workers deployment](#workers-deployment). Keep the marketing website in `coming-soon` and use restricted access for the app while setting up production. Arrange any ingress restriction to allow the configured payment and processing callbacks through to their app-level signature checks.

## Provision the app and its services

1. Check out the release source in a dedicated deployment directory. Use the Node version in [`.nvmrc`](../.nvmrc), the pnpm version in [`package.json`](../package.json), and `pnpm install --frozen-lockfile`. Keep settings and credentials scoped to this deployment. [Environment reference](../.env.example)
2. Create an empty MongoDB deployment and an app database user with read/write access to the intended database. For Atlas, allow the app's egress and the host running initialization, and use a TLS connection string with the database name in its path. Configure backups and retain the credentials in the deployment's secret store. [Connect to Atlas](https://www.mongodb.com/docs/atlas/connect-to-database-deployment/)
3. Run the two commands below from the operator checkout with the new `MONGODB_URI` supplied securely to the process. The first reports initialization changes. The second creates collections, ordinary indexes, and missing installation plans and system settings. Create the separate MongoDB Search indexes from the self-host guide if offering semantic search or fuzzy API search. The fresh managed default plan is **Free Trial**. Paid installation templates do not publish commercial offers.
4. Create a private Cloudflare R2 bucket and an Object Read & Write S3 token scoped to that bucket. Store its S3 API endpoint, access key ID, secret, and bucket name as `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `R2_BUCKET_NAME`. For R2 use `S3_REGION=auto`, leave path-style addressing disabled and leave `S3_PUBLIC_ENDPOINT` unset. Configure the self-hosting guide's bucket CORS policy with exactly `https://app.getcallery.com` as the allowed origin. Test uploads, signed playback and downloads, and rejection of unsigned reads. Set an incomplete multipart expiration policy and include the bucket in the backup and restore rehearsal. [R2 S3 setup](https://developers.cloudflare.com/r2/get-started/s3/) · [R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/)
5. Generate stable independent values for `BETTER_AUTH_SECRET` and `CRON_SECRET`. Set `ADMIN_EMAILS` to the intended administrator's address before signup. Configure `EMAIL_PROVIDER=resend`, `EMAIL_FROM`, and `RESEND_API_KEY` using a verified sending domain and a sending-access key. Node also supports working SMTP. Managed billing requires email. Verify signup, email delivery, admin promotion after verification, and password reset. A fresh database allows signup, so create the first administrator while ingress is restricted. Use **Admin → Settings → Allow new signups** to close enrollment during setup if needed. [Resend domain verification](https://resend.com/docs/dashboard/domains/introduction) · [Resend sending-access keys](https://resend.com/changelog/new-api-key-permissions)
6. Configure the transcription providers that the service will offer. Set `TRANSCRIPTION_PROVIDER` to choose a configured default. The managed catalog pins Soniox `stt-async-v6`, Gemini `gemini-3.5-transcribe`, and ElevenLabs `scribe_v3` together with their usage weights and limits. Changing a managed speech-to-text model requires a catalog update. Generate `SONIOX_WEBHOOK_SECRET` for Soniox callbacks to `/api/webhooks/soniox`. For ElevenLabs, register `https://app.getcallery.com/api/webhooks/elevenlabs`, set `ELEVENLABS_WEBHOOK_SECRET` to its signing secret, and set `ELEVENLABS_WEBHOOK_ID` to target that endpoint specifically. Verify provider access and queue throughput using synthetic audio before offering paid processing. [Managed models and limits](../src/lib/billing/catalog.ts) · [Soniox model lifecycle](https://docs.soniox.com/stt/models) · [ElevenLabs webhook setup](https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/batch/webhooks)

   Supply `SONIOX_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, or `ELEVENLABS_API_KEY` for the enabled transcription providers. Managed processing needs a configured text AI backend even when transcription uses Soniox or ElevenLabs. With Gemini, use `GOOGLE_GENERATIVE_AI_API_KEY` and choose the summary, transliteration, and embedding models through their independent environment settings. [Text AI settings](setup-guide.md#text-ai-summaries-transliteration-embeddings)
7. Configure optional features from the self-hosting guide as needed. For Google sign-in and Contacts use the app origin for `/api/auth/callback/google` and `/api/auth/google/callback`; give Contacts its own stable `GOOGLE_TOKEN_ENCRYPTION_KEY`. Confirm AI embeddings match the vector index dimensions, and test search, push, and any external client connection that will be offered.

```sh
NEXT_PUBLIC_ENABLE_BILLING=true pnpm db:init --dry-run
NEXT_PUBLIC_ENABLE_BILLING=true pnpm db:init
```

### Node deployment

Set these public values for both build and runtime. Apply them through the Node host or Compose build settings, along with the public values of any enabled integrations.

```dotenv
NEXT_PUBLIC_APP_URL=https://app.getcallery.com
NEXT_PUBLIC_MARKETING_URL=https://getcallery.com
NEXT_PUBLIC_ENABLE_BILLING=true
```

Build the native standalone app as in the self-hosting guide from a clean build directory with public values in its build process. Next.js can copy loaded dotenv files into standalone output, so supply credentials through the app's runtime service configuration. For Docker, supply the managed public values and runtime settings in the dedicated Compose deployment's private `.env` file. After initializing the external database and creating the bucket, run `docker compose --profile scheduler up --build -d`. Terminate HTTPS at the app's reverse proxy, permit the request body sizes needed for uploads, and keep the same public app origin even if the service listens on loopback.

Configure the [scheduled endpoints](cron-jobs.md) with the same `CRON_SECRET` as the app. Compose's scheduler calls the app internally. For a separate scheduler use the canonical app HTTPS origin and `Authorization: Bearer <CRON_SECRET>`. Check `GET /api/health`, then verify the scheduled jobs return successfully and recover known interrupted work. The health endpoint checks MongoDB connectivity. Exercise storage, email, and each provider separately.

Managed direct uploads start disabled. Before setting `BILLING_STORAGE_LENGTH_VERIFIED=true`, verify with synthetic data against the intended backend that correctly sized signed PUTs and multipart parts succeed while undersized and oversized bodies fail without persisting an object or part. Check completion, retry and cleanup against the same configuration. Until then, allow the app's 8 MiB browser upload parts through the reverse proxy and check the bounded form upload advertised at `/api/v1/capabilities` for external clients. [Upload contract](integration-api.md) · [Signed-length guard](../src/lib/integrations/upload-policy.ts)

Verify that the managed app's support and sales mailboxes accept mail. The current site profile supplies `support@callery.com` and `sales@callery.com`. Set `SUPPORT_EMAIL` to override the support form's delivery inbox. Confirm actual delivery from the support form and verify the public addresses in the site profile before launch. [Site profile](../src/lib/site-profile.ts) · [Support delivery routing](../src/lib/support-message-delivery.ts)

## Processing capacity

The managed service shares a MongoDB dispatcher across accounts. Self-hosted
installations with independent databases and provider accounts have their own
queue and provider capacity. Use **Admin → Settings → Processing capacity** to
adjust actual concurrency on a running instance. See the
[admin guide](admin-guide.md#processing-capacity) for the default values and the
advanced provider wait limits.

Managed Soniox submissions use webhooks for all supported recording lengths.
The Worker releases its active processing slot after Soniox accepts the request.
The provider wait reservation stays in place until the result arrives or an
operator resolves an uncertain outcome. A completed result can then use an
active slot for summaries and other enrichment.

The deployment sets the validated Admin ceilings. The variables are optional
and apply to both self-hosted and managed installations.

| Setting | Allowed values | Self-hosted default | Managed default |
| --- | --- | --- | --- |
| `CALLERY_MAX_ACTIVE_JOBS` | 1–64 | 4 | 16 |
| `CALLERY_MAX_PROVIDER_JOBS` | 1–128 | 8 | 64 |

`CALLERY_MAX_PROVIDER_JOBS` sets the ceiling for each of the three provider
wait limits. To apply a ceiling, restart Node with the runtime setting or
rebuild and redeploy Workers with the build setting. Fresh installations with
the default ceilings start at two active jobs. Existing Admin values carry
forward, clamped for new work when a ceiling is lowered. Verify the configured
provider's quotas and test with synthetic recordings before increasing active
or provider capacity.

## Set up and verify Dodo Payments

1. Prepare the Dodo business and Callery brand. Complete provider verification for Live Mode. In each mode, create an API key under **Developer → API Keys** with access to the required payment operations. Record the business and brand IDs from the configured account and product. Create an enabled webhook at the app origin's `/api/billing/webhooks/dodo` and record its signing secret. Subscribe to payment, subscription, refund, and dispute events used by the app. The Test Mode preflight checks at least `payment.succeeded`, `payment.failed`, `subscription.active`, `subscription.cancelled`, `subscription.expired`, and `refund.succeeded` when event filters are in use. [Dodo account verification](https://docs.dodopayments.com/miscellaneous/verification-process) · [Brands](https://docs.dodopayments.com/features/multi-brands) · [API setup](https://docs.dodopayments.com/developer-resources/integration-guide) · [Webhooks](https://docs.dodopayments.com/developer-resources/webhooks) · [Webhook events](https://docs.dodopayments.com/developer-resources/webhooks/intents/webhook-events-guide)
2. Supply `DODO_PAYMENTS_API_KEY`, `DODO_PAYMENTS_WEBHOOK_KEY`, `DODO_PAYMENTS_BUSINESS_ID`, and `DODO_PAYMENTS_BRAND_ID` to the app runtime. Start with an isolated HTTPS Test Mode app and `DODO_PAYMENTS_LIVE_ENABLED=false`. For the production app, use the verified live credentials with `DODO_PAYMENTS_LIVE_ENABLED=true` and `DODO_PAYMENTS_LIVE_COLLECTION_ENABLED=false`. A production app may initially run without a Dodo connection while the core app is being verified. Connect Dodo before publishing offers.
3. Create a distinct tax-exclusive USD monthly recurring product at the published base price for each postpaid recurring offer. Use zero trial days and omit add-ons, Dodo meters, credits and localized pricing. Create the one-time Lifetime ownership product and a distinct tax-exclusive USD monthly recurring product with a zero base for its saved card authorization. Callery uses Dodo's on-demand checkout for the monthly products. [Dodo postpaid setup](billing.md#dodo-postpaid-setup-and-acceptance)
4. In `/admin/plans`, open **Dodo test catalog** or **Dodo live catalog**. Use the sample under **Offer terms and product bindings**. Set `postpaid: true` and enter the product IDs, base prices in cents, included storage in bytes, weighted seconds and both decimal usage rates. For Lifetime, keep the one-time product in the primary binding, enter the zero-base product as `lifetimeUsageProductId` and set both allowances to zero. Review and publish while live collection is paused.
5. Schedule usage collection every minute and payment reconciliation every five minutes. In isolated hosted Dodo Test Mode, verify the initial base payment, a USD 5 threshold collection and the combined base and residual renewal payment on the same authorization. Verify signed webhook delivery, exact local settlement, cancellation, payment recovery, Lifetime usage authorization and provider isolation. Review that hosted checkout draws no Dodo wallet credit. If enabling the Dodo customer portal, keep Dodo-side cancellation and plan changes disabled so Callery controls the paid boundary and final usage settlement. `pnpm acceptance:managed` exercises catalog publication, the upfront base payment, signed postpaid settlement, combined renewal, cancellation, replacement checkout, and Lifetime setup with a synthetic provider. [Scheduled jobs](cron-jobs.md) · [Hosted recurring proof](billing.md#hosted-recurring-proof) · [Dodo portal controls](https://docs.dodopayments.com/features/customer-portal)
6. Record the **live** catalog publication ID and its precise offer-version-to-product bindings. In **Admin → Audit**, the catalog publication log's details include its `publicationId` (look for `purpose: local_offer_publication`). Read the matching `_id` document in `billing_offer_publications` using read-only operations on the production database. Verify its scope and copy its `bindings` into the private launch record. [Catalog implementation](../src/lib/billing/offer-catalog.ts)
7. Prepare the private `dodo_postpaid` launch record for the exact live origin, business, brand and publication. Include the completed hosted checks, evidence reference, review time and expiry. If offering Lifetime, include the distinct authorization product ID in `features.lifetimeUsageProductId`. Supply the record as `DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON` through the secret store. Enable `DODO_PAYMENTS_LIVE_COLLECTION_ENABLED=true` after review, then verify that authenticated `/api/cron/process-usage` reports `provider.collectionStatus` as `ready` and that the app shows the reviewed terms. [Dodo live readiness](billing.md#live-dodo-readiness)

## Workers deployment

The production wrapper selects Worker `callery` and custom domain `app.getcallery.com` with the public settings in [`deployment/production.json`](../deployment/production.json). Use an isolated checkout without `.env` or `.dev.vars` files.

Set `CALLERY_WORKER_BACKGROUND=true` before the build to enable Cloudflare's recording and maintenance queues, native scheduler, and export Workflow. In billing mode the scheduler queues postpaid usage collection every minute. Follow the [Workers launch profile](cloudflare-workers.md#workers-launch-profile) to provision the queues and media bucket. Use **Processing capacity** in Admin for day-to-day concurrency changes.

The Worker connects directly to MongoDB through the MongoDB driver. Store the Atlas driver URI, including `/callery` as its database path, in the Worker's `MONGODB_URI` secret. Cloudflare Hyperdrive supports PostgreSQL and MySQL. MongoDB is outside its supported databases. [Hyperdrive database support](https://developers.cloudflare.com/hyperdrive/reference/supported-databases-and-features/)

Atlas Free clusters use the project's public IP access list and do not support private endpoints. Workers' outbound TCP addresses are outside Cloudflare's published proxy IP ranges. Configure Atlas access for the chosen runtime and verify `GET /api/health` on the deployed Worker before relying on it. A successful `db:init` from your computer only verifies that computer's connection. If your Atlas network policy cannot accommodate Worker egress, use the supported Node deployment with an allowlisted outbound IP. [Atlas IP access list](https://www.mongodb.com/docs/atlas/security/ip-access-list/) · [Atlas private endpoints](https://www.mongodb.com/docs/atlas/security-private-endpoint/) · [Cloudflare TCP connections](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/)

- Supply the base runtime secret bindings declared in [`cloudflare.config.ts`](../cloudflare.config.ts), including MongoDB, Better Auth, storage, Resend, and cron. The profile fixes `EMAIL_PROVIDER=resend`. Run `db:init` from the operator checkout before deploying the app.
- The [Workers launch profile](cloudflare-workers.md#workers-launch-profile) declares administrator, Soniox, and Gemini secret bindings and supports optional ElevenLabs bindings. Pass the transcription provider and optional Gemini text or embedding model settings to the build. Declare any additional integrations in the production `env` object of `cloudflare.config.ts`. Pass public client settings, including the Google client ID and VAPID public key if enabled, to the build and declare their matching runtime values. Keep credentials such as `GOOGLE_CLIENT_SECRET`, `GOOGLE_TOKEN_ENCRYPTION_KEY`, and `VAPID_PRIVATE_KEY` in the provider store with `bindings.secret()` declarations.
- Select live Dodo connection and collection flags before the production build so the Worker declares the corresponding secret slots. Start with both live flags false when the core app's secrets are available and Dodo is pending, or with the connection true and collection false when the live Dodo credentials are ready. See the source configuration for the conditional Dodo bindings.
- For a new Worker, provide all declared secrets on first deploy. Create an access-restricted JSON file outside the checkout from the secret store, with environment names mapped to string values. Use the authorized Cloudflare account and run these commands from the isolated checkout. The first command builds only. The second uploads the prebuilt Worker and its bindings. Remove the temporary file securely after use. [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

```sh
pnpm build:vinext:production
pnpm exec cf deploy --prebuilt --secrets-file /private/path/worker-secrets.json
```

For updates with existing secrets, `pnpm deploy:vinext:production` builds and deploys the configured profile. Supply any new required secret bindings to the existing Worker before using that wrapper, or use the prebuilt deployment command with the necessary secrets file. The [Workers launch profile](cloudflare-workers.md#workers-launch-profile) uses a recording queue, a maintenance queue, and a dedicated export Workflow that streams ZIP archives to R2. Validate the release on isolated staging with authenticated routes, scheduled work, provider callbacks, browser PWA, and production-size uploads and exports. [Worker resource limits](https://developers.cloudflare.com/workers/platform/limits/)

## Launch and operate

- Verify admin login, trial signup, upload and playback from a browser on the deployed HTTPS origin. Exercise the configured transcription and AI paths, an export containing test audio and metadata, account recovery, support delivery, and any enabled Google or client integration. Check that a second account cannot see the first account's data. Rehearse restoring MongoDB, the private bucket, and the matching encryption/signing configuration. [Backup and recovery](small-team-setup.md#back-up-the-complete-deployment) · [Release verification](releases.md)
- Check Dodo webhook and scheduled job health, confirm the live publication and acceptance window, and review pending charges and billing issues. To pause new collection, set `DODO_PAYMENTS_LIVE_COLLECTION_ENABLED=false` and redeploy or restart the app as required by the runtime. Keep the live connection, database, webhook and both billing schedules available to reconcile submitted payments, close accounts and settle payments already submitted to Dodo. [Billing recovery](billing.md) · [Scheduled jobs](cron-jobs.md)
- Once signup, pricing, and app launch checks pass, reopen signup if it was disabled, sync and review the public catalog snapshot, and publish the static site's `open` build. The website release uses static assets and a public pricing snapshot. [Pricing and website release](website-deployment.md#pricing-release-workflow)
