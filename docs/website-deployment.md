# Website deployment and production domains

Callery has two independently built applications in this repository:

| Application | Source | Public destination |
| --- | --- | --- |
| Static marketing site, guides, public documentation, and legal pages | `website/` | `https://getcallery.com` |
| Accounts, recording archive, checkout, support forms, APIs, and PWA | Repository-root Next.js app | `https://app.getcallery.com` |

The committed `deployment/production.json` records the public origins. Each self-hosted installation uses its configured `NEXT_PUBLIC_APP_URL`. [Self-hosting setup](setup-guide.md)

## Cloudflare Pages

The Astro website is served by the `callery-website` Cloudflare Pages project. It needs no application server or runtime credentials. Use:

| Setting | Value |
| --- | --- |
| Project name | `callery-website` |
| Production branch | `main` |
| Root directory | Repository root |
| Build command | `pnpm website:build:production` |
| Build output directory | `website/dist` |
| Node version | `24.23.0` or a compatible newer host runtime |
| Package manager | `pnpm@12.28.0`, pinned by the repository |

Pin `NODE_VERSION=24.23.0` and `PNPM_VERSION=12.28.0` in Pages build settings. The manual upload command uses the installed Wrangler CLI. [Cloudflare Pages build image](https://developers.cloudflare.com/pages/configuration/build-image/)

Install from the committed lockfile with `pnpm install --frozen-lockfile`. Configure the build environment's Node/pnpm versions using the hosting provider's normal settings. Do not substitute a bundled agent runtime. The Astro output is static: it needs no Next.js adapter, database connection, object storage, or app secrets. For a manual release with an already authenticated host Wrangler, run `pnpm website:deploy:production`; it uploads to the existing Git-integrated Pages project. Choose the account that owns `getcallery.com` through the CLI environment or provider settings.

The production build command reads both domains from the committed profile. Generic `pnpm website:build` continues to accept these variables for other deployments:

- `SITE_URL`: `https://getcallery.com` for this deployment.
- `PUBLIC_APP_URL`: `https://app.getcallery.com` for this deployment.
- `SITE_LAUNCH_STAGE=coming-soon|open` controls the website experience. Local development and generic builds default to `open`. The production wrapper defaults to `coming-soon` until you explicitly select `open`. Invalid values fail the build.
- `SITE_GOOGLE_PLAY_URL` is optional. Supply the verified Google Play listing with only its `id` query parameter to show install links in the open build.
- `SITE_INDEXABLE=true`: allows production launch pages and reviewed guides to be indexed without finalized pricing. The production wrapper defaults to `true`; explicit `false` suppresses indexing. Generic builds remain non-indexable unless explicitly enabled.

For a local launch review with production URLs, run `SITE_LAUNCH_STAGE=open SITE_INDEXABLE=false pnpm website:build:production`. Check signup, Android folder backup and access to the same recordings on the web before release. Use the pricing release workflow below for the indexable open build.

For prelaunch publication, use `SITE_LAUNCH_STAGE=coming-soon` and `SITE_INDEXABLE=true` in the production Pages build settings. Coming-soon pages display a non-clickable **Launching soon** status instead of linking to managed signup, login, checkout, support, or live API settings. Demo, self-hosting, compatibility, and documentation remain available; there is no waitlist form or email collection. Pricing shows the planned launch terms, is non-indexable, and stays out of the sitemap. The 404 page is also excluded.

Preview builds are non-indexable in either launch stage, and their canonical links still identify the configured main domain. An `open` build restores links to the configured app origin. Keep a `404.html` response for unknown paths rather than rewriting every URL to the homepage.

Astro emits `page.html` files with extensionless canonical URLs to match Pages routing and a real `404.html` fallback. Keep the generated `_headers` file with the output; it carries preview indexing and static asset headers. The deployment's canonical origin is always `https://getcallery.com`.

The website build must watch `website/` (including its committed screenshot sources in `website/src/assets/screenshots/`), the published Markdown in `docs/`, `deployment/production.json`, the shared pricing contract, `src/lib/utils/filename-parser.ts`, `src/lib/upload-audio-support.ts`, the workspace/lockfile, and applicable root scripts. App-only changes do not require a website publication unless they affect its exported pricing or content. The complete repository checkout is needed because documentation and the pricing contract are imported from outside the website package. The local video package is not a build dependency. Screenshot provenance and fictional-data limits are recorded in `website/README.md`; use the four reviewed PNG copies and four fictional MP3 excerpts. Exclude the original video audio and private captures. Enable automatic Git builds after publishing the repository changes; a manual upload does not commit or push source. See [Pages Git integration](https://developers.cloudflare.com/pages/configuration/git-integration/) and [monorepos](https://developers.cloudflare.com/pages/configuration/monorepos/).

## Pricing release workflow

The `coming-soon` page reads planned prices and provider weights from
[the shared launch defaults](../shared/managed-launch-pricing.ts). It can use
a null snapshot. To publish prices for an `open` site, follow these steps.

1. Confirm the deployed app's read-only `/api/public/pricing` endpoint returns the approved published catalog.
2. Run `pnpm website:sync-pricing --from https://app.getcallery.com` from the repository root.
3. Review `website/src/data/pricing.json` against the published amounts, currency, included weighted minutes, storage allowances and availability. For each plan with usage rates, compare each provider's `multiplier` and `usdPerMinute` with the app. Check the weighted-minute rate, storage rate and recording minimum as well.
4. For an open app, set `SITE_LAUNCH_STAGE=open`, commit the reviewed snapshot, and check and build the website before publishing.

The sync endpoint reads the published Dodo offer catalog. It is unavailable for self-hosted billing-disabled deployments and fails on an unreadable managed catalog. Sync failures preserve the last good snapshot. Site builds use the saved snapshot without contacting the app. A real matching snapshot is required for indexable `open` builds; the `coming-soon` site can be indexed with a null snapshot. A present snapshot must match the app origin for an indexable build, and malformed snapshots fail in both stages.

Repeat this workflow when a public price or provider weight changes, even if the base subscription price stays the same. In `open`, the website's buttons open live app pricing. Availability can change after a snapshot was published; the app remains authoritative for a purchase. Keep `coming-soon` until the app is ready rather than exposing unavailable signup routes.

## Configure app links

The app's existing `NEXT_PUBLIC_APP_URL` continues to mean the app origin. Do not point it at the marketing domain. Authentication, OAuth, provider callbacks, API resources, emails, share links, PWA installation, and push belong to that origin.

The optional `NEXT_PUBLIC_MARKETING_URL` points from the app to the main website. When configured with a distinct valid origin, legal, update, and documentation links lead to fixed website paths. The website serves `/privacy-policy`, `/terms-of-service`, `/changelog`, and `/developers`. Documentation links fall back to GitHub when no website origin is configured.

The website publishes selected public documents under `/docs`, including the integration API, MCP connection guide, and API reference. Each app instance serves its own `/api/v1/openapi.json` contract and integration credentials page. In the `open` stage, the marketing site links to the app's checkout and support pages.

Public `NEXT_PUBLIC_*` values are compiled into the app's browser bundle. Supply the intended values through the existing native or Docker build configuration and rebuild the relevant deployment. Do not edit an existing deployment's `.env` merely to test the website.

## Website domain

Keep `getcallery.com` attached to the `callery-website` Pages project. The proxied apex CNAME targets `callery-website.pages.dev`. Verify canonical metadata, social previews, robots rules, structured data, guide links, and visible pricing after publication. Submit the sitemap in Search Console.

## Content checks

Run `pnpm website:check` and `pnpm website:build`, plus the website tests provided by the package. Review mobile and desktop layouts with the generated site. App changes should also pass the relevant repository checks. [Release verification](releases.md)

When adding device instructions, use primary manufacturer/dialer documentation and real sample filenames where available. First-hand community ADB procedures must be labelled, scoped to the reported model/build, and distinguish dialer restoration from verified folder access and Callery import. Include prerequisites, missing-package stop conditions, prior-state capture, rollback, and normal-calling checks. Track applicability by model, region, OS, and dialer rather than assuming all phones from a brand behave alike. Update the source-review date only after reviewing the evidence. Published guides must explain recording availability, accessible original files, accepted audio formats, and automatic caller/date recognition separately.

Review the selected screenshot assets on desktop and mobile, preserve their fictional-data captions, and do not publish private captures. Validate both launch stages: coming-soon has no active managed app links or saved price offers; open requires matching published pricing for indexing. Verify the live sitemap, robots headers/meta tags, canonical URLs, and structured data after Pages publication. No language, provider-training, storage-encryption, or mobile auto-sync promise should be added without evidence.

The legal pages retain their existing October 26, 2023 update date. Change it when publishing a reviewed policy revision.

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

## Editorial publication

The website renders the curated root `docs/` files at build time. Before deploying from a shared working tree, review changes to those published sources as well as `website/`. In-progress application documentation is not automatically part of a website release. Use a clean source snapshot with reviewed website changes and the intended documentation revision for publication; do not reset or overwrite another chat's files to produce it.

Keep device guidance grounded in the actual model, region, dialer, accessible files, and supported filename formats. Strengthen the existing organizer, Samsung import/backup, and recording-search pages before adding further landing pages. Add new device articles only when their evidence is ready. Do not publish inferred compatibility, fabricated testimonials, or unsupported feature promises.
