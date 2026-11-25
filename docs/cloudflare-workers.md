# Experimental Cloudflare build

Docker/Node with Next.js is the current supported launch target. The committed vinext/Vite/Workers configuration prepares a future primary deployment target while keeping Node support. The default `dev`, `build` and `start` commands still run Next.js. Switching production to Workers requires the separate runtime-parity acceptance described below.

```sh
pnpm dev:vinext
pnpm build:vinext
pnpm start:vinext
```

For Callery's managed deployment, `deployment/production.json` records the website
`https://getcallery.com` and app `https://app.getcallery.com`.
`pnpm build:vinext:production` selects those public origins, managed billing, Worker
`callery`, and its `app.getcallery.com` custom domain. The corresponding
`pnpm deploy:vinext:production` publishes that profile after runtime configuration
and acceptance. Run these production commands from an isolated source checkout
without `.env` or `.dev.vars` files, supplying reviewed production settings
explicitly. The wrapper refuses a checkout containing those deployment files
so the build cannot silently load shared self-host settings. The generic commands above preserve the existing development and
self-host build configuration. The shared test deployment's `.env` is unchanged.

The 2026-10-18 package update uses vinext 1.2.1, its Cloudflare adapter 1.1.1, Vite 8.3.4, the Cloudflare Vite plugin 2.0.0-beta.v.1 and `cf` 1.0.0-beta.18. Both the production build and local workerd preview were exercised. Auth uses Better Auth and MongoDB in every deployment; a successful bundle does not establish production readiness.

`cloudflare.config.ts` defines the Worker and `nodejs_compat`. The production profile declares its required `bindings.secret()` entries; the generic profile keeps commented examples. Supply their values through the provider's secret store before deployment, and add bindings for enabled optional integrations. Node's deployment `.env` is not automatically the Worker's environment. Match the configured email provider to its required bindings. Public settings must match the chosen auth/billing profile at build time, including the saved public HTTPS origin. Workers still need reachable MongoDB and S3-compatible storage.

`vite.config.ts` strips Next's standalone setting and prebundles storage SDKs in development. Its brand-image plugin embeds the existing PNG as a data URL during the Vite build: static assets do not appear under `/bundle/public`, so the Node module's eager filesystem read previously prevented dynamic Worker routes from starting. The Next.js image module remains unchanged. The current bundler handles the MongoDB URL parser without local tr46 patches or punycode aliases; isolated dev checks cover the actual dependency graph and Unicode domain conversion. Keep the storage SDK prebundling and brand-image embedding, which address separate runtime requirements.

## Managed Dodo settings

The production wrapper selects `https://app.getcallery.com` for the app and `https://getcallery.com` for marketing. Use `NEXT_PUBLIC_ENABLE_BILLING=false` for an app build with billing disabled. Test Mode uses a separate HTTPS origin and its own scoped credentials.

Set `DODO_PAYMENTS_LIVE_ENABLED=true` for the managed Worker configuration when its live account is ready. Set `DODO_PAYMENTS_API_KEY`, `DODO_PAYMENTS_WEBHOOK_KEY`, `DODO_PAYMENTS_BUSINESS_ID`, and `DODO_PAYMENTS_BRAND_ID` in the Worker secret store. Keep the account, brand, and webhook in the same Dodo mode. [Worker binding declarations](../cloudflare.config.ts)

With the live connection established, settlement works while new collection is paused. To open new collection, verify the published offers, provide `DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON` through the Worker secret store, and pass `DODO_PAYMENTS_LIVE_COLLECTION_ENABLED=true` to the production build and deployment configuration. Provide the reviewed wallet and mandate product IDs through the secret store when enabling their corresponding features. The server rechecks the launch record before collecting payments. [Dodo live readiness](billing.md#live-dodo-readiness)

Configure Dodo's signed webhook at `https://app.getcallery.com/api/billing/webhooks/dodo`. Configure a scheduler to call the app routes with its bearer `CRON_SECRET`. Verify the usage job consumes a signed delivery, records the correct paid state only once, and continues settlement while new checkout is paused. [Scheduled endpoints](cron-jobs.md)

## Local verification

Verification used an isolated source/dependency installation without deployment `.env` files. Fixture bindings were applied only to its generated Worker configuration, with disposable MongoDB and memory-only S3 on loopback ports. No Worker was deployed and no account credentials were used.

- Login, the web manifest, brand PNG, Open Graph image and Twitter image return 200.
- With fixture bindings, database health returns 200, the anonymous profile API returns 401, session lookup returns `null`, and invalid email/password sign-in returns 401.
- The earlier build hung on a second database-backed request. MongoDB connections now belong to a Worker request, including the response and its deferred work. The initialized disposable database smoke passed login, repeated health and system-settings reads, signup, sign-in, and authenticated profile access. Local signup used the no-email fixture.
- `vinext check` reports 86% compatibility. Three flagged Next internal imports belong only to the Node test harness. The remaining unsupported option is `experimental.proxyClientMaxBodySize`. The image optimizer is already configured; Sentry's webpack build features are not supported.

The 2026-11-01 cleanup additionally verified a fresh, unpatched dependency installation and a full production build. Its local production preview returned 200 for login, all retained branding/icon assets, the manifest, both social images and auth capabilities. The intentionally unavailable loopback MongoDB returned health 503 after the driver loaded correctly; profile initialization requires that database and was not certified. The fixture used only generated test bindings, and its preview process was stopped afterward. These checks support retiring the tr46 workaround, while the authenticated-runtime limitations above remain open.

## Configuration and lifecycle verification

Server defaults live in the lazy `src/lib/config.ts` implementation; `env.ts`
is a compatibility export and `public-env.ts` is independent of server secrets.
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

## Remaining verification gaps

- vinext ignores the webpack integration. Serwist/PWA behavior is verified only on Node.
- Google Contacts now uses function-form `next/server.after`, matching other post-response entry points. A narrow lifecycle test verifies the installed Next request context and the installed vinext shim on real local workerd: a deferred callback completes once after the response closes, and its failure handling also runs. This does not certify whole-application request lifetime, SMTP, or long-running Contacts imports.
- ZIP exports write entire archive parts to temporary files. Recordings are grouped toward a 500 MiB source-size target; a single recording and ZIP overhead can exceed that target, so it is not a hard archive-size cap. Workers' temporary filesystem uses memory and requires a different strategy for large exports.
- Scheduled jobs need an HTTP caller; see [scheduled jobs](cron-jobs.md).
- Some routes are reported as unclassified. Routing and auth require a deployment test after resolving the local request cancellations.

vinext may write types under `.next`. `pnpm typecheck` regenerates Next's route types before TypeScript so the builds do not leave conflicting declarations.

The Worker can be deployed for testing with billing disabled. Before commercial launch, verify hosted email delivery, production-size exports, scheduled recovery and PWA behavior. Preserve the remaining storage SDK and asset compatibility configuration until isolated checks show it is unnecessary. Use the [Node setup guide](setup-guide.md) for self-hosting and the [reconciliation record](branch-reconciliation.md) for preserved inputs and verification boundaries.
