# Callery

A web application for organizing and searching existing phone call recordings. Import supported Samsung and Android audio files, browse conversations by contact and date, and optionally transcribe them. Use Callery in a browser on Windows, Mac, or mobile.

The archive workflow requires original recordings accessible in your phone’s file
manager, copied in bulk with their filenames unchanged. Samsung Phone commonly
saves these in `Internal storage/Recordings/Call`. Other OEM dialers require a
device-specific file-access and filename check. Google Phone’s individual Share
workflow is unsupported for this archive: Callery cannot retrieve private dialer
files or restore caller/date information missing from a filename. See the
[phone compatibility guide](https://getcallery.com/phone-compatibility).

The public website at `https://getcallery.com` serves phone guides, documentation, and legal pages from the static Astro package in `website/`. The production origin for the managed app is `https://app.getcallery.com`. [Website deployment and domain setup](docs/website-deployment.md)

[![Watch the Callery product demo on YouTube](https://i.ytimg.com/vi/Z4hJoVGuXgw/maxresdefault.jpg)](https://www.youtube.com/watch?v=Z4hJoVGuXgw)

**Self-host Callery for free under [AGPL-3.0](LICENSE), or use the paid managed service.** Self-hosters operate their own database, private S3-compatible storage, email and processing providers. Managed users get individual accounts with hosting and setup handled for them. Company archives and employee invitations are self-host features; the managed launch does not offer organizations or seat billing. Managed Lifetime is retained access with the documented processing/usage limits, not unlimited provider services; see [billing](docs/billing.md).

This is beta software. The supported first release is built from source with native Node or Docker Compose. There is no universal prebuilt application image: public settings, including the deployment origin and billing mode, must be chosen before building. Read [release verification and limitations](docs/releases.md), [contributing](CONTRIBUTING.md), and [security reporting](SECURITY.md) before a public deployment.

## Documentation

*   [**Self-hosting Setup Guide**](docs/setup-guide.md): Fresh installation with Node.js or Docker Compose, service configuration, and first-run checks.
*   [**Small Team Setup and Recovery**](docs/small-team-setup.md): Invitations, company archives, retained employee access and deployment backups.
*   [**User Guide**](docs/user-guide.md): Recording retrieval, sharing, settings, exports, and company archive behavior.
*   [**Transcription Batches**](docs/transcription-batches.md): Bulk imports, saved batches, explicit starts, and failure recovery.
*   [**Integration API**](docs/integration-api.md): Scoped client tokens, resumable uploads, downloads, and transcription requests.
*   [**AI Assistant Connections**](docs/mcp-platforms.md): MCP and OAuth setup for ChatGPT, Claude, Gemini, and compatible clients. The public website renders these guides under `/docs`; each app instance provides its live OpenAPI contract at `/api/v1/openapi.json` and credentials in **Settings → Integrations**.
*   [**Architecture**](docs/architecture.md): System overview, tech stack, and diagrams.
*   [**Data Model**](docs/data-model.md): MongoDB schema and types.
*   [**Historical Branch Reconciliation**](docs/branch-reconciliation.md): Archived integration evidence, superseded by the current guides.
*   [**Dependency Review**](docs/dependency-review.md): Current packages, security decisions and upgrade validation.
*   [**API Reference**](docs/api-reference.md): API endpoints documentation.
*   [**Cron Jobs**](docs/cron-jobs.md): Exports, retention, digests, and billing retries.

## Self-hosting Quick Start

For a fresh install, start with the [bundled Docker Compose walkthrough](docs/setup-guide.md#bundled-mongodb-and-minio). It creates the MongoDB database and MinIO bucket automatically.

### Native development

Start from a [tagged source release](https://github.com/virusz4274/callery/releases), or clone `https://github.com/virusz4274/callery.git` and enter its directory. Choose a reviewed release tag for a production deployment.

1.  **Install dependencies**:
    Use Node 24.22.0 (selected by `.nvmrc`) and pnpm 12.14.0 (pinned in `package.json`):
    ```bash
    pnpm install --frozen-lockfile
    ```

2.  **Set up environment variables**:
    For a new installation, copy `.env.example` to `.env`; preserve an existing
    deployment's file. Follow the native self-host profile comments to
    configure MongoDB, private object storage, auth, and optional integrations.
    [Service setup instructions](docs/setup-guide.md)

3.  **Initialize the Database**:
    ```bash
    pnpm run db:init
    ```

4.  **Run the development server**:
    ```bash
    pnpm run dev
    ```

Open [http://localhost:9000](http://localhost:9000) with your browser to see the result.
If the deployment uses a public origin or tunnel, open the saved
`NEXT_PUBLIC_APP_URL` instead; preserve that origin when the server listens locally.

## Docker Compose self-hosting

Set the public origin and keep `NEXT_PUBLIC_ENABLE_BILLING=false` before building.
Next.js compiles public settings into the browser bundle, so rebuild after
changing them.

The optional bundled MinIO backend is built from pinned upstream source because the community project is archived and official community images are no longer available from the checked registries. It is provided for compatibility and isolated acceptance tests. Prefer maintained, supported external S3-compatible storage for a production service. No existing external storage configuration needs to change.

Docker self-host quickstart:

```bash
if [ ! -e .env ]; then cp .env.example .env; fi
# Apply the Docker Compose settings listed at the top of .env.example.
# Set BETTER_AUTH_SECRET, CRON_SECRET, ADMIN_EMAILS, and MinIO credentials.
# Configure every required field for any optional integration you enable.
docker compose --profile selfhost up --build -d
docker compose --profile selfhost ps -a
```

Open [http://localhost:3000](http://localhost:3000). Compose waits for MongoDB
and initializes its indexes and plans before starting the app, and bundles
MinIO for object storage (bucket auto-created; point R2_ENDPOINT elsewhere
for R2/AWS/external MinIO). The app health check verifies the server and
database; test upload, playback, and transcription after setup.

Ports bind to loopback by default. Put an HTTPS reverse proxy or tunnel in front of the app and any local storage endpoint browsers need to reach. Configure SMTP or Resend before opening signup to other people. [Remote access and external storage](docs/setup-guide.md)

For semantic search, follow [Search setup](docs/setup-guide.md#search-setup):
`db:init` prints the Search index definitions but does not create them.
The bundled MongoDB service supports ordinary keyword search; vector search
needs a search-enabled deployment and the `recording_passages_vector_search` index.

See the [repository documentation index](docs/README.md) for deployment and maintenance references.
