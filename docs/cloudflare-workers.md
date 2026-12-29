# Experimental Cloudflare Workers runtime

Use [Node.js or Docker Compose](setup-guide.md) for a supported self-hosted
installation. The repository also includes an experimental Workers adapter built
with vinext and Vite. The default `dev`, `build`, and `start` scripts use
Next.js.

## Local verification

Run the lifecycle test and the isolated Worker build with the repository's
Node.js and pnpm versions:

```sh
pnpm test:runtime
pnpm build:runtimes --target=vinext
```

The lifecycle test uses local Miniflare/workerd and temporary fixture files.
The build script snapshots the source without saved deployment environment
files or generated build output. For hands-on development, use
`pnpm dev:vinext`, `pnpm build:vinext`, and `pnpm start:vinext` in a separate
checkout. Next.js and vinext can both write generated route declarations under
`.next`. Run `pnpm typecheck` to regenerate the Next.js declarations.

Earlier isolated previews exercised login, the web manifest and brand assets,
database health, signup, sign-in, and authenticated profile requests. Fixtures
used a disposable MongoDB database and local S3-compatible storage. Request-
scoped MongoDB connections are retained until the response and deferred work
finish. The lifecycle test covers deferred callbacks and failure handling.

## Configuration

The Worker entry point is `worker/index.ts`, with bindings defined in
`cloudflare.config.ts`. Keep `NEXT_PUBLIC_ENABLE_BILLING=false` for a
self-hosted build. Set the public app origin before building and make MongoDB
and private S3-compatible storage reachable from the Worker. Deployment does
not initialize MongoDB. Supply the same named `MONGODB_URI` to a separate
Node process before building. Do not pass the URI to the Worker build.

```sh
: "${MONGODB_URI:?Supply the selected database URI}"
NEXT_PUBLIC_ENABLE_BILLING=false pnpm db:init --dry-run
```

