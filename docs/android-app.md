# Android work is archived

The Capacitor wrapper, Android project and native UI are archived. Their historical
source was preserved at commit `c8d65599e48aba828e43fde6d839079e46f49f6f` under the
backup branch `codex/backup-2026-10-05-6dd47cef-new-works`. That branch and its
machine-local recovery bundle may not exist in another checkout. There is no
maintained native client or replacement release in this branch.

The web app/PWA and reusable backend endpoints remain active:

- `POST /api/mobile/sync-session`: exchange a Better Auth cookie or bearer session for a limited 24-hour sync token.
- `POST /api/mobile/direct-upload/init` validates metadata and returns an upload URL, token and required headers. Send a unique `Idempotency-Key` header per upload and reuse it with the same metadata if the response is lost. The header is optional for older clients. A retry keeps the original 15-minute direct URL deadline. For a presigned storage URL, send the file using the returned headers.
- `PUT /api/uploads/content`: when initialization returns this relative URL, resolve it against the configured instance URL and send the file with the required `X-Upload-Token` header and an authenticated session. Origin-less native requests require an `Authorization: Bearer` sync token or Better Auth session token. Browser requests may authenticate by cookie and must supply the configured app origin.
- `POST /api/mobile/direct-upload/complete` verifies the object, creates the recording and schedules optional transcription. Repeating completion returns the existing recording. After a terminal file rejection, correct the file and initialize with a new key.

The direct-upload initialization and completion endpoints accept either the sync
token or the instance's Better Auth session. Configure the instance URL, log in, then authenticate the
sync-token request. Upload and sync tokens use separate audiences/signing keys
and cannot replace each other. Access removal rejects old tokens even after
access is restored.

For a new sync client or CRM integration, use the versioned
[`/api/v1` integration API](integration-api.md) with a named scoped token created
in **Settings → Integrations**. It supports resumable uploads, polling, downloads,
and explicit transcription without requiring a client to manage browser sessions.

There are no active Capacitor build/sync scripts in this branch.
