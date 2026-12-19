# Dependency review

The dependency baseline was updated on 2026-10-18. The 2026-11-17 security update resolves the current application and development-tool advisories without changing the host toolchain.

The October baseline used Node 24.22.0 LTS for Docker and development with pnpm 12.14.0. Direct dependencies were checked against the registry's stable releases during the October 18 update. The host already had both tools installed; project commands used the user's fnm Node 24 executable. The global fnm default was not changed. Run `fnm use` in this checkout to select `.nvmrc` in an existing terminal.

The October 18 update refreshed 33 direct packages and the Cloudflare Vite beta pin. Key versions are Next.js/eslint-config-next 16.4.2, React/React DOM/React Server DOM Webpack 19.3.1, Better Auth and its Mongo adapter 1.7.10, Sentry 11.8.0, vinext 1.2.1, its Cloudflare adapter 1.1.1, Vite 8.3.4 and the RSC plugin 0.5.38. Other baseline packages, including Serwist 9.5.13 and the intentional TypeScript aliases, are retained.

## Dependency and security refresh — 2026-12-09

The refresh updates compatible dependencies across the app and website. MongoDB
driver 7.10.0 contains both fixes first released in 7.8.0. The workspace
overrides resolve cross-spawn 7.1.2 and minimatch 11.0.11. The registry audit
continues to fail on every reported advisory. [MongoDB SRV advisory](https://github.com/advisories/GHSA-qmhq-mh7j-xr7c),
[MongoDB timeout advisory](https://github.com/advisories/GHSA-77w5-j825-v4qm),
[cross-spawn advisory](https://github.com/advisories/GHSA-w3gc-668g-rf8f),
[minimatch advisory](https://github.com/advisories/GHSA-3924-r96c-gp9w).

CI, Docker, and local development use Node 24.23.0, which includes the published
November fixes. The Node project announced a further security release for
December 9. pnpm 12.28.0 includes the fix for RUSTSEC-2026-0650 and the earlier
audit fix for advisory IDs supplied as strings. [Node release](https://nodejs.org/en/blog/release/v24.23.0),
[December security announcement](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases),
[pnpm release](https://pnpm.io/blog/releases/12.28.0),
[pnpm audit fix](https://pnpm.io/blog/releases/12.22.0).

TypeScript-ESLint stays on 8.72.x to work with the pinned TypeScript 7.0 CLI
and TypeScript 6 JavaScript API. Keep the ESLint config's TypeScript-ESLint
bundle on the same line as the direct parser. The Cloudflare tooling uses the
v1 build output layout. The Worker build checks verify the
generated bindings and PWA assets there. The optional archived MinIO build has
separate security findings and supported alternatives in the [release guide](releases.md).

## Dependency automation — 2026-12-02

The [Dependabot configuration](../.github/dependabot.yml) checks the shared pnpm workspace weekly using the `npm` ecosystem at the repository root. It groups routine minor/patch updates by compatibility boundary, limits open version-update PRs, and leaves major upgrades separate for review. A second entry updates the full-SHA-pinned GitHub Actions references. These rules do not enable automatic merging or exclude security updates.

The pnpm 12 lockfile contains separate bootstrap and application YAML documents. GitHub currently documents that its static dependency graph cannot detect dependencies in this format, even though Dependabot version updates support it. The [dependency submission workflow](../.github/workflows/dependency-graph.yml) addresses that detection gap by using the pinned pnpm CLI to generate a lockfile-only SPDX graph with both the root app and `website/` explicitly selected. It submits the graph against `pnpm-lock.yaml` on default-branch dependency changes and supports a manual refresh. See [GitHub's pnpm limitation](https://docs.github.com/en/code-security/reference/supply-chain-security/supported-ecosystems-and-repositories#pnpm) and [dependency submission](https://docs.github.com/en/rest/dependency-graph/dependency-submission).

Only the trusted default-branch submission job receives `contents: write`, using its short-lived GitHub token. It does not run on pull requests, install application packages, use deployment secrets, or commit a generated dependency copy. The uploader is pinned to a reviewed full commit SHA. Existing package-manager pinning, aliases, security overrides, and registry audit gates remain in effect.

Keep **Dependabot alerts** and **Dependabot security updates** enabled in the repository's Advanced Security settings. The YAML config does not enable those settings. After a successful submission, inspect **Insights → Dependency graph** for the submitted manifest and **Actions → Submit dependency graph** for delivery results. GitHub can then use submitted dependencies for alerts and supported security-update PRs; an available compatible fix is still required. Review each PR and its validation before merging. The submission restores graph visibility; it does not itself patch vulnerable packages or establish that the dependency tree is secure.

Local verification with the pinned pnpm 12.14.0 and host Node 24.22.0 generated 1,263 packages and 2,600 dependency edges, covering representative app, website, production, and development packages. YAML and workflow-permission checks passed. The registry audit at the time reported six advisories: glob (GHSA-qxr8-q827-836c, moderate), cross-spawn (GHSA-ghv9-86vm-4v8m, critical), minimatch (GHSA-cf2h-pxjq-68xw, high), ws (GHSA-37g9-w4hg-h9qr, high), minimatch (GHSA-c859-jr93-m5j4, moderate), and terser (GHSA-6jpm-p5cq-9q44, moderate). No package versions, lockfile entries, audit exceptions, or severity thresholds were changed for the automation setup.

The December 2 launch cleanup pins patched resolutions for glob, cross-spawn, minimatch, ws, and terser. Both the full and production registry audits passed after the lockfile update.

## Worker dependency refresh — 2026-12-19

The Worker toolchain now uses the stable Cloudflare Vite plugin 2.2.0 and
`cf` 1.2.0 with vinext 1.4.9 and Vite 8.4.4. Next.js and its ESLint config are
16.5.3, and the MongoDB driver is 7.10.1. The lockfile also overrides semver 7
to 7.8.6 and css-what to 8.1.0 for recently reported security fixes. The latter
crosses SVGO and css-select's declared major range; the dependency checks
exercise SVGO selector optimization, and production builds need verification
whenever that compatibility boundary changes. [semver advisory](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) ·
[css-what advisory](https://github.com/advisories/GHSA-4x64-245j-54h4)

## Compatibility choices

- The independent `website/` workspace uses Astro 7.4.11, `@astrojs/check` 0.9.12, `@astrojs/sitemap` 3.7.4, and locally served Manrope 5.3.0. It shares the pinned pnpm lockfile and the intentional TypeScript compiler API alias; its checks are separate from the Next.js app. App typechecking excludes the website, and the Docker dependency stage includes both workspace manifests.

- Node's type declarations stay on the Node **24** release line (24.19.2) to match the selected runtime, rather than following a registry tag targeting a different Node major.
- The `typescript` alias supplies the JavaScript compiler API (`@typescript/typescript6`) required by Next.js and the lint parser. The `@typescript/native` alias supplies the TypeScript **7** command-line compiler. Both are intentional; replacing the API package with TypeScript 7 breaks tools that require `typescript/lib/typescript.js`.
- ESLint 10 uses the current TypeScript parser across JavaScript/TypeScript files because Next's bundled Babel parser lacks ESLint 10's `ScopeManager.addGlobals` method. `@eslint/compat` adapts React/import/accessibility rules that still use removed context methods. The three peer overrides in `pnpm-workspace.yaml` apply to those adapted plugins.
- Archiver 8 is ESM and exports `ZipArchive`; exports now use that class instead of the removed default factory. ZIP regression checks cover binary audio, Unicode paths and transcript data.
- On Windows, Next's standalone tracer copies pnpm 12 relative directory links as file links, which fail at runtime with `EPERM`. The postbuild preparation recreates those with the correct directory type, preserving relative targets after verifying both link and target stay inside `.next/standalone`. It modifies generated links only and is skipped on Linux/macOS.
- Next bundles the S3 client and request presigner through `transpilePackages`. Without this setting, standalone tracing omits a dependency link for the current SDK's checksum subpath and direct uploads fail with `MODULE_NOT_FOUND`, despite a successful build.
- `cf` 1.2.0 and the Cloudflare Vite plugin 2.2.0 are pinned together for `cloudflare.config.ts`. Both resolve Miniflare 5.20261216.0. The same update uses Next.js/eslint-config-next 16.5.3, vinext 1.4.9, Vite 8.4.4, and MongoDB 7.10.1.
- The Google SDK's transitive `googleapis-common` was refreshed to 9.3.1 so it shares google-auth-library 11.3.1 with the app. Leaving its old lockfile entry produced incompatible OAuth client types from duplicate library versions; no type casts or application API changes were needed.
- The Vite build embeds the existing brand PNG as the social-image module's data URL. Workers do not have a `public/` filesystem directory; the previous eager read prevented every dynamic route from starting. The Node implementation and source PNG are unchanged.
- The test command quotes its file glob so Node discovers nested suites. Its setup selects the server condition only for the `server-only` marker, while preserving normal React exports elsewhere.
- Browser fixtures load production action IDs from the build manifest, serve mock audio through the same origin to respect CSP, and wait for logout navigation. Their selectors follow the current headings, breadcrumbs and filename disclosure; product behavior and CSP are preserved.

## Security fixes

The 2026-11-17 update raises the declared Next.js/eslint-config-next floor to
16.4.5 (locked at 16.4.6), Nodemailer to 10.1.4 (locked at 10.6.0), and the
coordinated Serwist packages to 9.5.14. Serwist now selects patched Zod 4.6.7.
Narrow vulnerable-version overrides select qs 6.16.1, glob 14.0.2, minimatch
11.0.1, Zod 4.6.7 for the Cloudflare configuration package, and Undici 7.30.1
for Miniflare. The glob/minimatch overrides cross their consumers' declared
major ranges; dedicated tests exercise actual Serwist/Sentry glob resolution,
Archiver filesystem traversal, Unicode ZIP paths and exclusions. Additional
checks cover Google query serialization, SMTP message construction without
sending mail, and the Miniflare-resolved Undici dispatcher with network access
disabled. No advisory allowances or severity exceptions were added.

The patched versions are documented in the
[Next.js advisory](https://github.com/advisories/GHSA-mfr8-8qww-v76h),
[Zod advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5),
[glob advisory](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4), and
[minimatch advisory](https://github.com/advisories/GHSA-g3hv-75wg-m249).
Both full and production registry audits pass after this update. Consumer and
runtime lifecycle checks pass, including the local workerd fixture; this does
not establish live SMTP, Google, deployed Workers, or payment-provider behavior.

Auth unification removes both identity SDK packages and their transitive build
allowances. The current audit also requires `source-map-js` 1.2.2, selected with
a narrow override for older versions; see the
[maintainer release](https://github.com/7rulnik/source-map-js/releases/tag/v1.2.2).

The old Cloudflare tooling selected sharp 0.35.4, affected by [GHSA-wq5f-xc86-pv6w](https://github.com/advisories/GHSA-wq5f-xc86-pv6w). The coordinated Cloudflare update selects Miniflare 5.20261012.1-beta and sharp 0.35.5, resolving this finding without another override.

The graph also retains narrow overrides for fflate 0.7.5, source-map-js 1.2.2, and fast-uri 3.1.9. The fast-uri override removes the affected transitive version shared by existing app tooling and Astro's content checker. The former UUID/gaxios 6 and gRPC overrides no longer match any locked package and have been removed.

GitHub withdrew [GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm) on 2026-10-23 because it is not a practically exploitable vulnerability. There is no newer upstream `braces` release containing our optional depth guards. The cleanup removes that local hardening patch and the audit's special source-hash exception; all registry findings now fail the audit normally.

The `tr46` patch, punycode aliases and direct development-only punycode dependency are also removed. Upstream tr46 still uses `require("punycode/")`; this is not an upstream tr46 fix. Isolated tests of the current vinext/Vite/workerd stack loaded the actual MongoDB dependency graph and converted ASCII/Unicode domains successfully with pristine tr46, both with and without aliases. Full isolated builds and runtime smoke checks remain necessary when changing this compatibility boundary. Punycode remains installed transitively where URL parsers require it.

## Verification commands

Use the host-installed pnpm with the version pinned here. pnpm 12 selects the project's pinned version automatically; `pnpm --version` in this checkout should print 12.28.0.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm run audit:prod
pnpm peers check
pnpm build
pnpm build:vinext
```

`pnpm run audit` and `pnpm run audit:prod` validate the registry response and fail on every reported advisory. They contain no patch exceptions or severity allowances. Bare `pnpm audit` exposes the raw registry scan.

At the 2026-11-12 website split, the full registry audit still reported 15 pre-existing findings affecting zod, undici, nodemailer, qs, minimatch, and glob; none belonged to the website workspace. Those historical failures are superseded by the 2026-11-17 remediation above.

Runtime verification uses a source copy without deployment `.env` files, disposable MongoDB and a memory-only S3 fixture on separate loopback ports. Integration suites use process-only `VOSIFT_TEST_MONGODB_URI`, `VOSIFT_TEST_STORAGE_ENDPOINT`, `VOSIFT_TEST_API_BASE_URL` and `VOSIFT_TEST_API_MONGODB_URI` settings. Browser tests use `TEST_BASE_URL` and `TEST_ACTION_MANIFEST_PATH` for that production build. Live Google OAuth, Dodo Payments, SMTP, and a deployed Worker require separate verification; Docker container startup also requires Docker Engine.

## Website split verification — 2026-11-12

- Astro checks and six pricing/publication tests pass. The static output contains 15 pages, valid JSON-LD, sitemap/robots rules, and 390 checked internal links and assets. An unpublished Vivo fixture stays out of routes and the sitemap; indexable builds require matching real pricing. Desktop and 360px mobile browser review passed.
- App lint, unit tests, dependency/release/runtime checks, and peer validation pass. Isolated self-hosted Next.js, managed Next.js, and vinext builds pass; Next builds also pass PWA verification. Twenty production HTTP assertions cover redirects, query values, indexing, developer/support pages, legal fallbacks, and unavailable pricing.
- A clean frozen-lockfile installation with the Docker dependency-stage manifest set passes. Docker Engine is unavailable, so full container acceptance was not run. No deployment environment files or user-owned processes were changed.
- The full registry audit still fails on the 15 pre-existing findings documented above. No advisory exceptions were added, and no remaining advisory path belongs to the website workspace.

## Verification — 2026-11-03

- Checks used the installed host Node 24.22.0 and pinned pnpm 12.14.0. Typechecking, full-repository ESLint and peer validation passed.
- Application tests passed 891 checks; 31 optional service-dependent checks were skipped. Two dependency checks, twelve release checks and three runtime checks passed; the Windows-only dependency check was skipped.
- All eight export retry browser checks passed at the saved public HTTPS origin using intercepted application fixtures. These checks verify the settings and company-archive retry flows without certifying live provider behavior.
- Isolated production builds passed for self-hosted Next.js, managed Next.js and vinext, without deployment environment files or changes to the shared development server. Both Next.js builds also passed standalone preparation and PWA checks.
- The full audit still reports 19 unresolved findings: five high, twelve moderate and two low. The production audit reports eleven: one high, eight moderate and two low. Both audit gates fail; consequently `pnpm check` remains failing at its audit step despite the passing checks above. No advisory exceptions were added.
- The Dockerfile no longer copies the deleted local patch directory, which would fail in a fresh checkout. The documentation-only final MP4 is excluded from the Docker build context. Docker container startup was not rerun because Docker Engine is unavailable.

## Cleanup verification — 2026-11-01

- A fresh frozen-lockfile installation in an isolated workspace contains pristine braces 3.0.3 and tr46 5.1.1. No package versions were upgraded and the shared deployment's installed dependencies were left untouched.
- Types, lint, 841 application tests, two dependency tests, twelve release checks and three runtime checks passed. Thirty-one optional service-dependent application checks and the Windows-only dependency check were skipped. The current registry audit fails on the nineteen findings listed above.
- Isolated production builds passed for managed Next.js, self-hosted Next.js and vinext, with no saved deployment environment files.
- Both Node standalone builds served the retained logo, all manifest icons and screenshots, favicon, both social images and public auth capabilities. Real Chromium checks verified the login form's styling and layout at 390px and 1280px after removing the unused Tailwind configuration. Database health returned the expected 503 against the unavailable loopback fixture.
- The unpatched vinext production preview served login, the retained logo, every retained icon, the manifest, both social images and auth capabilities successfully. Health returned the expected 503 against an intentionally unavailable loopback database; the actual MongoDB driver loaded without punycode/import failures. Profile initialization also needs a database, so this fixture does not certify authenticated Workers flows. No production services, provider APIs or application database were used.

## Historical verification — 2026-10-18

- Frozen lockfile installation, peer validation, typechecking and full-repository ESLint passed. The only registry `outdated` entry is the intentional Node 24 type declaration hold.
- `pnpm check` passed all 218 application tests with no skips, including the running HTTP API and network S3 suites. Four dependency/ZIP regression tests passed; the Windows-only standalone test was skipped on Linux.
- The production Next.js build, standalone server startup, database health and all service-worker/manifest checks passed with billing disabled. The standalone output was built with its own dependency installation, avoiding links outside its tracing root.
- Browser validation covered 156 cases. After fixture corrections and targeted reruns, 148 passed, seven managed-only cases were skipped for the self-host profile, and one intermittent keyboard-focus restoration failure remains. Real signup, login/logout, upload, original-filename disclosure and workspace navigation passed. The remaining case reproduces React Aria restoring focus to another table row after the app restores the caller; the modal implementation was left unchanged.
- The experimental Cloudflare build passed, followed by typechecking. Local workerd preview serves login, static assets and both social images. With fixture bindings, database health passes, anonymous profile requests return 401 and invalid sign-in returns 401. Signup and public system-settings requests are canceled by workerd as hung; authenticated Workers operation remains unverified.
- Full and production audit gates passed under the then-current local braces patch. That advisory was subsequently withdrawn and the patch exception has been removed.

Docker Engine was unavailable, and no live providers or deployed Worker were exercised. Cloudflare preview fixture values were applied only to the generated configuration in the temporary workspace. The source Worker configuration still requires operator binding declarations and secret values before deployment. Existing bundler warnings, PWA differences and the observed request cancellation keep Workers experimental; see [Cloudflare verification boundaries](cloudflare-workers.md).
