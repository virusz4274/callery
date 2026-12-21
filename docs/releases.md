# Release verification and deployment boundaries

Self-hosting is free under AGPL-3.0. The supported distribution is a versioned source release, built with native Node.js or Docker Compose. Use the [self-hosting setup guide](setup-guide.md) to install it.

There is no generic pull-only app image. Next.js inlines `NEXT_PUBLIC_*` values, and serializes build configuration into standalone output. Set the public origin, billing flag and optional public integration settings before building. A build for one origin/profile must not be advertised as runtime-reconfigurable for every deployment. The installed Next.js output/environment guides are the implementation reference.

## Automated acceptance

`.github/workflows/validate.yml` runs on PRs, main, version tags and manual dispatch. Actions are pinned to verified commit IDs. Node is selected from `.nvmrc` and pnpm from `packageManager`; dependencies use the frozen lockfile. There are no provider credentials or deployment secrets in workflow inputs.

Repository rules must require the secret-scan, website and both acceptance matrix checks before merging. The website job checks, builds and browser-tests the production site without deployment secrets. Enable GitHub private vulnerability reporting before directing security reports there.

1. Pinned Gitleaks scans tracked files, untracked nonignored files, and complete reachable history. Ignored deployment configuration is excluded from the current-tree scan. Only reviewed, operator-confirmed revoked historical fingerprints may be acknowledged; current source has no such exception. Unknown findings fail the gate. See [SECURITY.md](../SECURITY.md).
2. The self-host and managed matrix jobs run `scripts/ci-acceptance.mjs`. Each job builds the production Dockerfile from a source snapshot, initializes fresh MongoDB and MinIO instances, and starts Mailpit on a disposable network. Each run uses its own Compose project, volumes, loopback ports and fixture credentials. The runner excludes deployment environment files when copying source and creates the fixture configuration inside its private temporary directory.
3. The self-host job runs `pnpm check`, peer validation, the production dependency audit and release-tooling tests against the disposable services. It exercises SMTP verification, administrator bootstrap, password reset and session revocation, browser login and upload, idempotent API ingestion, and private playback. It runs the Playwright fixture suite against the self-host build and copies the server action manifest from that image.
4. The billing-enabled job runs browser and API regression tests using a synthetic payment transport on the disposable network.
5. The self-host job rehearses restore by stopping its disposable app and scheduler, restoring a `mongodump` into a second database, and copying the private bucket. It compares durable collection counts, indexes and object bytes, then verifies login, account isolation, playback and export from the restored app. MongoDB TTL records can expire during a dump, so the count comparison skips transient collections with TTL indexes.
6. Cleanup targets only the generated Compose project, including its disposable volumes. Do not run broad container or port cleanup against a shared development machine. If a run is forcibly killed, inspect its logged `callery-ci-*` project and remove only that project after confirming ownership.

The script requires Docker Engine, installed project dependencies, host Node/pnpm matching the manifests, and Playwright Chromium. `pnpm exec playwright install --with-deps chromium` provisions the disposable CI runner; it is not performed automatically on a developer's host. The Mongo image must include working Database Tools; missing tools make the rehearsal fail. Local runs preserve all deployment configuration and user-started processes.

## Storage and image provenance

Image references were checked against the publisher registry metadata on 2026-12-09. The complete content digests are recorded directly in Dockerfiles, Compose and the acceptance script.

