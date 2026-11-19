# Website deployment and production domains

Callery has two independently built applications in this repository:

| Application | Source | Public destination |
| --- | --- | --- |
| Static marketing site, guides, public documentation, and legal pages | `website/` | `https://getcallery.com` |
| Accounts, recording archive, checkout, support forms, APIs, and PWA | Repository-root Next.js app | `https://app.getcallery.com` |

The committed `deployment/production.json` records the public origins. The shared self-host test deployment uses its saved `NEXT_PUBLIC_APP_URL` and its own configuration and running service. Point payment sandbox diagnostics at an explicitly configured, isolated HTTPS app. `https://billing-test.getcallery.com` is a proposed sandbox origin and requires provisioning before use.

## Cloudflare Pages

The Astro website is served by the `callery-website` Cloudflare Pages project. It needs no application server or runtime credentials. Use:

| Setting | Value |
| --- | --- |
| Project name | `callery-website` |
| Production branch | `main` |
| Root directory | Repository root |
| Build command | `pnpm website:build:production` |
| Build output directory | `website/dist` |
| Node version | `24.22.0` or a compatible newer host runtime |
| Package manager | `pnpm@12.14.0`, pinned by the repository |

Use `NODE_VERSION=24.22.0` and `PNPM_VERSION=12.14.0` in Pages build settings when explicit overrides are needed. The manual upload command uses the installed Wrangler CLI; verification used host Wrangler 4.156.0.

Install from the committed lockfile with `pnpm install --frozen-lockfile`. Configure the build environment's Node/pnpm versions using the hosting provider's normal settings. Do not substitute a bundled agent runtime. The Astro output is static: it needs no Next.js adapter, database connection, object storage, or app secrets. For a manual release with an already authenticated host Wrangler, run `pnpm website:deploy:production`; it uploads to the existing Git-integrated Pages project. Choose the account that owns `getcallery.com` through the CLI environment or provider settings.

The production build command reads both domains from the committed profile. Generic `pnpm website:build` continues to accept these variables for other deployments:

- `SITE_URL`: `https://getcallery.com` for this deployment.
- `PUBLIC_APP_URL`: `https://app.getcallery.com` for this deployment.
- `SITE_LAUNCH_STAGE=coming-soon|open`: defaults to `coming-soon`; invalid values fail the build. Keep the current website in `coming-soon` while managed app services are being prepared.
- `SITE_INDEXABLE=true`: allows production launch pages and reviewed guides to be indexed without finalized pricing. The production wrapper defaults to `true`; explicit `false` suppresses indexing. Generic builds remain non-indexable unless explicitly enabled.

Use `SITE_LAUNCH_STAGE=coming-soon` and `SITE_INDEXABLE=true` in the production Pages build settings. Coming-soon pages display a non-clickable **Launching soon** status instead of linking to managed signup, login, checkout, support, or live API settings. Demo, self-hosting, compatibility, and documentation remain available; there is no waitlist form or email collection. Pricing says it will be announced, is non-indexable, and stays out of the sitemap even if a saved catalog exists. The 404 page is also excluded.

Preview builds are non-indexable in either launch stage, and their canonical links still identify the configured main domain. An `open` build restores links to the configured app origin. Keep a `404.html` response for unknown paths rather than rewriting every URL to the homepage.

Astro emits `page.html` files with extensionless canonical URLs to match Pages routing and a real `404.html` fallback. Keep the generated `_headers` file with the output; it carries preview indexing and static asset headers. The deployment's canonical origin is always `https://getcallery.com`.

