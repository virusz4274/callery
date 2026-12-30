# Callery

A web application for organizing and searching existing phone call recordings. Import supported Samsung and Android audio files, browse conversations by contact and date, and optionally transcribe them. Use Callery in a browser on Windows, Mac, or mobile.

The archive workflow requires original recordings accessible in your phone’s file
manager, copied in bulk with their filenames unchanged. Samsung Phone commonly
saves these in `Internal storage/Recordings/Call`. Other OEM dialers require a
device-specific file-access and filename check. Google Phone’s individual Share
workflow is unsupported for this archive: Callery cannot retrieve private dialer
files or restore caller/date information missing from a filename. See the
[phone compatibility guide](https://getcallery.com/phone-compatibility).

The public website at `https://getcallery.com` serves phone guides, documentation, and legal pages from the static Astro package in `website/`. Its separate production app origin is `https://app.getcallery.com`. [Website deployment](docs/website-deployment.md)

[![Watch the Callery product demo on YouTube](website/public/social-preview.png)](https://www.youtube.com/watch?v=Z4hJoVGuXgw)

**Self-host Callery under [AGPL-3.0](LICENSE)** for a personal or company archive. Run your own MongoDB database and private S3-compatible storage, and add email or processing providers as needed. Company archives support employee invitations and retained access for company administrators.

This is beta software. The supported first release is built from source with native Node or Docker Compose. There is no universal prebuilt application image: choose the deployment origin before building and keep billing disabled. Read [release verification and limitations](docs/releases.md), [contributing](CONTRIBUTING.md), and [security reporting](SECURITY.md) before a public deployment.

## Documentation

*   [**Self-hosting Setup Guide**](docs/setup-guide.md): Fresh installation with Node.js or Docker Compose, service configuration, and first-run checks.
*   [**Small Team Setup and Recovery**](docs/small-team-setup.md): Invitations, company archives, retained employee access and deployment backups.
*   [**User Guide**](docs/user-guide.md): Recording retrieval, sharing, settings, exports, and company archive behavior.
*   [**Android developer preview**](docs/android-app.md) covers automatic backup, search, contacts, transcription, sharing, settings and [building from source](mobile/README.md).
*   [**Transcription Batches**](docs/transcription-batches.md): Bulk imports, saved batches, explicit starts, and failure recovery.
*   [**Integration API**](docs/integration-api.md): Scoped client tokens, resumable uploads, downloads, and transcription requests.
*   [**AI Assistant Connections**](docs/mcp-platforms.md): MCP and OAuth setup for ChatGPT, Claude, Gemini, and compatible clients. The public website renders these guides under `/docs`; each app instance provides its live OpenAPI contract at `/api/v1/openapi.json` and credentials in **Settings → Integrations**.
*   [**Architecture**](docs/architecture.md): System overview, tech stack, and diagrams.
*   [**Data Model**](docs/data-model.md): MongoDB schema and types.
*   [**Dependency Review**](docs/dependency-review.md): Current packages, security decisions and upgrade validation.
*   [**API Reference**](docs/api-reference.md): API endpoints documentation.
*   [**Cron Jobs**](docs/cron-jobs.md): Exports, transcription recovery, retention, and digests.

## Self-hosting Quick Start

For isolated local testing, the [bundled Docker Compose walkthrough](docs/setup-guide.md#bundled-mongodb-and-minio) creates a MongoDB database and a MinIO bucket. For production, configure maintained S3-compatible storage using the [storage setup guide](docs/setup-guide.md#storage-recipes).

### Native development

Start from a [tagged source release](https://github.com/virusz4274/callery/releases), or clone `https://github.com/virusz4274/callery.git` and enter its directory. Choose a reviewed release tag for a production deployment.

1.  **Install dependencies**:
    Use Node 24.23.0 (selected by `.nvmrc`) and pnpm 12.28.0 (pinned in `package.json`):
    ```bash
    pnpm install --frozen-lockfile
    ```

2.  **Set up environment variables**:
    For a new installation, copy `.env.example` to `.env`; preserve an existing
    deployment's file. Follow the native self-host profile comments to
    configure MongoDB, private object storage, auth, and optional integrations.
    Keep `NEXT_PUBLIC_ENABLE_BILLING=false` for self-hosting.
    [Service setup instructions](docs/setup-guide.md)

3.  **Initialize the Database**:
    ```bash
    pnpm run db:init --dry-run
    ```
    Check the target database and look for `"mode": "self-hosted"` and
    `"catalog": "disabled"` in the [initialization report](docs/setup-guide.md#initialize-the-database).
    Once those checks pass, apply the changes.
    ```bash
    pnpm run db:init
    pnpm run db:init --dry-run
    ```
    Confirm the second preview reports preserved settings and no missing plans
    or indexes before [opening signup](docs/setup-guide.md#signup-and-email-recovery).

4.  **Run the development server**:
    ```bash
    pnpm run dev
    ```

Open [http://localhost:9000](http://localhost:9000) with your browser to see the result.
If the deployment uses a public origin or tunnel, open the saved
`NEXT_PUBLIC_APP_URL` instead; preserve that origin when the server listens locally.

For the experimental [Cloudflare Workers runtime](docs/cloudflare-workers.md#build-settings-and-runtime-secrets),
configure build settings and Worker secrets separately.

## Docker Compose self-hosting

Set the public origin and keep `NEXT_PUBLIC_ENABLE_BILLING=false` before building.
Next.js compiles public settings into the browser bundle, so rebuild after
changing them.

The optional bundled MinIO backend uses archived community source with known vulnerabilities. Use it for isolated local testing. Use maintained S3-compatible storage for production. [Release notes and advisories](docs/releases.md#storage-and-image-provenance)

Docker self-host quickstart:

```bash
if [ ! -e .env ]; then cp .env.example .env; fi
# Apply the Docker Compose settings listed at the top of .env.example.
# Set BETTER_AUTH_SECRET, CRON_SECRET, ADMIN_EMAILS, and MinIO credentials.
# Configure every required field for any optional integration you enable.
docker compose --profile selfhost up --build -d
docker compose --profile selfhost ps -a
```

Compose initializes MongoDB and creates the private MinIO bucket before
starting the app. Check that `db-init` and `minio-init` both exited with code 0,
then open [http://localhost:3000](http://localhost:3000). App health checks
MongoDB connectivity only. For audio-only storage, disable automatic
transcription in **Settings → Processing** before the first upload. Test upload
and playback, then test transcription if configured. [First sign-in checks](docs/setup-guide.md#first-sign-in-and-deployment-check)

For external MongoDB and storage, initialize the database and start the app
and scheduler with the [external services recipe](docs/setup-guide.md#external-mongodb-and-storage).

Ports bind to loopback by default. Put an HTTPS reverse proxy or tunnel in front of the app and any local storage endpoint browsers need to reach. Configure SMTP or Resend before opening signup to other people. [Remote access and external storage](docs/setup-guide.md)

For semantic search, follow [Search setup](docs/setup-guide.md#search-setup):
`db:init` prints the Search index definitions but does not create them.
The bundled MongoDB service supports ordinary keyword search; vector search
needs a search-enabled deployment and the `recording_passages_vector_search` index.

See the [repository documentation index](docs/README.md) for deployment and maintenance references.
