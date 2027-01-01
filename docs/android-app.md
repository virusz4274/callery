# Callery for Android

The [native Android developer preview](../mobile/README.md) builds from source.
It connects to an existing Callery instance through the [versioned recording
API](integration-api.md). The Android build is separate from the web app and
installable PWA. A web or self-host installation needs no Android SDK.

## Use Callery on your phone

Install the [debug build](../mobile/README.md#build-a-debug-apk) and sign in with
the same Callery account you use on the web. Use a server running the matching
API version. If you connected an earlier preview, choose **Settings → Review
permissions** to grant additional access. Select the same account to keep
queued files. Signing out clears that queue.

On Android 17 or later, choose **Allow local network access** during self-hosted
setup if the server or its storage is on your local network. After connecting,
the permission is available under **Settings → Account access**.

| Where | What you can do |
| --- | --- |
| **Home** | Resume playback, check usage and backup status, open recent calls and read notifications. |
| **Recordings** | Search text or meaning, filter dates, contacts, stars, archive state and tags, sort by date or length, browse folders and save views. |
| **Contacts** | Connect Google, run a sync, review shared numbers, disconnect and open a person’s call history. |
| **Transcribe** | Import older recordings, select compatible calls, review provider estimates and manage batches. |
| **Settings** | Edit your profile, manage backup, processing, retention, device alerts and email digests, request a data export and check your plan. |

Open a recording to listen, jump to matching transcript passages, compare
original and transliterated text, correct text or speaker names and refresh
derived results. Use the menu for tags, archive, downloads and permanent
deletion. The share button creates expiring public links and lists existing
links for revocation. Company policy can restrict these actions.

The bookmark button in **Recordings** opens collections and up to ten saved
views per account on that device. Filters use the device’s local calendar.
For AI search, enter a term and select **By meaning**. Review the scope and
cost before choosing **Index saved transcripts**.

**Settings → Notifications & email** can enable periodic checks for new
notifications. Android can delay delivery. Device alerts hide the call and
message details. The full inbox stays available inside the app.

Choose **Settings → Request data export** to prepare your full library in the
background. When the archive is ready, Callery emails a link to the instance’s
web export page if email is configured. Use **Open export page in browser** to
check progress and download the archive, including on self-hosted instances
without email. Sign in on the same instance and account for fresh download links.

Sign-in and Google authorization use the system browser. Password changes,
account closure and integrations open focused pages that verify the same
signed-in account. The app’s recording permissions cannot issue new tokens
or close an account. Plan and usage information is read-only. Purchases and
subscription changes stay on the website. Server and company administration
also stay on the web.

## Try automatic backup

1. Connect to the intended HTTPS instance. Check the account and its automatic
   transcription settings. Uploads can use storage, start transcription and
   incur charges under that account's existing terms.
2. Enable backup and use the system picker to select a folder containing only
   recordings you want to share with that instance. On supported Samsung phones,
   check `Recordings/Call`. Callery requests read access to the selected folder.
3. The app inventories existing files and skips them. It checks new supported
   recordings directly inside that folder, waits for their size and modification
   details to settle and queues them for upload. Subfolders are excluded.
4. Choose whether transfers require an unmetered network. Open the backup screen
   to inspect progress, pause or retry. **Sync now** starts another check.

Android can defer scheduled work while idle, offline or power restricted.
The minimum interval for [periodic WorkManager jobs](https://developer.android.com/develop/background-work/background-tasks/persistent/getting-started/define-work)
is 15 minutes. Allow time for another stability check after a file first appears.
If access changes, select the folder again. If a session expires, reconnect to
the same instance and account.

Callery leaves the originals on your phone. The preview cannot extract files
from another app's private storage or record calls. Check the
[phone compatibility guide](https://getcallery.com/phone-compatibility).
For manual uploads, use **Backup → Choose audio files** and review the selection.
These uploads follow your normal automatic transcription settings. To hold
older calls for review, use **Transcribe → Import older recordings**. The app
queues them only after the server confirms a [held import](transcription-batches.md).
They stay in Waiting until you approve processing.

## Archived Capacitor wrapper and retained APIs

The former Capacitor wrapper and its Android project are archived. Their historical
source was preserved at commit `c8d65599e48aba828e43fde6d839079e46f49f6f` under the
backup branch `codex/backup-2026-10-05-6dd47cef-new-works`. That branch and its
machine-local recovery bundle may not exist in another checkout.

The following endpoints remain available for existing clients. The native
preview uses `/api/v1` for uploads.

- `POST /api/mobile/sync-session`: exchange a Better Auth cookie or bearer session for a limited 24-hour sync token.
- `POST /api/mobile/direct-upload/init` validates metadata and returns an upload URL, token and required headers. Send a unique `Idempotency-Key` header per upload and reuse it with the same metadata if the response is lost. The header is optional for older clients. A retry keeps the original 15-minute direct URL deadline. For a presigned storage URL, send the file using the returned headers.
- `PUT /api/uploads/content`: when initialization returns this relative URL, resolve it against the configured instance URL and send the file with the required `X-Upload-Token` header and an authenticated session. Origin-less native requests require an `Authorization: Bearer` sync token or Better Auth session token. Browser requests may authenticate by cookie and must supply the configured app origin.
- `POST /api/mobile/direct-upload/complete` verifies the object, creates the recording and schedules optional transcription. Repeating completion returns the existing recording. After a terminal file rejection, correct the file and initialize with a new key.

The direct-upload initialization and completion endpoints accept either the sync
token or the instance's Better Auth session. Configure the instance URL, log in, then authenticate the
sync-token request. Upload and sync tokens use separate audiences/signing keys
and cannot replace each other. Access removal rejects old tokens even after
access is restored.

New sync and CRM clients should use the [integration API](integration-api.md).
It accepts OAuth grants or named scoped tokens from **Settings → Integrations**.

There are no active Capacitor build/sync scripts in this branch.
