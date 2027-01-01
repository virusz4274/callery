# Callery for Android

**Developer preview.** This source build connects to an existing Callery server.
Use a separate test account and synthetic recordings to evaluate it. An Android
SDK is only needed for this build. The web app, PWA and self-host server run
independently.

[Android guide](../docs/android-app.md) · [Server API](../docs/integration-api.md) · [Self-hosting](../docs/setup-guide.md)

## Build a debug APK

Open this directory in Android Studio or run the wrapper from `mobile/`.
Use a JDK supported by Gradle 9.4.1 and Android Gradle Plugin 9.2.1, such as
Android Studio's bundled JDK 25. The bytecode target is Java 17. Install Android
SDK Platform 37, Android SDK Build Tools and Platform Tools through SDK Manager.
Set `ANDROID_HOME` to that SDK or use the local, ignored `local.properties`
created by Android Studio. The build disables automatic SDK installation.

```sh
cd mobile
./gradlew --version
./gradlew :shared:jvmTest :androidApp:testDebugUnitTest :androidApp:assembleDebug
```

On Windows use `gradlew.bat`. The APK is
`androidApp/build/outputs/apk/debug/androidApp-debug.apk`. It runs on Android
8.0 (API 26) or newer and uses the package `com.getcallery.mobile.debug`.
With an isolated emulator or test phone connected, run
`./gradlew :androidApp:installDebug` and open Callery.

## Connect to a server

1. Choose the intended instance. For self-hosting, select **Change** and enter
   its HTTPS origin such as `https://callery.example.com`. Omit the API path.
   Both the app server and storage URLs must be accessible from the phone.
2. Choose **Sign in with browser**. The app discovers the OAuth server, registers
   a public client, and uses a one-time state value and PKCE. The callback
   for this debug build is `com.getcallery.mobile.debug://oauth/callback`.
   OAuth access depends on the sign-in session on that instance. If prompted,
   reconnect to the same account to resume its pending work.
3. Where browser sign-in is unavailable, **Use an API token** accepts a dedicated
   device token created in **Settings → Integrations**. Keep the token private
   and revoke it on the server if the device is lost. Avoid embedding it in
   source, build parameters, screenshots or test fixtures.

| Permission | Operation |
| --- | --- |
| `recordings:read` | Sign in, list recordings, search, read transcripts and reconcile receipts |
| `recordings:download` | Obtain temporary playback links for private audio |
| `recordings:upload` | Upload selected files and back up new recordings |
| `recordings:transcribe` | Review and run transcription, batches and indexing |
| `recordings:edit` | Organize calls, edit transcripts and speaker names |
| `recordings:share` | Manage public links, with download access for listing and creation |
| `recordings:delete` | Delete owned recordings or authorize a retention change |
| `contacts:read`, `contacts:sync` | Read the directory, sync or disconnect Google Contacts |
| `account:settings` | Read and edit personal preferences. Processing and retention writes require the matching recording permission as well. |
| `notifications:manage` | Read and clear notifications and enable device alerts |
| `archive:export` | Request an archive with recording read and download access. Download the archive from the web export page. |
| `offline_access` | Refresh OAuth access while the sign-in session remains valid |
| `account:usage` | Request usage information when the server advertises the scope |

The app requests additional permissions only when advertised by the server.
For an older grant, use **Settings → Review permissions**. A successful
same-account approval preserves the local queue and replaces the previous
grant. Company policy remains authoritative.

The server applies its existing account and company rules to every upload.
**An upload can trigger automatic transcription even without the explicit
transcription scope.** Check storage, retention, processing settings and possible
costs before enabling backup. For audio-only testing, use an account where
automatic transcription is disabled.

## Backup behavior

- In **Backup**, choose **Choose folder** and confirm the account and processing
  settings. Select one folder with the Android picker. Callery retains read access
  and inventories the files already there. It skips those files. New supported
  files immediately inside that folder are candidates for backup. Subfolders
  are excluded. Folder support depends on what the phone's dialer exposes.
- The scanner checks each new file twice, at least 10 seconds apart, before
  queuing a stable, positive-length recording. It keeps the original filename for
  the server's [caller and date recognition](../docs/recording-filenames.md).
  Device power and network restrictions can delay periodic checks and transfers.
- The queue persists the selected file URI, transfer mode, request key, upload
  session and receipt per server and account. A streaming content fingerprint
  gives retries a stable external ID. Earlier uploads from other sources may
  have different identities. Use **Backup → Choose audio files** for one or
  more ordinary uploads. **Transcribe → Import older recordings** creates
  a [held import](../docs/transcription-batches.md) and preserves that hold
  through pause, restart and retry.
- The API's `capabilities` response controls the transfer mode. Direct multipart
  uploads resume from server-confirmed parts. A server offering only bounded
  form uploads requires full retransmission after interruption and enforces its
  advertised file size limit. A recording ID confirms completion.
- Pausing keeps the queue. Cancellation stops local retries and attempts to
  cancel an unfinished server session. A completed recording and original
  phone file remain intact. Signing out clears the local queue, cache and
  saved file permissions for that account.

## Code layout

- [shared](shared/src/commonMain/kotlin/com/getcallery/mobile/) contains the
  Kotlin Multiplatform API client, Room schema, backup decisions and transfer
  recovery, and shared Compose UI. The JVM target runs host tests.
- [androidApp](androidApp/src/main/kotlin/com/getcallery/mobile/) owns activity
  lifecycle, browser return, encrypted credentials, Android file access,
  WorkManager jobs and Media3 playback. Android is the only app target.
- Server-side policy, storage, processing and search use Callery's existing
  `/api/v1` contract. The archived Capacitor wrapper and retained
  `/api/mobile` endpoints have no role in this build.

## Verify changes

Run the host tests above first. CI also checks both variants, builds the device
test APK, and produces unsigned release artifacts. To repeat those checks in
`mobile/`, run

```sh
./gradlew :androidApp:lintDebug :androidApp:assembleDebugAndroidTest \
  :androidApp:lintRelease :androidApp:assembleRelease :androidApp:bundleRelease
```

With a disposable Android 10+ emulator connected, run the device tests from
`mobile/`.

```sh
./gradlew :androidApp:connectedDebugAndroidTest
```

Device tests exercise Keystore, OAuth callback routing, refresh-token rotation,
same-account permission upgrades, Media3 controls, file access and the queue
migration. On a clean test installation the UI test navigates the five main
sections using a synthetic Ktor transport. The file test uses a synthetic provider and
in-memory Room database. It checks Android URI listing, partial inventories,
skipping an existing file, stability checks and byte-range reads. A separate
test interrupts a simulated multipart upload, reopens an on-disk Room database,
and checks that only the missing part is retried before saving a single receipt.
For an end-to-end check, use a real browser, picker and test storage configuration.

1. Connect to an isolated server. Place one synthetic recording in a test
   folder before selecting it. Confirm it stays out of the upload queue.
2. Add a different synthetic recording while offline. Use **Sync now**, wait
   for another observation and verify it queues. Restart the app, reconnect
   on an allowed network and confirm one recording appears on the server.
3. Play the result in both clients. Repeat after interrupting a multipart
   upload. Check the bounded-only case on an instance that advertises it.
4. Verify pause, cancellation, network preferences, revoked folder access,
   expired credentials and account switching. Check that signing out clears
   local access while preserving the phone files and the server archive.
