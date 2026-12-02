# Experimental Cloudflare build

Docker/Node with Next.js is the current supported launch target. The committed vinext/Vite/Workers configuration prepares a future primary deployment target while keeping Node support. The default `dev`, `build` and `start` commands still run Next.js. Switching production to Workers requires the separate runtime-parity acceptance described below.

```sh
pnpm dev:vinext
pnpm build:vinext
pnpm start:vinext
```

For the production profile, follow the [managed hosting runbook](managed-hosting.md). It covers fresh Worker deployment, secret provisioning, and live billing gates.

The 2026-10-18 package update uses vinext 1.2.1, its Cloudflare adapter 1.1.1, Vite 8.3.4, the Cloudflare Vite plugin 2.0.0-beta.v.1 and `cf` 1.0.0-beta.18. Both the production build and local workerd preview were exercised. Auth uses Better Auth and MongoDB in every deployment; a successful bundle does not establish production readiness.

`cloudflare.config.ts` defines the Worker and `nodejs_compat`. The production profile declares its required `bindings.secret()` entries; the generic profile keeps commented examples. Supply their values through the provider's secret store before deployment, and add bindings for enabled optional integrations. Node's deployment `.env` is not automatically the Worker's environment. Match the configured email provider to its required bindings. Public settings must match the chosen auth/billing profile at build time, including the saved public HTTPS origin. Workers still need reachable MongoDB and S3-compatible storage.

`vite.config.ts` strips Next's standalone setting and prebundles storage SDKs in development. Its brand-image plugin embeds the existing PNG as a data URL during the Vite build: static assets do not appear under `/bundle/public`, so the Node module's eager filesystem read previously prevented dynamic Worker routes from starting. The Next.js image module remains unchanged. The current bundler handles the MongoDB URL parser without local tr46 patches or punycode aliases; isolated dev checks cover the actual dependency graph and Unicode domain conversion. Keep the storage SDK prebundling and brand-image embedding, which address separate runtime requirements.

## Local verification

Verification used an isolated source/dependency installation without deployment `.env` files. Fixture bindings were applied only to its generated Worker configuration, with disposable MongoDB and memory-only S3 on loopback ports. No Worker was deployed and no account credentials were used.

- Login, the web manifest, brand PNG, Open Graph image and Twitter image return 200.
- With fixture bindings, database health returns 200, the anonymous profile API returns 401, session lookup returns `null`, and invalid email/password sign-in returns 401.
- The earlier build hung on a second database-backed request. MongoDB connections now belong to a Worker request, including the response and its deferred work. The initialized disposable database smoke passed login, repeated health and system-settings reads, signup, sign-in, and authenticated profile access. Local signup used the no-email fixture.
- `vinext check` reports 86% compatibility. Three flagged Next internal imports belong only to the Node test harness. The remaining unsupported option is `experimental.proxyClientMaxBodySize`. The image optimizer is already configured; Sentry's webpack build features are not supported.

The 2026-11-01 cleanup additionally verified a fresh, unpatched dependency installation and a full production build. Its local production preview returned 200 for login, all retained branding/icon assets, the manifest, both social images and auth capabilities. The intentionally unavailable loopback MongoDB returned health 503 after the driver loaded correctly; profile initialization requires that database and was not certified. The fixture used only generated test bindings, and its preview process was stopped afterward. These checks support retiring the tr46 workaround, while the authenticated-runtime limitations above remain open.

## Configuration and lifecycle verification

Server defaults live in the lazy `src/lib/config.ts` implementation. The
`public-env.ts` module contains browser-safe settings only.
Both runtime builds must run in separate temporary source snapshots, excluding
saved environment files and generated `.next`, `.vinext`, `.cloudflare` and
`dist` output. Do not run concurrent builds against the shared checkout or reuse
one runtime's generated route declarations for the other.

Run the narrow adapter check with the project's host Node version:

```sh
pnpm test:runtime
pnpm build:runtimes
```