| Component | Pinned reference | Publisher source |
| --- | --- | --- |
| App Node runtime | `node:24.23.0-alpine` + manifest digest | [Official Node image metadata](https://hub.docker.com/v2/repositories/library/node/tags/24.23.0-alpine) |
| MongoDB | `mongo:8.0.38` + manifest digest | [Official Mongo image metadata](https://hub.docker.com/v2/repositories/library/mongo/tags/8.0.38) |
| Scheduler/storage runtime | `alpine:3.23.8` + manifest digest | [Official Alpine metadata](https://hub.docker.com/v2/repositories/library/alpine/tags/3.23.8) |
| Optional storage builder | `golang:1.26.11-alpine3.23` + manifest digest | [Official Go metadata](https://hub.docker.com/v2/repositories/library/golang/tags/1.26.11-alpine3.23) |
| CI SMTP capture | `axllent/mailpit:v1.34.1` + manifest digest | [Publisher Mailpit metadata](https://hub.docker.com/v2/repositories/axllent/mailpit/tags/v1.34.1) |
| Optional MinIO | commit `9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a` | [Last community release](https://github.com/minio/minio/releases/tag/RELEASE.2025-10-15T17-29-55Z) |
| Optional MinIO client | commit `7394ce0dd2a80935aded936b09fa12cbb3cb8096` | [Client release](https://github.com/minio/mc/releases/tag/RELEASE.2025-08-13T08-35-41Z) |

The archived MinIO community release is distributed as source. `docker/minio.Dockerfile` builds exact upstream server and client commits and preserves their license notices and source references. [MinIO community repository](https://github.com/minio/minio)

The bundled MinIO server has known vulnerabilities, including high-severity CVE-2026-41145 and CVE-2026-97731. The archived community repository has no patched release for them. Use bundled MinIO for isolated testing and acceptance fixtures only. For production deployments, use a maintained backend such as Cloudflare R2 or AWS S3. Back up existing objects before changing storage providers. [MinIO advisory](https://github.com/minio/minio/security/advisories/GHSA-hv4r-mvr4-25vw) · [CVE-2026-97731](https://github.com/advisories/GHSA-r7wh-x6rf-8g63) · [Storage recipes](setup-guide.md#storage-recipes)

## Versioned source release

On a `v<package.json version>` tag, the workflow creates a **draft** GitHub release with a source archive and SHA-256 checksum only after secret review, website validation, both acceptance profiles and the Workers compatibility job succeed. The compatibility job runs lifecycle tests and three isolated builds for `vinext`, `vinext-managed` and `vinext-worker-dodo-test`. The separate `vinext-worker-launch` check uses synthetic settings and does not deploy. An operator reviews and publishes the source release separately from any deployment.

Verify real email delivery and enabled provider integrations on the deployment.

Before upgrading a self-host deployment, record its version and back up MongoDB, every bucket object and encrypted deployment configuration as described in [backup and recovery](small-team-setup.md#back-up-the-complete-deployment). Preserve `.env`, public URLs, keys, named volumes and custom providers. Build the tagged source with the saved public settings, run additive `db:init`, test health/login/upload/playback/export, and resume scheduler work after checking retention. Keep the old source/image and matching backup. If data or schema changed incompatibly, rollback requires the matching database/object/config backup rather than merely running older code.

## Verification status

Local checks for `38a5a0d` passed lint, typechecking, 1,097 application tests,
68 release and runtime checks, 55 Chromium fixtures and isolated builds for
managed Next.js and the Worker launch profile. Another 26 service-dependent
tests were skipped. A local workerd check used simulated MongoDB and Resend
responses to exercise signup, missing configuration and repeated requests.
These results do not establish hosted database access, inbox delivery, real
provider callbacks, payment settlement or recovery from backup.
The 2026-11-17 reliability update passes `pnpm check` in an isolated source copy,
both dependency audits, peer validation, website checks, and isolated builds for
both Next.js profiles and vinext. Browser fixtures cover corrected transcripts,
speaker names, organization, support recovery, playback renewal and mobile
workspaces. Optional service-dependent checks remain skipped. These source and
fixture results do not complete the infrastructure, restore or real-provider
acceptance.

The 2026-11-03 review passed typechecking, lint, unit/tooling checks, eight export retry browser checks, peer validation and isolated builds for both Next.js profiles and vinext. At that time the full dependency audit reported 19 unresolved findings and production reported eleven. Those audit failures are superseded by the remediation above; the [historical verification results](dependency-review.md#verification--2026-11-03) retain their original counts and boundaries.

Historical repository verification on 2026-10-20 used host Node 24.22.0 and pnpm 12.14.0 in an isolated source copy with its own frozen-lockfile dependency installation and no deployment environment files:

- `pnpm check` passed type generation, TypeScript, full ESLint, 236 application tests, four dependency tests, three release-tooling tests, and the then-current dependency audit. Fourteen service-dependent application checks and the Windows-only dependency test were skipped.
- `pnpm peers check` passed. Production builds with billing disabled and enabled both passed, including standalone preparation and all PWA checks.
- Two browser tests passed at 390px and 1280px, exercising lifetime ownership, continuing-charge disclosure, failed recovery feedback, payment-method action, and the recovered billing state with isolated API fixtures.
- The then-current production dependency audit passed under the local braces patch. That advisory was later withdrawn and its patch exception has been removed; current audits fail on every reported advisory.

Convenience commands are `pnpm audit:secrets`, `pnpm acceptance:selfhost`, and `pnpm acceptance:managed`. Acceptance requires Docker Engine; the secret audit requires the pinned existing scanner. Their prerequisite checks fail clearly without installing tools or altering the shared deployment.

Infrastructure acceptance remains pending until a successful run on Docker Engine is recorded. Docker Engine and Database Tools were unavailable on the shared development host during this work. Pinned metadata and static/script checks do not substitute for container startup, SMTP delivery or a restore rehearsal. The full retained-history Gitleaks review also remains pending when no existing host scanner is available. Previous dependency checks and their boundaries remain in [dependency review](dependency-review.md). Cloudflare Workers deployment remains experimental and optional; its compatibility CI job is a prerequisite for creating a draft source release.