The website build must watch `website/` (including its committed screenshot sources in `website/src/assets/screenshots/`), the published Markdown in `docs/`, `deployment/production.json`, its shared pricing contract, the workspace/lockfile, and applicable root scripts. App-only changes do not require a website publication unless they affect its exported pricing or content. The complete repository checkout is needed because documentation and the pricing contract are imported from outside the website package. The local video package is not a build dependency. Screenshot provenance and fictional-data limits are recorded in `website/README.md`; publish only the four reviewed PNG copies, without demo audio or private original captures. Enable automatic Git builds after publishing the repository changes; a manual upload does not commit or push source. See [Pages Git integration](https://developers.cloudflare.com/pages/configuration/git-integration/) and [monorepos](https://developers.cloudflare.com/pages/configuration/monorepos/).

## Pricing release workflow

1. Deploy the managed app separately with a read-only `/api/public/pricing` export, then publish and review its real catalog. The export endpoint is outside this static-site release; the current `coming-soon` site uses a null snapshot and requires no app API.
2. Run `pnpm website:sync-pricing --from https://app.getcallery.com` from the repository root.
3. Review the changes to `website/src/data/pricing.json`. Confirm amounts, currency, allowances, public usage rates, and availability.
4. After the managed app's production services and signup pass acceptance checks, set `SITE_LAUNCH_STAGE=open`. Commit the reviewed snapshot, run the website checks/build, and publish the website version.

The sync endpoint is read-only. It does not modify Stripe or the database. It is unavailable for self-hosted billing-disabled deployments and fails on an unreadable managed catalog. Sync failures preserve the last good snapshot. Site builds use the saved snapshot without contacting the app. A real matching snapshot is required for indexable `open` builds; the `coming-soon` site can be indexed with a null snapshot. A present snapshot must match the app origin for an indexable build, and malformed snapshots fail in both stages.

Repeat this workflow whenever public pricing changes. In `open`, the website's buttons open live app pricing, rather than sending saved Stripe IDs to checkout. Availability can change after a snapshot was published; the app remains authoritative for a purchase. Keep `coming-soon` until the app is ready rather than exposing unavailable signup routes.

## Configure app links

The app's existing `NEXT_PUBLIC_APP_URL` continues to mean the app origin. Do not point it at the marketing domain. Authentication, OAuth, provider callbacks, API resources, emails, share links, PWA installation, and push belong to that origin.

The optional `NEXT_PUBLIC_MARKETING_URL` points from the app to the main website. When configured with a distinct valid origin, legal, update, and documentation links lead to fixed website paths. Legacy GET/HEAD requests to `/privacy-policy`, `/terms-of-service`, `/changelog`, and `/developers` redirect there without copying app query parameters. Those information pages are removed from the app. Unconfigured instances return 404 for the legal/update routes and send `/developers` to the GitHub integration guide; documentation links also fall back to GitHub.

The website publishes nine curated documents under `/docs`, including the integration API, MCP connection guide, and API reference. Internal engineering notes and operator runbooks remain on GitHub. Each app instance keeps its live `/api/v1/openapi.json` contract and credential settings, since those describe and control that deployment. Managed `/pricing` and `/support` remain in the app for checkout and support submission. The app root opens the recording workspace and all app pages remain non-indexable.

The existing app site profile contains support/sales mailboxes under `callery.com`. Verify ownership and delivery of the final contact addresses before a commercial launch; buying a different domain does not make those mailboxes valid. The static website does not publish those unverified addresses and links to app support only in the `open` launch stage.

Public `NEXT_PUBLIC_*` values are compiled into the app's browser bundle. Supply the intended values through the existing native or Docker build configuration and rebuild the relevant deployment. Do not edit an existing deployment's `.env` merely to test the website.

## Production app on Workers

`pnpm build:vinext:production` applies the public profile to a Vinext build. It selects Worker `callery`, custom domain `app.getcallery.com`, `NEXT_PUBLIC_APP_URL=https://app.getcallery.com`, and `NEXT_PUBLIC_MARKETING_URL=https://getcallery.com`. Managed billing is enabled by default. Set `NEXT_PUBLIC_ENABLE_BILLING=false` for both the build and deployment when testing the app at its canonical hostname before payment acceptance. Generic Vinext and Node commands keep their existing behavior.

The matching `pnpm deploy:vinext:production` command uses the same profile. Configure the intended Cloudflare account and the deployment's runtime settings in the provider before invoking it. This command publishes the application and domain; it is not a local preview. A successful bundle does not close the runtime acceptance gaps in [the Workers guide](cloudflare-workers.md).

Run the production app commands from an isolated source checkout without `.env` or `.dev.vars` files and supply reviewed production settings explicitly. The wrapper refuses a checkout containing deployment files before starting the build or deployment; it does not read or change their contents. This prevents automatic loading of the shared self-host configuration into a production build.

The Worker needs MongoDB, Better Auth, the S3/R2 endpoint, bucket and access keys, the Resend API key and verified sender, and cron authorization. Its default billing configuration also declares the Stripe secret slots. Supply values through Cloudflare's secret store. A test deployment can point at existing test MongoDB and R2 resources directly. Changing the app hostname does not require copying the database or bucket. Preserve the signing and encryption keys for any existing records you continue to use.

Provider callback registrations use the app origin: Google sign-in `/api/auth/callback/google`, Google Contacts `/api/auth/google/callback`, and the configured webhook routes. Register exact URLs with the relevant provider before offering those integrations. Production database, storage, email, payment configuration, and authenticated Workers acceptance are required before routing real app traffic.

## Configure production domains

After preparing the managed app, configure the production domains in Cloudflare.

1. Keep `getcallery.com` attached to the `callery-website` Pages project. The proxied apex CNAME targets `callery-website.pages.dev`. The apex is canonical.
2. Route the app subdomain to the managed app. Configure its public app origin and the website's app link origin consistently before building.
3. Register the production app's callback and webhook URLs with each configured provider. Check email links, Google Contacts, sign-in, API/MCP connections, playback storage access, sharing, and push.
4. Users who switch app origins need to sign in again. Reconnect origin-bound integrations and re-enable PWA and push permissions where applicable.
5. Verify canonical metadata, social previews, robots rules, JSON-LD, guide links, and visible pricing on the public website. Submit its sitemap in Search Console and review indexing there.

The Worker production deploy attaches its custom domain, which Cloudflare provisions with DNS and TLS. The local build leaves public routing alone. [Cloudflare Worker custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

When moving the shared test app, provision its HTTPS hostname separately. Set its `NEXT_PUBLIC_APP_URL` to that origin. If `NEXT_PUBLIC_GOOGLE_REDIRECT_URI` is configured, register and set the matching `/api/auth/google/callback` URL. Update any test webhook and scheduler destinations before restarting with the rebuilt app. [Cloudflare Tunnel routes](https://developers.cloudflare.com/tunnel/get-started/#publish-an-application)

## Content checks

Run `pnpm website:check` and `pnpm website:build`, plus the website tests provided by the package. Review mobile and desktop layouts with the generated site. App changes should also pass the repository checks and the relevant managed/self-host acceptance scenarios.

When adding device instructions, use primary manufacturer/dialer documentation and real sample filenames where available. First-hand community ADB procedures must be labelled, scoped to the reported model/build, and distinguish dialer restoration from verified folder access and Callery import. Include prerequisites, missing-package stop conditions, prior-state capture, rollback, and normal-calling checks. Track applicability by model, region, OS, and dialer rather than assuming all phones from a brand behave alike. Update the source-review date only after reviewing the evidence. Published guides must explain recording availability, accessible original files, accepted audio formats, and automatic caller/date recognition separately.

Review the selected screenshot assets on desktop and mobile, preserve their fictional-data captions, and do not publish private captures. Validate both launch stages: coming-soon has no active managed app links or saved price offers; open requires matching published pricing for indexing. Verify the live sitemap, robots headers/meta tags, canonical URLs, and structured data after Pages publication. No language, provider-training, storage-encryption, or mobile auto-sync promise should be added without evidence.

The legal pages retain their existing wording and October 26, 2023 update date. Review that content deliberately before a managed commercial launch; a framework migration must not fabricate a new legal revision date or release history.

## Search Console and search monitoring

Create a **Domain** property for `getcallery.com` in [Google Search Console](https://search.google.com/search-console/welcome). Use the Google account that should own the property. Copy the exact Google-issued verification TXT record into Cloudflare DNS at the domain apex, preserve existing TXT records, then complete verification in Search Console. Keep the record after verification. Do not put account credentials or access tokens in this repository.

Submit `https://getcallery.com/sitemap-index.xml` in **Sitemaps**. Use **URL inspection** on the homepage, `/search-call-recordings`, and a published device guide. Confirm that the live URL is accessible, indexing is allowed, and Google's selected canonical agrees with the apex URL when that data is available. Request indexing for those representative pages after publication. A sitemap submission or successful live inspection is not confirmation that every page has been indexed.

Review the indexing report after Google processes the site. Investigate failed fetches, unexpected exclusions, and canonical mismatches. Review search performance by query, page, country, and device after data appears; use those results to refine existing personal Android recording, backup/import, and search content. Cloudflare Web Analytics is already enabled on the public production site, but it does not replace Search Console's indexing/query reports. See [Google's Search Console setup guidance](https://developers.google.com/search/docs/monitor-debug/search-console-start).

Pages deployment access does not grant DNS or redirect-list permissions. These account tasks require an owner session with the appropriate existing access, plus access to the intended Google account for verification; code deployment alone does not complete them.

## Canonical hostname redirects

Keep `https://getcallery.com` canonical. Configure permanent redirects for `www.getcallery.com` and the exact production hostname `callery-website.pages.dev`, retaining the incoming path and query string. Keep branch/deployment preview hostnames separate so their non-indexable builds remain available for review.

For `www`, first create a proxied DNS record in the existing zone, following [Cloudflare's www-to-apex procedure](https://developers.cloudflare.com/pages/how-to/www-redirect/). Verify certificate coverage before considering HTTPS complete. Use a Bulk Redirect entry from `www.getcallery.com/` to `https://getcallery.com/` with status **301**, **Preserve query string**, **Subpath matching**, and **Preserve path suffix** enabled. Do not enable inclusion of subdomains.

Add an equivalent account-level Bulk Redirect entry for `callery-website.pages.dev/`, again without including subdomains, and enable the associated redirect list/rule. Preserve unrelated existing lists and rules. See [Cloudflare's Pages hostname redirect documentation](https://developers.cloudflare.com/pages/how-to/redirect-to-custom-domain/). Pages `_redirects` does not support domain-level source matching; do not add a catch-all path redirect that would loop on the canonical hostname.

Verify a nested URL with a query string, for example `/guides/find-and-export-samsung-call-recordings?source=redirect-check`, through both aliases. Expect a permanent redirect to the same path/query on the apex and a successful destination response. Check the apex homepage for loops and an unknown path for a real 404. DNS and redirect configuration requires permissions beyond the currently available Pages deployment access.

## Editorial publication and managed-launch review

The website renders the curated root `docs/` files at build time. Before deploying from a shared working tree, review changes to those published sources as well as `website/`. In-progress application documentation is not automatically part of a website release. Use a clean source snapshot with reviewed website changes and the intended documentation revision for publication; do not reset or overwrite another chat's files to produce it.

Keep device guidance grounded in the actual model, region, dialer, accessible files, and supported filename formats. Strengthen the existing organizer, Samsung import/backup, and recording-search pages before adding further landing pages. Add new device articles only when their evidence is ready. Do not publish inferred compatibility, fabricated testimonials, or unsupported feature promises.

Before opening managed signup, obtain and review these facts with the owner:

- Public operator identity and a working private contact route for support and privacy inquiries. Verify mailbox ownership/delivery before linking it.
- The distinct scope of the marketing website, managed application, and independently operated self-hosted instances.
- The actual data collected, configured processing providers, purposes, storage/retention periods, and deletion/export process.
- The applicable user-request process and accurate commercial terms for the deployed service.

Use those facts for a deliberate policy revision and visible attribution. Preserve the existing legal date until the wording is actually reviewed and changed. This checklist does not assert that the current policies have completed legal review, and the SEO changes do not open the managed launch stage.