The lifecycle test uses the already installed esbuild and Miniflare/workerd dependencies, creates
only temporary fixture files and a local worker, and disposes them afterward.
It calls no application database, email provider, transcription provider or
payment endpoint. `build:runtimes` builds the self-host and managed Next.js profiles and both Worker profiles in temporary source snapshots. Use `--target=vinext` for the generic Worker or `--target=vinext-managed` to build the managed production configuration with Dodo binding declarations. `after` is a request-lifetime mechanism, not a durable queue;
the existing MongoDB job state and recovery schedules remain necessary.

## Workers launch profile

Set `CALLERY_WORKER_BACKGROUND=true` and `CALLERY_WORKER_MEDIA_BUCKET` to the name of the same private bucket used by the `R2_*` settings. A staging build also needs a public HTTPS `NEXT_PUBLIC_APP_URL` and `NEXT_PUBLIC_ENABLE_BILLING=true`. The production wrapper supplies the canonical origin. Keep staging credentials and buckets separate from production. Initialize MongoDB before deployment, including new indexes, and validate Atlas connectivity from the deployed Worker.

The launch profile declares Soniox and its webhook secret, the Gemini key, and the administrator bootstrap setting. Set `TRANSCRIPTION_PROVIDER` before the build to choose the installation default. It defaults to `soniox`. Set `CALLERY_WORKER_ELEVENLABS=true` to declare ElevenLabs credentials and its webhook secret. Supply `ELEVENLABS_WEBHOOK_ID` before the build when selecting a specific ElevenLabs webhook for submissions.

Both billing modes accept `GEMINI_MODEL_SUMMARY`, `GEMINI_MODEL_TRANSLITERATION`, `GEMINI_MODEL_EMBEDDING`, and `SEARCH_EMBEDDING_DIMENSIONS` from the build environment as Worker text bindings. Self-hosted Workers also accept `SONIOX_MODEL_ID`, `GEMINI_MODEL_TRANSCRIPTION`, and `ELEVENLABS_MODEL_ID` when ElevenLabs is enabled. Managed transcription uses the models in the [managed catalog](../src/lib/billing/catalog.ts).

