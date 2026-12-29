# Self-host Callery

Run Callery on your infrastructure for a personal archive or a
[small team](small-team-setup.md). Keep `NEXT_PUBLIC_ENABLE_BILLING=false`.
Self-hosting requires MongoDB and private S3-compatible storage. You can add
transcription, AI search, email delivery and Google integrations as needed.

## Choose how to run it

- **For an isolated local trial.** [Docker Compose with bundled
  services](#bundled-mongodb-and-minio) runs the app, MongoDB, MinIO and a
  scheduler. Compose creates the database and private bucket on first startup.
  You can do the whole setup on one machine with Docker Engine or Docker
  Desktop and Compose v2.20 or later. The build images provide Node.js, pnpm
  and Go.
- **[Docker Compose with external services](#external-mongodb-and-storage)**
  runs the app and scheduler in Docker. Use your own MongoDB and S3-compatible
  storage, or follow the steps to [create an Atlas cluster](#create-a-mongodb-atlas-cluster)
  and [an R2 bucket](#create-a-cloudflare-r2-bucket).
- **[Native Node.js](#quickstart-self-host-without-docker)** uses a separately
  provisioned MongoDB server and bucket. Use Node.js
  `24.23.0` from `.nvmrc` and pnpm `12.28.0` from `package.json`. Check with
  `node --version` and `pnpm --version`. If you use Corepack, run
  `corepack enable pnpm` or use `corepack pnpm` in place of `pnpm`.

The bundled MongoDB version is 8.0.38. It supports ordinary recording and
contact search. For semantic search, choose a [search-enabled MongoDB deployment](#search-setup)
before importing recordings. Callery has no Qdrant integration.

| Installation | When to initialize MongoDB | Background work |
| --- | --- | --- |
| Bundled Compose | The `selfhost` profile runs `db-init` on startup. Check both setup containers before signup. | Included `cron` service |
| Compose with external services | Run the one-shot `db-init` container or use Node before starting the app. | Enable the `scheduler` profile |
| Native Node.js | Run `pnpm run db:init` before starting the app. | Configure an [HTTP scheduler](cron-jobs.md) |

These three paths work without Cloudflare Queues or a payment account.

## Prepare the checkout and environment

Run the commands in this guide from the root of the [Callery repository](https://github.com/virusz4274/callery).
For a fresh checkout, clone the repository and enter the directory.

```bash
git clone https://github.com/virusz4274/callery.git
cd callery
```

Create `.env` from `.env.example` on a new installation. Keep your existing
`.env` and update individual settings for an upgrade.

```bash
if [ ! -e .env ]; then cp .env.example .env; fi
openssl rand -hex 32
```

Run the secret-generation command separately for each secret. Save the values
in `.env` or your deployment's secret store. Keep `.env` private.

| Setting | What to enter |
| --- | --- |
| `NEXT_PUBLIC_ENABLE_BILLING` | `false` |
| `NEXT_PUBLIC_APP_URL` | The exact browser origin without a trailing slash. The default is `http://localhost:9000` for native development. The bundled Compose recipe uses `http://localhost:3000`. Use your public HTTPS origin for a remote deployment or tunnel. |
| `BETTER_AUTH_SECRET` | A randomly generated secret of at least 32 characters. Preserve it across deploys. |
| `ADMIN_EMAILS` | The email address for your first administrator. Separate multiple addresses with commas. |
| `MONGODB_URI` | A MongoDB connection string including the application database name. See the bundled example or [external MongoDB setup](#external-mongodb). |
| `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` | The S3 endpoint, credentials and private bucket from a [storage recipe](#storage-recipes). |
| `CRON_SECRET` | A second randomly generated secret used by [scheduled jobs](cron-jobs.md). Set it for deployed instances and the Compose scheduler. |
| `EMAIL_PROVIDER` | Use [SMTP or Resend](#email) for a deployed instance. Reserve `none` for private testing, where email addresses verify implicitly and password recovery is unavailable. |

The public origin controls cookie handling, callbacks, email, and share links.
It can be an HTTPS tunnel or reverse proxy while the server listens on a local
port. Forward the public host and protocol and keep the app, OAuth and webhook
URLs on the configured origin. Set `NEXT_PUBLIC_*` before building and rebuild
after changing a public setting.

## Quickstart (self-host with Docker Compose)

### Bundled MongoDB and MinIO

Use this recipe for isolated local testing. The bundled MinIO server has known
vulnerabilities and its community repository is archived. For production, use
[external MongoDB and storage](#external-mongodb-and-storage) with an actively
maintained S3-compatible service such as Cloudflare R2 or AWS S3.
[Storage image provenance and limitations](releases.md#storage-and-image-provenance)

1. [Prepare the checkout and `.env`](#prepare-the-checkout-and-environment).
   Set `ADMIN_EMAILS` to your address. Generate a separate random value for
   each of `BETTER_AUTH_SECRET` and `CRON_SECRET`. Choose a MinIO access key and
   a strong secret key (at least eight characters each) for `R2_ACCESS_KEY_ID`
   and `R2_SECRET_ACCESS_KEY`. For a private local trial you can use
   `EMAIL_PROVIDER=none`.
2. Apply these settings in `.env` for a localhost install. The MongoDB and
   MinIO hostnames refer to services in Compose.

   ```dotenv
   NEXT_PUBLIC_ENABLE_BILLING=false
   NEXT_PUBLIC_APP_URL=http://localhost:3000
   MONGODB_URI=mongodb://mongo:27017/callery
   R2_ENDPOINT=http://minio:9000
   R2_BUCKET_NAME=callery
   S3_REGION=us-east-1
   S3_FORCE_PATH_STYLE=true
   S3_PUBLIC_ENDPOINT=http://localhost:9000
   ```

3. Start the Compose services and check their status.

   ```bash
   docker compose --profile selfhost up --build -d
   docker compose --profile selfhost ps -a
   ```

   Compose starts MongoDB and MinIO, initializes the database and creates the
   bucket. Check that `db-init` and `minio-init` each show `Exited (0)`,
   `app` is healthy and `cron` is running. Check these results before signup
   even if the app already responds. If startup fails, inspect
   `docker compose --profile selfhost logs db-init minio-init app cron`.
4. Open `http://localhost:3000/signup`, sign up with the address you set in
   `ADMIN_EMAILS`, and run the [first sign-in and upload checks](#first-sign-in-and-deployment-check).

The bundled MongoDB lives on the Compose network. Keep that database private.
Keep the default loopback bindings for the app and MinIO. If a port is in use,
choose an available `APP_PORT` (default 3000), `MINIO_API_PORT` (9000), or
`MINIO_CONSOLE_PORT` (9001). Update the corresponding browser-facing URL when
it uses that port. Give each local installation a distinct Compose project name.

### External MongoDB and storage

Provision the [external MongoDB](#external-mongodb) and [private bucket](#storage-recipes)
first. For Atlas and R2, follow the [cluster](#create-a-mongodb-atlas-cluster)
and [bucket](#create-a-cloudflare-r2-bucket) creation steps. Use the resulting
settings in `.env` and set `NEXT_PUBLIC_APP_URL` to `http://localhost:3000` or
your deployed app's HTTPS origin. The app container must be able to reach both
services. First build the one-shot initialization image and preview the changes
without starting the bundled services.

```bash
docker compose --profile selfhost run --build --rm --no-deps db-init pnpm run db:init --dry-run
```

Review the [initialization report](#initialize-the-database). Confirm the
target and mode, then initialize and repeat the preview.

```bash
docker compose --profile selfhost run --rm --no-deps db-init
docker compose --profile selfhost run --rm --no-deps db-init pnpm run db:init --dry-run
```

Once there are no missing plans or ordinary indexes, start the app and scheduler.
If you initialized and verified the database on the host, start here.

```bash
docker compose --profile scheduler up --build -d
docker compose --profile scheduler ps -a
```

The `scheduler` profile runs the app and cron sidecar. Create the external
bucket before the first upload. Keep `NEXT_PUBLIC_ENABLE_BILLING=false` for
self-hosting. When changing public configuration, rebuild with `--build`.
Compose reads runtime settings from the deployment's `.env` file, which is
excluded from the Docker build context.

The initialization container must also reach MongoDB. If a local MongoDB
server cannot be reached from that container, run initialization on the host
with a host-reachable `MONGODB_URI` in that command's environment. Keep the
app's saved URI set to its container-reachable address.

## Quickstart (self-host without Docker)

Prepare an [external MongoDB database](#external-mongodb) and a
[private bucket](#storage-recipes). Fill in their settings in `.env`, then
install dependencies, initialize the database, and start the dev server.

```bash
pnpm install --frozen-lockfile
pnpm run db:init --dry-run
```

Review the [initialization report](#initialize-the-database) before applying.

```bash
pnpm run db:init
pnpm run db:init --dry-run
```

Confirm no missing plans or indexes remain. For development, run

```bash
pnpm run dev
```

For local development, open `http://localhost:9000`. For a deployment or tunnel,
open the saved `NEXT_PUBLIC_APP_URL`.

### Native production

Set the public HTTPS origin before building. The following Bash commands build
and start the standalone server behind a reverse proxy on the same host.

```bash
pnpm run build
cp -R public .next/standalone/
cp -R .next/static .next/standalone/.next/
HOSTNAME=127.0.0.1 PORT=9000 node --env-file=.env .next/standalone/server.js
```

Use the same build, asset-copy and server entry point on other platforms. Set
`HOSTNAME` and `PORT` through your service manager if it starts the server.
The example assumes literal values in `.env`. If you use variable expansion,
pass the resolved settings in the process environment. Keep this build output
private because Next.js can copy loaded environment files into
`.next/standalone`. For an artifact you intend to share, build in a clean
checkout with only public build settings and inject secrets at runtime.
Give the reverse proxy the internal address and keep `NEXT_PUBLIC_APP_URL`
set to the public origin.
Run the app under your usual process supervisor and configure an external
[scheduler](cron-jobs.md) to call its authenticated routes.

## External MongoDB

Use a MongoDB server you operate or create a cluster in Atlas. For an existing
local MongoDB server, supply its reachable connection string and include the
database name in the path, for example `mongodb://127.0.0.1:27017/callery` when
the app and MongoDB run on the same host outside Docker.

### Create a MongoDB Atlas cluster

1. In your Atlas organization, select a project or use **Projects → New
   Project** to create one. [Create an Atlas project](https://www.mongodb.com/docs/atlas/tutorial/manage-projects/#create-a-project)
2. Open **Clusters** in the project and create a cluster. Choose a tier and a
   region near the app host. The **Free** tier is enough for an initial trial.
   Use a cluster name of your choice, such as `callery-selfhost`.
   [Create a cluster](https://www.mongodb.com/docs/atlas/tutorial/create-new-cluster/?interface=atlas-ui)
3. In **Database & Network Access → Database Users**, add a password-authenticated
   database user for Callery. Under **Specific Privileges**, grant `readWrite`
   on database `callery` and leave the collection blank.
   Save its password in your secret store. [Configure database users](https://www.mongodb.com/docs/atlas/security-add-mongodb-users/)
4. In the project's **IP Access List**, add the public outbound IP of the app
   host. Also allow the host that will run `db:init` if it connects from a
   separate IP. [Configure the Atlas IP access list](https://www.mongodb.com/docs/atlas/security/ip-access-list/)
5. On the cluster, select **Connect → Drivers → Node.js** and copy the
   `mongodb+srv://` URI. Fill in your database username and password and
   include `/callery` before the query string. Percent-encode any reserved
   characters in the username or password. Keep the parameters Atlas supplied.
   Save the resulting URI as `MONGODB_URI` in your private `.env`.
   [Connect with a driver](https://www.mongodb.com/docs/atlas/driver-connection/)

```dotenv
MONGODB_URI=mongodb+srv://<database-user>:<encoded-password>@<atlas-host>/callery?retryWrites=true&w=majority
```

The cluster name and database name are separate. The app creates the database
and collections during initialization.

### Initialize the database

There is one initializer. Its only CLI option is `--dry-run`. The Node CLI
reads the process environment first and fills missing settings from the root
`.env`. Use the same named database as the app, for example `/callery` before
the URI query string. An omitted database name can send writes to `test`.
Check for exported environment variables overriding the intended settings.

| `NEXT_PUBLIC_ENABLE_BILLING` | Report `mode` | Onboarding and catalog checks |
| --- | --- | --- |
| `false` or unset | `self-hosted` | Any active default plan is valid. The catalog field reads `disabled`. |
| `true` | `managed` | The active Free Trial must be the default. The initializer checks the saved offer catalog for the configured payment environment. |

Only the exact string `true` enables billing. Set the same value for
initialization, app build and runtime. Compose profiles select services.
The billing setting selects the checks. Switching the setting does not
convert accounts or rewrite an existing default plan.

1. For an external database, preview with `pnpm run db:init --dry-run` or the
   [one-shot container](#external-mongodb-and-storage). Check `mode`, `catalog`,
   `errors` and `indexes.conflicts` before continuing. Both error lists should
   be empty. Resolve a conflicting index, duplicate settings or an invalid
   default plan before retrying.
2. An empty database should show `settings` as `create` and six keys in
   `plans.create` — `free-trial`, `standard`, `pro`, `lifetime`, `internal`
   and `custom`. Both modes include three priced templates in
   `plans.pricingToInsert`. These are [installation defaults](data-model.md#plans).
   Seeding them creates no purchase, payment authorization or published offer.
3. Apply with `pnpm run db:init` or the one-shot container. This creates missing
   ordinary indexes, plans and shared settings. The bundled Compose profile
   already performs this step. Inspect its output with
   `docker compose --profile selfhost logs db-init`.
4. Repeat the dry run. Expect `settings` to be `preserve`, with empty
   `plans.create`, `plans.pricingToInsert` and `indexes.missing`. Existing
   settings and plans are preserved on reruns. Review `plans.differences` for
   local customizations. The [optional search indexes](#search-setup) are
   checked separately.

Email signup requires saved system settings and an active **Default Plan**
even with billing disabled. Fresh installations allow signups and use the
Free Trial template. Its one-time allowance is 30 weighted transcription
minutes and 100 MiB of storage for 30 days. Self-hosts can select any active
plan in **Admin → Settings**.
With billing disabled, plan allowances and trial deadlines do not restrict uploads
or transcription.

## First sign-in and deployment check

1. Check `GET /api/health` at the configured app origin. HTTP 200 confirms that
   MongoDB answered a ping. It can pass on an empty database. HTTP 503 means
   the ping failed.
2. Sign up with one of the `ADMIN_EMAILS` addresses, verify it when email
   delivery is configured, and open `/admin`. Bootstrap access applies after
   authentication. Keep a deployment using `EMAIL_PROVIDER=none` private.
   Use **Admin → Settings → Allow New Signups** to control further registrations.
   If registration fails or the link never arrives, see [Signup and email recovery](#signup-and-email-recovery).
3. For audio-only use, turn off automatic transcription in **Settings →
   Processing** before uploading a small sample. Upload it, play it and search
   for it by filename. This checks object storage and browser access in addition
   to MongoDB.
4. Verify the [scheduled jobs](cron-jobs.md). Request a sample export and check
   that it completes and downloads.
5. If you configured email delivery, check password-reset mail. If you
   configured transcription, process the sample. For Soniox or ElevenLabs,
   also test a recording over five minutes to confirm the
   [callback](#transcription-providers) arrives. Delete the test recordings
   when you finish.

## External API and MCP connections

See the [integration API](integration-api.md) and
[AI assistant connection instructions](mcp-platforms.md) for connecting clients.
Each app instance exposes its live contract at `/api/v1/openapi.json` and credential controls in
**Settings → Integrations**. New mobile and CRM clients use `/api/v1` with a named
API key or an OAuth access token for that API resource. AI clients use `/mcp/v1`; their OAuth
resource must match that full public URL. Do not change the saved public origin
to a server listening address while configuring either integration.

Callery's Better Auth provider owns `/api/auth/oauth2/*`, including authorization,
token, refresh/revocation, and registration operations. The issuer is the public
origin plus `/api/auth`; discovery is exposed at
`/.well-known/oauth-authorization-server/api/auth` (with a root discovery alias).
Protected-resource metadata is at
`/.well-known/oauth-protected-resource/api/v1` and
`/.well-known/oauth-protected-resource/mcp/v1`. Keep those routes and the MCP
endpoint reachable from the client's cloud service through the same trusted
HTTPS origin. OAuth sign-in/consent is separate from optional Google sign-in and
Contacts authorization.

Run `pnpm db:init` as part of deployment to establish the provider/integration
indexes; no replacement deployment environment file is needed. Preserve the auth
secret and persisted signing keys during upgrades. Use the client setup and
publication checklists in [AI assistant connections](mcp-platforms.md). Platform
account/device tests and public directory approval are not implied by a locally
reachable endpoint. For native clients, direct resumable storage uploads must be
advertised by capabilities; otherwise honor the bounded form-upload limit.

## Optional website origin

Set `NEXT_PUBLIC_MARKETING_URL` before building if you also operate a separate
website with the informational pages. By default, documentation links point to
the GitHub guides and support uses
[GitHub Issues](https://github.com/virusz4274/callery/issues).

## Storage recipes

The app speaks plain S3 (`R2_ENDPOINT`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`) plus three knobs:

*   `S3_REGION` (default `auto` — right for R2; MinIO/AWS want `us-east-1`-style).
*   `S3_FORCE_PATH_STYLE=true` for MinIO and most S3 clones
    (`http://host:9000/bucket/key`); R2/AWS use virtual-hosted style (`false`/unset).
*   `S3_PUBLIC_ENDPOINT` — the URL the **browser** uses for presigned playback.
    Set it whenever the browser reaches storage at a different address than the
    server (e.g. server: `http://minio:9000`, browser: `http://localhost:9000`).
    URLs are *signed* with this host; omit it when both use the same address.

**Bundled MinIO for isolated testing** (Compose `selfhost` profile) uses
`R2_ENDPOINT=http://minio:9000`, `S3_REGION=us-east-1`,
`S3_FORCE_PATH_STYLE=true`, `S3_PUBLIC_ENDPOINT=http://localhost:9000`
(see the Docker Compose recipe in `.env.example`); the bucket is created on first start.
MinIO root credentials come from environment variables at startup. If you rotate
them, recreate the affected containers and update clients using those credentials;
preserve the `minio-data` volume. See
[MinIO's configuration reference](https://github.com/minio/minio/blob/master/docs/config/README.md).

**External MinIO** (if you run it yourself outside compose):

Run your S3-compatible storage separately, listening on host port 9000, and
create the private `callery` bucket using its administration tools. For a service
on the Docker host, use `R2_ENDPOINT=http://host.docker.internal:9000`,
`S3_REGION=us-east-1`, `S3_FORCE_PATH_STYLE=true`, and
`S3_PUBLIC_ENDPOINT=http://localhost:9000`. Compose adds the host gateway mapping
for Linux. On Linux, storage must listen on an address reachable from the Docker
bridge, rather than only 127.0.0.1. If storage is instead a container on the
app's Docker network, use its service name for `R2_ENDPOINT`.

Native development also uses port 9000. When storage runs on the same host,
choose an available storage port and update both endpoint URLs accordingly.

`S3_PUBLIC_ENDPOINT` must also be reachable by hosted transcription services
when they fetch audio by URL. For Soniox/ElevenLabs, localhost playback URLs
cannot be fetched by their servers; use a reachable HTTPS storage endpoint.
Gemini and local Whisper download audio through the app using `R2_ENDPOINT`;
browser playback uses `S3_PUBLIC_ENDPOINT`. Those hosts may differ.

**AWS S3**. Create a private bucket and grant the app credential object
read/write/delete and multipart upload access to that bucket. Use its regional
S3 API endpoint, set `S3_REGION` to that region, keep
`S3_FORCE_PATH_STYLE=false` and leave `S3_PUBLIC_ENDPOINT` blank.

### Create a Cloudflare R2 bucket

If R2 is new to your Cloudflare account, activate it from **R2 → Overview**.
[Enable R2](https://developers.cloudflare.com/r2/get-started/)

1. In the Cloudflare dashboard, open **Storage & databases → R2 → Overview**
   and select **Create bucket**. Name it something like `callery-recordings`.
   Keep the bucket private and leave its custom domains and `r2.dev` access disabled.
2. In **R2 → Overview**, open **API Tokens → Manage**. Create a token with
   **Object Read & Write** access limited to your new bucket. Copy the
   **Access Key ID**, **Secret Access Key**, and **S3 API endpoint** from the
   confirmation page into your deployment configuration. [R2 S3 setup](https://developers.cloudflare.com/r2/get-started/s3/)
3. Set the values below in your private `.env`. Use the account-level S3 API
   endpoint for `R2_ENDPOINT` and put the bucket name in `R2_BUCKET_NAME`.
   Callery signs upload and playback URLs using the S3 API endpoint.
   [R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)

   ```dotenv
   R2_BUCKET_NAME=callery-recordings
   R2_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
   R2_ACCESS_KEY_ID=<access-key-id>
   R2_SECRET_ACCESS_KEY=<secret-access-key>
   S3_REGION=auto
   S3_FORCE_PATH_STYLE=false
   S3_PUBLIC_ENDPOINT=
   ```

4. Open your bucket's **Settings → CORS Policy → Add CORS policy** and paste
   the [JSON policy below](#browser-access-and-lifecycle), using your app's
   origin. Use **Settings → Object Lifecycle Rules** for the staging and
   incomplete-upload cleanup rules described there.

### Browser access and lifecycle

For direct uploads and playback across origins, allow your exact app origin
in the bucket CORS policy. Replace the example origin with the configured
`NEXT_PUBLIC_APP_URL`. Cloudflare R2 and AWS S3 accept this rule structure.

```json
[
  {
    "AllowedOrigins": ["https://callery.example.com"],
    "AllowedMethods": ["GET", "HEAD", "PUT"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"]
  }
]
```

Use your provider's equivalent for other S3-compatible services. Avoid rewriting
the storage host or path at a reverse proxy because both are part of the URL
signature. Uploads can fall back to the app proxy, so allow at least 8 MiB
request bodies through any reverse proxy in front of the app.
[R2 CORS settings](https://developers.cloudflare.com/r2/buckets/cors/),
[AWS S3 CORS settings](https://docs.aws.amazon.com/AmazonS3/latest/userguide/ManageCorsUsing.html)

Configure provider-side lifecycle rules to expire
`_staging/` objects and abort incomplete multipart uploads after 48 hours.
The bundled initializer creates the bucket but does not install these rules.
Ingestion cron separately expires application upload sessions after 24 hours.
[R2 lifecycle settings](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)

## Transcription providers

`TRANSCRIPTION_PROVIDER` sets the instance default. Users can choose from
configured providers in **Settings → Processing** when company policy permits.

| Provider | Configuration |
| --- | --- |
| `soniox` (default) | Set `SONIOX_API_KEY`. Set `SONIOX_MODEL_ID` to a model your account supports. Callery defaults to `stt-async-v6`. [Soniox models](https://docs.soniox.com/stt/models) |
| `elevenlabs` | Set `ELEVENLABS_API_KEY`. `ELEVENLABS_MODEL_ID` defaults to `scribe_v3`. Choose a supported batch model for your workspace. [ElevenLabs models](https://elevenlabs.io/docs/overview/models) |
| `gemini` | Set `GOOGLE_GENERATIVE_AI_API_KEY`. `GEMINI_MODEL_TRANSCRIPTION` defaults to `gemini-3.8-flash`. |
| `openai_compat` | Set `TRANSCRIPTION_COMPAT_BASE_URL` (including `/v1`) and `TRANSCRIPTION_COMPAT_MODEL`. Set `TRANSCRIPTION_COMPAT_API_KEY` if the server requires it. |

Soniox and ElevenLabs fetch audio from signed storage URLs. Self-hosted
recordings over five minutes use callbacks when the corresponding webhook
secret is set. The callback endpoint must be publicly reachable over HTTPS.

For calls over 30 minutes that need speaker labels and word timestamps, use
Soniox or ElevenLabs. Soniox Async supports up to 5 hours per file. ElevenLabs
documents up to 15 hours in standard mode. Callery sends each recording as one
file and caps transcription files at 2 GiB. Split files that exceed a limit
before uploading them for transcription. [Soniox Async limits](https://docs.soniox.com/stt/async/limits-and-quotas) · [ElevenLabs transcription limits](https://elevenlabs.io/docs/overview/capabilities/speech-to-text)

- **Soniox**. When creating `SONIOX_API_KEY`, leave **Full access** off and set
  **Speech-to-text, async** to **Write**. Leave all other permissions at
  **No Access**, including **Files**, **Usage and limits**, and **Model listing**.
  Write covers creating jobs, fetching transcripts, and deleting completed jobs.
  Callery supplies a signed audio URL and tracks its own usage in Admin.
  [Soniox API key permissions](https://docs.soniox.com/authentication/api-key-permissions#permissions)

  Generate a random `SONIOX_WEBHOOK_SECRET` and store it in the app's runtime
  configuration. Callery sends the `/api/webhooks/soniox` callback URL and the
  `X-Soniox-Secret` header settings with each asynchronous request. Soniox
  associates the callback with that job automatically.
  [Soniox webhooks](https://docs.soniox.com/stt/async/webhooks)
- **ElevenLabs**. Turn on **Restrict Key** and set **Speech to Text** to
  **Access**. Leave all other API permissions at **No Access**. Store the key
  as `ELEVENLABS_API_KEY`.
  [ElevenLabs API key restrictions](https://elevenlabs.io/docs/api-reference/authentication)

  In the ElevenLabs **Webhooks** dashboard, register
  `https://your-app.example.com/api/webhooks/elevenlabs` using your app's
  public origin. Select only **Transcription completed**. The standard
  **Add endpoint** dialog uses HMAC signing. If the dashboard offers a choice,
  select **HMAC**. **Redact fields** is optional and affects only delivery logs.

  Copy the signing secret ElevenLabs generates when you create the endpoint
  into `ELEVENLABS_WEBHOOK_SECRET` in your private `.env` or runtime secret
  store. Set `ELEVENLABS_WEBHOOK_ID` to the endpoint ID to direct Callery's
  results to that registration. Verify delivery with a synthetic recording
  longer than five minutes.
  [ElevenLabs speech-to-text webhooks](https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/batch/webhooks) ·
  [Signing secret](https://elevenlabs.io/docs/eleven-api/resources/webhooks#authentication)

[Soniox](https://docs.soniox.com/stt/async/webhooks) retries failed deliveries
automatically for a short time. [ElevenLabs](https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/batch/webhooks)
requires retries to be enabled for the endpoint. Those retries cover connection
errors, 5xx responses, 408 and 429. Callery rejects ElevenLabs webhook bodies
over 4 MiB with 413 before matching an attempt. ElevenLabs won't retry that
response. Check the delivery history and follow [missing callback recovery](transcription-batches.md#usage-and-failures)
before resubmitting audio.

Soniox and ElevenLabs support word timestamps and speaker labels.
For Gemini, set `GEMINI_MODEL_TRANSCRIPTION=gemini-3.5-transcribe` to enable
both features in verbatim mode. [Gemini 3.5 Transcribe](https://aistudio.google.com/docs/models/gemini-3.5-transcribe)
limits this configuration to 30 minutes per recording. For longer recordings
on a self-hosted Gemini installation, `gemini-3.8-flash` (the default) uses
prompted timestamps and speaker labels, which can be less precise.

To offer automatic transcription of longer recordings while keeping Gemini
3.5 Transcribe as the default, configure the API key and webhook secret for
ElevenLabs or Soniox using the steps above. Verify delivery to the public HTTPS
callback before relying on it. In **Settings → Processing**, turn on
**Auto-Transcribe**, select Gemini, choose a provider under **Recordings over
30 minutes** and save. The choice is personal and starts at **Keep audio only**.
Company archives continue to use the administrator's provider and model.
The automatic route accepts up to 10 hours with ElevenLabs or 5 hours with
Soniox, subject to the 2 GiB transcription limit. See the
[user guide](user-guide.md#weighted-transcription-minutes) for weighting.

Google's [Gemini Transcribe 1 migration guide](https://aistudio.google.com/docs/models/gemini-transcribe-1#migrating)
describes a newer model. Callery currently selects its native transcription
path only for `gemini-3.5-transcribe`. Setting `gemini-transcribe-1` alone
would send the recording through the prompted path.

For fully self-hosted transcription, `openai_compat` uses a Whisper-compatible
server and supports word timestamps without speaker labels.

### Self-hosted transcription weights

The self-hosted defaults for `TRANSCRIPTION_PRICING_JSON` are
`{"soniox":1,"elevenlabs":5,"gemini":0.5,"openai_compat":0.1}`. Set positive
numbers for the providers you want to change. Values saved in **Admin →
Settings → Transcription Billing** take precedence over the environment.
Fresh installations inherit the environment defaults.

Check the effective weight in **Settings → Processing** or the transcription
provider picker. For each accepted transcription, Callery rounds the audio
duration up to a 15-second block, multiplies by the provider weight and rounds
up to a whole second. With the defaults, 16 seconds of audio count as 30 seconds
for Soniox, 150 for ElevenLabs, 15 for Gemini or 3 for a compatible server.
With billing disabled, these weights affect usage reports. Your provider sets
its own prices.

## Text AI (summaries, transliteration, embeddings)

`AI_PROVIDER` selects the backend: `gemini` (default, one
`GOOGLE_GENERATIVE_AI_API_KEY` serves transcription, summaries,
transliteration, and embeddings) or `openai_compat` (any OpenAI-API chat +
embeddings server: `OPENAI_COMPAT_BASE_URL` with `/v1`, `OPENAI_COMPAT_API_KEY`
if needed, `OPENAI_COMPAT_CHAT_MODEL`, `OPENAI_COMPAT_EMBEDDING_MODEL`).

All Gemini features have independent server-side model settings:

| Feature | Environment variable | Default when blank or unset |
| --- | --- | --- |
| Audio transcription | `GEMINI_MODEL_TRANSCRIPTION` | `gemini-3.8-flash` |
| Summary | `GEMINI_MODEL_SUMMARY` | `gemini-3.8-flash` |
| Transliteration | `GEMINI_MODEL_TRANSLITERATION` | `gemini-3.8-flash` |
| Embeddings / semantic search | `GEMINI_MODEL_EMBEDDING` | `gemini-embedding-001` |

This example uses the dedicated transcription model, Flash-Lite for text, and
Embedding 2 with the 3072-dimensional index shown below.

```dotenv
GEMINI_MODEL_TRANSCRIPTION=gemini-3.5-transcribe
GEMINI_MODEL_SUMMARY=gemini-3.5-flash-lite
GEMINI_MODEL_TRANSLITERATION=gemini-3.5-flash-lite
GEMINI_MODEL_EMBEDDING=gemini-embedding-2
SEARCH_EMBEDDING_DIMENSIONS=3072
```

Summary and transliteration settings do not change the audio model. Restart the
app after editing `.env` (recreate the app container for Docker deployments).
Changing summary/transliteration models does not change the embedding dimensions.

Choose models available to your API key and check Google's
[deprecations guide](https://aistudio.google.com/docs/deprecations) for model-specific
access restrictions, retirement dates and automatic routing changes.
Changing the embedding model requires re-embedding recordings and matching the
Atlas vector index dimensions. The model settings do not expose Gemini's full
generation API: task prompts, response formats, and native transcription options
are defined in code.

To use Gemini Embedding 2, set `GEMINI_MODEL_EMBEDDING=gemini-embedding-2` and
`SEARCH_EMBEDDING_DIMENSIONS` to a supported output width that matches your Atlas
index. Callery applies separate retrieval instructions to queries and passages
for this model. [Gemini embedding models](https://aistudio.google.com/docs/embeddings#task-types-embeddings-2)

Callery uses the Google Gen AI JavaScript SDK with the Gemini Developer API
`v1beta` endpoint for native audio transcription. This version supports the
speaker and timestamp configuration used by `gemini-3.5-transcribe`.
[Gemini API versions](https://aistudio.google.com/api-reference/api-versions)

Fully-local example: [Ollama](https://ollama.com) with a chat model plus an
embedding model covers summaries, transliteration, and embeddings; pair it
with a Whisper-API server (e.g. Speaches, faster-whisper-server) for
transcription and the whole pipeline runs offline. Base URLs must include the
version path (`http://localhost:11434/v1`, not the bare host).
These servers are operator-run (not bundled in compose); point the *_COMPAT_* variables at them.

In Docker, replace localhost with `host.docker.internal` for AI servers running
on the host, or use their service names on a shared Docker network. Both AI
servers must be reachable from the app container. They are not bundled here.

## Search setup

Choose one path for either billing mode.

- **Keyword search only.** Complete database initialization, upload a small
  recording and search by filename. The bundled Compose setup supports this
  path without an embedding key or a vector database.
- **AI search by meaning.** Use MongoDB Atlas with Vector Search or a
  [self-managed search deployment](https://www.mongodb.com/docs/search/self-managed/current/).
  The app stores and queries passages in MongoDB. A Qdrant server cannot
  supply this index. The bundled MongoDB container runs without `mongot`.

For AI search, complete the steps below before importing the library.

1. Configure [text AI](#text-ai-summaries-transliteration-embeddings) and the
   dimension count. For the Gemini example in `.env.example`, set
   `AI_PROVIDER=gemini`, supply `GOOGLE_GENERATIVE_AI_API_KEY` securely, and
   use `GEMINI_MODEL_EMBEDDING=gemini-embedding-2` with
   `SEARCH_EMBEDDING_DIMENSIONS=3072`. Confirm that your account has model
   access. Keep the same model and width for indexing and querying.
2. [Initialize the named database](#initialize-the-database). The initializer
   creates the `recording_passages` collection through its ordinary indexes.
   Supply the same model and dimensions to the CLI if using its printed JSON.
3. Create the [passage vector index](#required-passage-vector-index) in that
   database. Wait for it to become queryable. The separate
   [full-text index](#optional-full-text-index) is optional.
4. Start the app and its [scheduled work](cron-jobs.md). Verify the index in
   Admin, then test a transcript using the [readiness checks](#verify-readiness-and-stored-embeddings).
   A real transcription or embedding request can incur provider charges.

Ordinary recording and contact searches query MongoDB before pagination, within
the authenticated account. Recording text search covers transcript text,
summaries, contact names, numbers, filenames and tags; contacts search covers
names, numbers, companies and job titles. These searches work without Search
indexes. The recording page uses MongoDB regex queries; `/api/recordings` also
tries the optional full-text index before regex fallback.

AI search combines lexical matches with vectors from the complete saved
transcript, divided into overlapping passages. Each passage keeps its source
segment references and real timestamps when available.

### Required passage vector index

Set up the embedding provider/model before processing recordings. The default
`gemini-embedding-001` profile uses 3072 dimensions. Set
`SEARCH_EMBEDDING_DIMENSIONS` explicitly for other embedding models.

When switching to `gemini-embedding-2`, set `SEARCH_EMBEDDING_DIMENSIONS=3072`
to reuse an existing index that matches the definition below. If you choose a
different width, set the index's `numDimensions` to match. Then regenerate the
saved passage vectors so both queries and passages use the new model.
[Google embedding migration](https://aistudio.google.com/docs/embeddings#migration)

In Atlas, open **Search & Vector Search** for the cluster. Choose **Create
Search Index**, select **Vector Search** and use the JSON editor. Choose the
database named in `MONGODB_URI` and the `recording_passages` collection.
Name the index `recording_passages_vector_search`. If it already exists, check
its definition before making changes. Paste the JSON below, replacing
`3072` with your embedding width. Keep every filter field.

```json
{
  "fields": [
    { "type": "vector", "path": "vector", "numDimensions": 3072, "similarity": "cosine" },
    { "type": "filter", "path": "owner" },
    { "type": "filter", "path": "profileId" },
    { "type": "filter", "path": "contactId" },
    { "type": "filter", "path": "recordedAt" },
    { "type": "filter", "path": "isArchived" },
    { "type": "filter", "path": "isStarred" },
    { "type": "filter", "path": "normalizedTags" },
    { "type": "filter", "path": "published" }
  ]
}
```

In Atlas, review and create the index. Follow the
[MongoDB Vector Search setup](https://www.mongodb.com/docs/vector-search/indexes/vector-search-type/)
for your deployment.

**Shell alternative.** On a [compatible deployment](https://www.mongodb.com/docs/manual/reference/method/db.collection.createSearchIndex/)
with Vector Search enabled, save the JSON above as `callery-vector-index.json`.
Start `mongosh` in that directory with an account allowed to create search
indexes. Check `db.getName()` against the app's database name before running
this command. Skip it if you already created the index in Atlas.

```javascript
db.recording_passages.createSearchIndex(
  "recording_passages_vector_search",
  "vectorSearch",
  JSON.parse(require("fs").readFileSync("callery-vector-index.json", "utf8"))
)
```

Wait until the index is [queryable](#verify-readiness-and-stored-embeddings)
before testing AI search. A successful create command starts the index build.

Passage indexing runs as checkpointed enrichment after transcription. Saved vectors and
provider receipts are stored outside the recording document. Partial indexing
can resume without retranscribing audio; only complete generations are published.
Changing the embedding profile requires regenerating matching passage vectors
before those recordings become eligible for semantic matching.

For existing transcripts or an embedding-profile change, open **Recordings → AI
search → Index saved transcripts**. Apply contact/date filters if needed, select
**Index next … recordings**, and confirm **Start indexing**. Each approval queues
at most 100 eligible recordings. Repeat for the remaining library; already queued
or review-held jobs do not block later batches. The status panel shows the
workspace queue and reports provider outcomes requiring administrator review.

Reindexing calls only the configured embedding provider. It preserves audio,
transcript text, summaries, original transcription receipts and audio usage.
Provider charges can still apply. Jobs share the existing single-pipeline
dispatcher and ingestion cron, retain passage checkpoints, and resume known
failures without repeating saved responses. An unconfirmed provider call stops
for review rather than automatically being submitted again. No database migration
or deployment environment change is needed beyond the passage index/profile
configuration described above.

Keyword fallback paginates all matching recordings, including matches beyond 200.
Search by meaning ranks a bounded 200-conversation candidate window and labels
that limit; narrow contact/date filters for a larger library. Readiness checks
validate dimensions, cosine similarity and every required scope filter.

### Optional full-text index

The API's fuzzy full-text search uses a separate **Search** index named
**`recordings_text_search`**, on the `recordings` collection. It is optional for AI
vector search and is not needed for ordinary recording-page or contact search.
Its definition is:

```json
{
  "mappings": {
    "dynamic": false,
    "fields": {
      "authSubject": { "type": "string" },
      "summary": { "type": "string" },
      "contactName": { "type": "string" },
      "fileName": { "type": "string" },
      "standardizedDisplayName": { "type": "string" },
      "tags": { "type": "string" },
      "fullTranscript": {
        "type": "document",
        "fields": { "text": { "type": "string" } }
      }
    }
  }
}
```

Phone-number queries use the API's regex path because `phoneNumber` is not in
this full-text mapping.

### Verify readiness and stored embeddings

**Admin → Dashboard → Semantic search** checks the index readiness and configured
width without making a paid provider request. Expect **Operational**.
`/api/health` checks connectivity only. In `mongosh`, first confirm that
`db.getName()` matches the database in the app's `MONGODB_URI`. Run these
read-only checks there.

```javascript
db.recording_passages.aggregate([
  { $listSearchIndexes: { name: "recording_passages_vector_search" } }
]).toArray()

db.recording_passages.aggregate([
  { $match: { published: true, "vector.0": { $exists: true } } },
  { $group: { _id: { profile: "$profileId", dimensions: { $size: "$vector" } }, passages: { $sum: 1 } } }
]).toArray()
```

The first query should return the named index with `queryable: true`. Check
its `latestDefinition.fields` against the definition above. An empty second
result is normal before the first transcript is indexed. After indexing a
sample, look for a positive passage count and the configured dimension.
If the index is queryable but there are no passages, check the embedding key,
the model, the scheduled jobs and **Index saved transcripts**.

Then test a paraphrase of a detail inside a completed recording, including a
detail omitted from its summary. Verify its excerpt, timestamp, contact/date
filters and the search coverage display. Index readiness alone does not measure
retrieval quality. Query/provider failures and unavailable indexes explicitly
report keyword mode; no relevance percentage or exhaustive semantic total is
claimed.

## Operations

MongoDB data persists in the `mongo-data` volume. Recordings persist in the
`minio-data` volume (bundled MinIO) or your external object-storage bucket
if `R2_ENDPOINT` points elsewhere. Back up the database, storage and
deployment secrets together. The [backup and restore steps](small-team-setup.md#back-up-the-complete-deployment)
also apply to personal archives.
`docker compose down` keeps named volumes; `down -v` deletes them.

### Transcription and background jobs

Transcription uses a persisted MongoDB queue for this installation. Uploads can
wake processing immediately, and ingestion cron recovers interrupted work.
The dispatcher shares active slots across users and releases a slot while
an asynchronous provider processes a recording. An installation with its own
database and provider account uses its own capacity.

Use **Admin → Settings → Processing capacity** to tune concurrency for your
hardware and transcription service. It starts at two active jobs on self-hosted
installations. If your local Whisper server runs one transcription at a time,
set **Active processing jobs** to one. The default self-hosted ceiling is four.
The three advanced provider wait limits each have a default ceiling of eight.
To change the ceilings, set `CALLERY_MAX_ACTIVE_JOBS` (1–64) or
`CALLERY_MAX_PROVIDER_JOBS` (1–128) in the app's runtime environment. Restart the
Node service or recreate the Compose `app` container to apply a new ceiling.
Changes within those ceilings take effect when you save them in Admin. The
[admin guide](admin-guide.md#processing-capacity) explains provider wait limits,
and the [batch guide](transcription-batches.md) describes recovery.

If a provider returns text without usable word timings, Callery can save it
as a single segment with an unknown speaker. An empty result preserves any
existing transcript and adds no transcription usage. Check **Provider outcomes
needing review** in the same panel for empty results, transcripts that exceed
processing limits and requests with an unknown outcome. Follow the
[review steps](cron-jobs.md#transcription-recovery) before retrying.

Scheduled ingestion, exports, retention and activity digests use the protected
routes documented in [Cron Jobs](cron-jobs.md). Compose includes the scheduler
under the `selfhost` or `scheduler` profile; set `CRON_SECRET` before starting it.

### Search maintenance

Before switching embedding models/providers, plan to regenerate all stored
transcript passage embeddings with that same model and update the vector index width as
needed. See [Search setup](#search-setup) for index creation and verification.

## Email

Set `EMAIL_PROVIDER` to choose how Better Auth handles verification and password resets.

*   `resend` — Resend API delivery. In Resend's **Domains** page, add a sending
    domain you own, add the DNS records Resend provides, and verify it. In
    **API Keys**, create a sending-access key and save it as `RESEND_API_KEY`.
    Use a sender on the verified domain for `EMAIL_FROM`, such as
    `Callery <noreply@example.com>`. [Verify a sending domain](https://resend.com/docs/dashboard/domains/introduction) · [Create an API key](https://resend.com/docs/dashboard/api-keys/introduction)
*   `smtp` — set `SMTP_HOST` and `EMAIL_FROM`. Set both `SMTP_USER` and `SMTP_PASS`
    when the relay requires authentication, or leave both empty. For port 587 with STARTTLS, leave
    `SMTP_SECURE=false`. For implicit TLS on port 465, set `SMTP_PORT=465`
    and `SMTP_SECURE=true`.
*   `none` — for isolated testing only. Accounts verify automatically and
    password recovery is unavailable. Company archives require SMTP or Resend.

### Signup and email recovery

With SMTP or Resend enabled, users must verify their address before signing
in with a password. The verification link returns them to sign-in and keeps
their intended destination in Callery.

| Symptom | What to do |
| --- | --- |
| **New signups are currently disabled** (403) | On a personal installation, check **Admin → Settings → Allow New Signups**. Existing accounts can still sign in. Company archives use [invitations](small-team-setup.md#employee-signup-and-verification). |
| **Registration is temporarily unavailable** (503) | Check the app's `[auth]` log and [database initialization](#initialize-the-database). Confirm the saved default plan exists and is active. After fixing the issue, submit signup again. |
| **Email delivery is temporarily unavailable** (503) | Check the sender and provider settings above in the running service. Apply the corrected runtime configuration and repeat the original signup, verification or reset request. |
| No verification email after a few minutes | Check the submitted address and spam folder. Choose **Resend verification email**, or **Use a different email** to correct the address. An operator can check for `[auth] Email delivery failed` and consult the provider's delivery history. |
| Expired or invalid verification link | Enter the address on the sign-in page and choose **Resend verification email**. The same option appears after a sign-in attempt with an unverified address. |
| Missing or expired password-reset link | Request another link at `/forgot-password`. Completing a reset revokes existing sessions. |

Signup and recovery messages keep account and invitation status private.
The prompt to check an inbox does not confirm delivery. Repeating signup for
an existing account won't send another verification link. Use the resend
option instead. Password controls appear only for linked password accounts.

For Resend, check the event history for the original message.
[Sent](https://resend.com/docs/webhooks/emails/sent) means the API accepted
the request. [Delivered](https://resend.com/docs/webhooks/emails/delivered)
means the recipient's mail server accepted it. Inbox placement and a completed
verification are separate checks.

## Google login and Contacts

### Create the OAuth client

1. In Google Cloud Console, select or create a project and open **Google Auth
   Platform**. If prompted, select **Get started** and fill in the app name,
   support and contact email addresses, and audience.
   [Google Auth Platform setup](https://support.google.com/cloud/answer/15544987?hl=en)
2. Open **Clients → Create client**. Select **Web application** and enter a name
   for the client, such as `Callery`. Use this client for both sign-in and
   Contacts. [Google OAuth client setup](https://developers.google.com/workspace/guides/create-credentials#oauth-client-id-credentials)
3. Under **Authorized redirect URIs**, add both full callback URLs for the
   deployment you're configuring. For a tunnel or reverse proxy, build both
   URLs from the public HTTPS origin in `NEXT_PUBLIC_APP_URL`.

   | App origin (`NEXT_PUBLIC_APP_URL`) | Google sign-in callback | Google Contacts callback |
   |---|---|---|
   | `http://localhost:9000` (Node) | `http://localhost:9000/api/auth/callback/google` | `http://localhost:9000/api/auth/google/callback` |
   | `http://localhost:3000` (Compose) | `http://localhost:3000/api/auth/callback/google` | `http://localhost:3000/api/auth/google/callback` |
   | `https://app.example.com` (hosted example) | `https://app.example.com/api/auth/callback/google` | `https://app.example.com/api/auth/google/callback` |

   Leave **Authorized JavaScript origins** blank for Callery's server-side OAuth
   flows. An origin contains the scheme, host, and optional port. A redirect URI
   also includes the callback path. If you set `NEXT_PUBLIC_GOOGLE_REDIRECT_URI`,
   register that exact URL as the Contacts redirect URI.
   [Google origin and redirect rules](https://support.google.com/cloud/answer/15549257?hl=en)
4. Click **Create**. Copy the client ID to `NEXT_PUBLIC_GOOGLE_CLIENT_ID` and
   store the client secret as the server-only `GOOGLE_CLIENT_SECRET`.

Choose an OAuth audience that covers the intended users. Personal limits
authorization to the Google account that created the application. Internal
limits it to your Google Cloud organization. External can include Google
accounts outside your organization, subject to the project's publishing status.
[Google OAuth audiences](https://support.google.com/cloud/answer/15549945?hl=en)

### Configure Data Access

1. For Contacts sync, enable the **People API** in the Google Cloud project that
   contains the OAuth client. [Enable the People API](https://developers.google.com/people/v1/getting-started)
2. In that project, open **Google Auth Platform → Data Access → Add or remove
   scopes**. Select the scopes for the features you are enabling. If a scope
   is missing from the picker, paste its exact value under **Manually add
   scopes**. Click **Update** and save the changes.
   [Google scope settings](https://support.google.com/cloud/answer/15549135?hl=en)

   | Callery feature | Scope category | Scopes to select |
   |---|---|---|
   | Google sign-in | Non-sensitive | `openid`, `https://www.googleapis.com/auth/userinfo.email`, `https://www.googleapis.com/auth/userinfo.profile` |
   | Google Contacts sync | Sensitive | `https://www.googleapis.com/auth/contacts.readonly` |

   Select only the sign-in row for a sign-in-only setup. Callery requests the
   Contacts scope when a user selects **Connect Google**. That scope allows
   Callery to read contacts for sync. [Google identity scopes](https://developers.google.com/identity/openid-connect/openid-connect) · [People API scope reference](https://developers.google.com/people/api/rest/v1/people.connections/list)

For an External app in **Testing**, add the accounts that will sync Contacts
under **Audience → Test users**. Their Contacts authorization expires after
seven days. For public production access, complete **Branding** and use
**Verification Center** to submit the Contacts scope for review where required.
Prepare an explanation of why Callery needs read-only Contacts access and a
demo of the consent and sync flow for Google's review.
[Google test-user rules](https://support.google.com/cloud/answer/15549945?hl=en) · [Sensitive-scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification)

### Enable Google Contacts sync

Generate a separate random secret with `openssl rand -hex 32` and save it as
the server-only `GOOGLE_TOKEN_ENCRYPTION_KEY`. Callery uses it to encrypt stored
refresh tokens. Keep the key stable. Users must reconnect their Google accounts
if it changes.

### Verify Google sign-in and Contacts

Restart Callery after applying the settings. Try **Sign in with Google** from
the login page. If you enabled Contacts, open **Settings → Sources → Connect
Google**, authorize read-only access, and confirm that contacts appear after
the initial sync.

## Optional integrations

You can upload and play recordings without these integrations.

*   **Google Contacts sync** imports names and numbers. [Google login and Contacts setup](#google-login-and-contacts)
*   **Text AI** powers bundled summary, transliteration and search indexing.
    Configure `GOOGLE_GENERATIVE_AI_API_KEY` or an `openai_compat` server before
    enabling transcription. [Text AI setup](#text-ai-summaries-transliteration-embeddings)
*   **Browser push** — from the installed Node.js checkout, generate a matching
    key pair with `node -e "console.log(require('web-push').generateVAPIDKeys())"`.
    Set `NEXT_PUBLIC_VAPID_PUBLIC_KEY` before building and provide
    `VAPID_PRIVATE_KEY` and `VAPID_CONTACT_EMAIL` to the app at runtime.
*   **Sentry** — set `SENTRY_DSN` for server errors and `NEXT_PUBLIC_SENTRY_DSN`
    for browser errors. Optional build-time source-map uploads require all three
    of `SENTRY_ORG`, `SENTRY_PROJECT`, and `SENTRY_AUTH_TOKEN`. See the template's
    Sentry section. Native builds can read those build-time credentials; the stock
    Docker/Compose build forwards only public build arguments, so runtime
    `env_file` credentials do not enable source-map uploads. With both DSNs absent,
    error reporting is disabled.

## Scripts

*   `pnpm run dev`: Start dev server (port 9000).
*   `pnpm run build`: Production build (runs the PWA check after).
*   `pnpm run lint`: Run ESLint.
*   `pnpm run typecheck`: Generate Next.js route types, then run the TypeScript compiler check.
*   `pnpm run db:init`: Create ordinary indexes, seed plans/settings, and print
    Search index definitions; exits nonzero on failure. Does not create Search indexes.
*   `pnpm run db:init --dry-run`: Report planned initialization, preserved
    differences and local setup warnings without database writes or provider calls.
*   `pnpm acceptance:selfhost`: Run Docker acceptance against disposable
    services and a temporary source copy. It requires Docker and the pinned
    Node.js and pnpm releases.

`pnpm check` runs typechecking, lint, tests, dependency checks, and the security
audit. MongoDB integration tests are opt-in: set `VOSIFT_TEST_MONGODB_URI` to a
reachable test MongoDB before running it. Each integration suite creates and
drops a randomly named database; it does not use the application database.
Without that variable, the integration suites are reported as skipped.
Browser tests read the saved `.env` public origin unless `TEST_BASE_URL` overrides
their target. Use a separate fixture deployment for tests that write data;
changing only `TEST_BASE_URL` does not isolate the application's database or providers.