Confirm `mode: self-hosted`, `catalog: disabled` and no errors or conflicts
in the [initialization report](setup-guide.md#initialize-the-database).
Then apply and verify using the same database.

```sh
NEXT_PUBLIC_ENABLE_BILLING=false pnpm db:init
NEXT_PUBLIC_ENABLE_BILLING=false pnpm db:init --dry-run
```

For AI search, [create the vector index](setup-guide.md#search-setup) on
this database using the same embedding dimensions as the Worker.

### Build settings and runtime secrets

Keep the Node deployment's `.env` in place. Wrangler can read `.dev.vars` or
`.env` for [local development](https://developers.cloudflare.com/workers/local-development/environment-variables/).
Neither file provisions a deployed Worker's [secrets](https://developers.cloudflare.com/workers/configuration/secrets/).
The opt-in production scripts require an isolated source directory without
root `.env` or `.dev.vars` files, including named variants. Templates ending
in `.example` are allowed.

1. Supply public settings and feature flags to the build process. A plain
   `pnpm build:vinext` targets `callery-preview`. With background processing
   disabled, that preview omits the app origin and core secret bindings.
   Enable [background processing](#background-processing) or declare the
   required bindings in your own config before using it with real services.
2. Check the generated Worker name and secret names after building. From the
   repository root where you built the Worker, this command prints names only.

   ```sh
   node --input-type=module <<'NODE'
   import { readFileSync } from 'node:fs';
   const path = '.cloudflare/output/v1/workers/default/worker.config.json';
   const worker = JSON.parse(readFileSync(path, 'utf8'));
   console.log(worker.name);
   for (const [name, binding] of Object.entries(worker.env)) {
     if (binding.type === 'secret') console.log(name);
   }
   NODE
   ```

3. Verify the selected account and supply the declared secrets to that Worker
   through the Cloudflare dashboard or `cf workers secrets`. Rebuild when
   changing a public setting or enabling a feature that declares new bindings.
   The isolated `build:runtimes` checks use fixtures and leave the hosted
   Worker unchanged.

| Configuration | Secret names declared by [the Worker config](../cloudflare.config.ts) |
| --- | --- |
| Production profile or native background processing | `MONGODB_URI`, `BETTER_AUTH_SECRET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ENDPOINT`, `R2_BUCKET_NAME`, `RESEND_API_KEY`, `EMAIL_FROM`, `CRON_SECRET` |
| Native background processing | `ADMIN_EMAILS`, `SONIOX_API_KEY`, `SONIOX_WEBHOOK_SECRET`, `GOOGLE_GENERATIVE_AI_API_KEY` |
| ElevenLabs with background processing | `ELEVENLABS_API_KEY`, `ELEVENLABS_WEBHOOK_SECRET`. Pass the optional `ELEVENLABS_WEBHOOK_ID` at build time. |
| Dodo Test or Live | `DODO_PAYMENTS_API_KEY`, `DODO_PAYMENTS_WEBHOOK_KEY`, `DODO_PAYMENTS_BUSINESS_ID`, `DODO_PAYMENTS_BRAND_ID` |

The config fixes `EMAIL_PROVIDER=resend`. Use a verified sender and check
[signup and email recovery](setup-guide.md#signup-and-email-recovery).
See below for optional Google, push and Sentry bindings.

### Transcription and billing

The build passes `TRANSCRIPTION_PRICING_JSON` through as a text binding.
[Self-hosted defaults and saved overrides](setup-guide.md#self-hosted-transcription-weights)
differ from the billing-enabled defaults of Soniox 1×, ElevenLabs 2× and
Gemini 2×. Billing-enabled overrides require positive whole numbers. A new
weight applies to newly accepted work. Existing jobs keep their original terms.

For a Worker that connects to Dodo, enable managed billing and native
background processing. Pass `DODO_PAYMENTS_MODE`,
`DODO_PAYMENTS_COLLECTION_ENABLED`, and `DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED`
in the build environment and supply the matching credentials and account IDs
through the Worker secret store. Both `test` and `live` require an eligible
HTTPS app origin. Only the production profile accepts `live`. The default
mode is `off`, with collection and portal access disabled. See the
[environment reference](../.env.example) for the available settings.

The build uses the mode to decide whether to declare the four Dodo secret
bindings. Worker secrets are available at runtime. Callery uses the configured
mode to select Dodo's API host and checks that the key prefix matches the mode.
[Dodo API environments](https://docs.dodopayments.com/api-reference/introduction#environment-urls)

When upgrading an existing deployment, replace the former Dodo Live, Test
Worker, and portal review flags with these settings before rebuilding. Remove
the former live acceptance JSON binding. Keep the API key, webhook signing
secret, business ID, and brand ID for the selected mode in the Worker secret
store.

For private self-host testing, use an isolated database and bucket, and verify
login, upload, playback and provider callbacks before relying on the runtime.
If using direct browser uploads, verify the selected bucket's CORS and signed
upload behavior with the [storage setup guide](setup-guide.md#storage-recipes).

## Background processing

The experimental native background configuration requires
`CALLERY_WORKER_BACKGROUND=true`, an HTTPS `NEXT_PUBLIC_APP_URL`, and
`CALLERY_WORKER_MEDIA_BUCKET` naming the same private R2 bucket configured by
the S3 settings. With that flag enabled, the app uses a one-minute native
schedule, separate recording and maintenance queues, and the export Workflow.
Provision the configured queues and their `-dead` queues for the selected
Worker. Use an [external HTTP scheduler](cron-jobs.md) when the native schedule
is absent.

Billing maintenance runs when managed billing is enabled. The Worker skips
payment-event and postpaid-usage tasks when `DODO_PAYMENTS_MODE=off`. Connected
Dodo deployments continue reconciling existing payments while collection is paused.

The recording consumer ceiling is the deployment's active-job ceiling plus the
smaller of that ceiling and eight. MongoDB enforces the lower real-time
admission and provider wait limits configured under [Processing
capacity](admin-guide.md#processing-capacity). In this runtime, set
`CALLERY_MAX_ACTIVE_JOBS` and `CALLERY_MAX_PROVIDER_JOBS` at build time so
the generated bindings and consumer ceiling reflect the same configuration.
The maintenance queue permits two concurrent invocations. The export Workflow
permits one concurrent instance and streams ZIP64 parts to R2. MongoDB records
accepted work and recovery checkpoints.

The native background configuration declares Soniox credentials, a Soniox webhook
secret, a Gemini key, and administrator bootstrap settings. Review those binding
requirements even if a different provider is your default. Set
`TRANSCRIPTION_PROVIDER` to choose the default. Managed Workers also declare
ElevenLabs bindings so users can choose Soniox, Gemini, or ElevenLabs. A
self-hosted Worker declares ElevenLabs when it is the default or when
`CALLERY_WORKER_ELEVENLABS=true`. Store each enabled provider's API and webhook
secrets in the Worker secret store. See the [provider setup guide](setup-guide.md)
for webhook and model settings.

To enable Google sign-in, pass `NEXT_PUBLIC_GOOGLE_CLIENT_ID` when building and
store `GOOGLE_CLIENT_SECRET` in the Worker secret store. For Google Contacts, also
set `CALLERY_WORKER_GOOGLE_CONTACTS=true` when building and store
`GOOGLE_TOKEN_ENCRYPTION_KEY` as a Worker secret. Pass
`NEXT_PUBLIC_GOOGLE_REDIRECT_URI` at build time only if a custom Contacts callback
is needed. Register both callback URLs with the Google OAuth client as described
in the [setup guide](setup-guide.md#google-login-and-contacts).

To enable browser push, pass `NEXT_PUBLIC_VAPID_PUBLIC_KEY` at build time and
store `VAPID_PRIVATE_KEY` and `VAPID_CONTACT_EMAIL` as Worker secrets. For
server-side Sentry, set `CALLERY_WORKER_SENTRY=true` at build time and store
`SENTRY_DSN` as a Worker secret. Pass `NEXT_PUBLIC_SENTRY_DSN` at build time
for browser reporting. Verify push and Sentry delivery on the deployed Worker;
the vinext build does not run Next.js Sentry source-map upload plugins.

## Compatibility checks for a deployment

- Check `GET /api/health` from the deployed Worker for MongoDB connectivity.
  Verify the active default plan (Free Trial when billing is enabled), signup
  and email delivery separately.
- Exercise repeated authenticated database requests and verify provider
  callbacks and scheduled recovery.
- Test production-size archives and recordings, including upload, playback
  seeking, and export download.
- Check installation, private-route network behavior, and push on the deployed
  PWA. The vinext build generates `/sw.js` with the static asset manifest and
  the existing push script.