For an isolated `callery-preview` Worker, build with `CALLERY_WORKER_BACKGROUND=true`, `NEXT_PUBLIC_ENABLE_BILLING=true`, `CALLERY_WORKER_DODO_TEST=true`, and the staging HTTPS origin and bucket. Supply the Test Mode API key, webhook signing secret, business ID, and brand ID through the staging Worker secret store. Live flags are disabled in preview builds. Set `DODO_PAYMENTS_TEST_PORTAL_REVIEWED=true` for the staging build when exercising the reviewed portal. Run `pnpm build:runtimes --target=vinext-worker-dodo-test` to verify the preview bundle and binding declarations using fixtures. [Test Mode setup](billing.md#dodo-test-mode-integration)

Declare and verify additional integrations as described in the [managed hosting runbook](managed-hosting.md). Native runtime bindings are scoped to each invocation. For CPU investigation, `CALLERY_WORKER_CPU_MS` optionally sets the Workers Paid CPU limit. Measure CPU separately from elapsed time and choose the limit after profiling.

Provision the recording and maintenance queues and their `-dead` queues for the selected Worker name before deployment. Production uses `callery-recordings` and `callery-maintenance`. Preview uses the `callery-preview-` prefix.

The recording queue consumer ceiling is the deployed active-job ceiling plus the smaller of that ceiling and eight. The default managed ceiling of 16 therefore allows 24 concurrent recording consumer invocations. MongoDB enforces the effective **Active processing jobs** and provider wait settings, with two active jobs by default. Starting or resuming work and scheduled recovery can publish multiple wake-up messages. Each continuation publishes one. Large batches enter the queue in bounded groups and share dispatch with other accounts. [Deployment ceilings](managed-hosting.md#processing-capacity) · [Admin controls](admin-guide.md#processing-capacity) · [Cloudflare consumer concurrency](https://developers.cloudflare.com/queues/configuration/consumer-concurrency/)

Maintenance uses its own queue with two concurrent consumer invocations. The `ExportWorkflow` uses one concurrent instance and writes bounded ZIP64 multipart parts to R2. MongoDB stores accepted work and lifecycle state for all three services.

The native one-minute scheduler staggers recording recovery, payment events, billing maintenance, support, and export cleanup across five minutes. It also resumes retention and digest work on their due days. At cutover, disable the external scheduler for the Worker deployment. Node and Docker keep their authenticated HTTP cron routes. If you need to halt new audio submissions, rebuild and redeploy with `CALLERY_PAUSE_RECORDING_ADMISSION=true`. Keep the consumer, scheduler, and webhook routes live while accepted work settles.

The Vinext build emits `/sw.js` with a static assets manifest and the existing push script. The service worker keeps private app routes, API responses, and signed media on the network. The `--target=vinext-worker-launch` build verifies the generated Queue, R2, Workflow and service worker artifacts.

## Isolated launch checks

Use the pinned host toolchain and run `pnpm build:runtimes --target=vinext-worker-launch`, `pnpm test:runtime`, `pnpm test`, and the Node/self-host acceptance suite. Run `node scripts/verify-worker-upload-lengths.mjs` with `CALLERY_LAUNCH_R2_BUCKET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY` supplied for staging. It checks correct, undersized and oversized objects and multipart parts, then removes its synthetic files. Enable direct uploads with `BILLING_STORAGE_LENGTH_VERIFIED=true` for that deployment only after the check passes.

Run `node scripts/worker-launch-load.mjs` with `CALLERY_LAUNCH_TEST_ORIGIN`, `CALLERY_LAUNCH_TEST_USERS`, and `CALLERY_LAUNCH_TEST_READONLY_MONGO` supplied out of band. Use an external JSON array of 50 distinct staging sessions, each with a `token` field. Each account needs an existing synthetic recording and automatic transcription turned off so the runner can submit manual jobs. Seed one account with 100,000 synthetic recordings. The read-only Mongo URI must name a `callery_launch` or `callery_staging` database, optionally with a suffix. The runner sends 25 recording uploads across ten accounts while measuring recordings list, playback URL, search, and first queue admission. It reports only aggregate counts and timings.

For repeatable queue timing, deploy `scripts/fixtures/soniox-launch-worker.mjs` to a separate staging-only Worker. Give it `FIXTURE_API_KEY` and `FIXTURE_APP_ORIGIN`, then set the staging app's `SONIOX_API_KEY` to the same fixture key and `SONIOX_API_BASE_URL` to the fixture endpoint. The fixture completes jobs after 10 seconds. Set `FIXTURE_SCENARIO` to `duplicate`, `omit`, or `throttle` in separate fault runs. Replay once against real test-provider accounts separately. Run a large export and Dodo Test Mode payment while the load runner is active, and verify billing settlement, archive integrity, account isolation, direct upload, PWA installation, and playback seeking.

Start with the default two active jobs, then compare with the settings you plan to use in production. Choose the smallest settings that meet the staging gates in the runner. If a provider wait cap is saturated, verify that provider's quota before raising it. Review Workers CPU, wall time, and memory failures alongside queue age, oldest due billing event, and `worker_task_runs` timestamps. Verify the largest supported audio and export against staging, and confirm no lost jobs or duplicated charges after a consumer restart. Open signup after this passes and a restricted canary remains healthy.

## Remaining verification gaps

- Browser installation, push delivery, and offline behavior on a deployed Worker still require staging verification.
- Google Contacts now uses function-form `next/server.after`, matching other post-response entry points. A narrow lifecycle test verifies the installed Next request context and the installed vinext shim on real local workerd: a deferred callback completes once after the response closes, and its failure handling also runs. This does not certify whole-application request lifetime, SMTP, or long-running Contacts imports.
- The launch profile streams ZIP64 through R2 multipart uploads. The Node route writes archive parts to temporary files. Hosted Workflow runs and the largest supported recordings still require staging verification.
- The Worker launch profile uses native schedules. Deployments without that profile need an HTTP scheduler as described in [scheduled jobs](cron-jobs.md).
- Some routes are reported as unclassified. Routing and auth require a deployment test after resolving the local request cancellations.

vinext may write types under `.next`. `pnpm typecheck` regenerates Next's route types before TypeScript so the builds do not leave conflicting declarations.

The Worker can be deployed for testing with billing disabled. Before commercial launch, verify authenticated flows, hosted email delivery, production-size exports, scheduled recovery, and PWA behavior on the chosen runtime. Use the [setup guide](setup-guide.md) to deploy on Node.js.
