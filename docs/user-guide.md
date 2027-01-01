# User Guide

This guide reflects the current user-facing workflow in the app.

## Signing In

- Email/password sign-in uses Better Auth on every instance.
- Google sign-in appears when configured for the instance.
- Successful sign-in creates an authenticated workspace session.
- With SMTP or Resend enabled, open the link sent to your signup address.
  The link keeps your requested workspace destination. Company members need
  an invitation and a verified email address.
- Password changes require a linked email/password account. Google-only users
  do not see current-password controls. Recovery is unavailable with testing
  email configuration (`EMAIL_PROVIDER=none`). Password resets revoke sessions.

If a verification email is missing, check the address on the signup screen and
your spam folder. Choose **Use a different email** to correct a typo or
**Resend verification email** to request a new link. For an expired or invalid link,
enter your address on the sign-in screen and request a new one there.

The check-email screen keeps account eligibility private. It cannot confirm
that the message reached your inbox. If you already have an account, try signing
in or recovering your password. If registration is disabled or email delivery
remains unavailable, contact your administrator.

Main authenticated areas:

- `/recordings`
- `/transcription` (with bulk import at `/transcription/import`)
- `/contacts`
- `/files`
- `/upload`
- `/settings`
- `/support`

The web app works in desktop and mobile browsers and as an installable PWA. In the browser, you choose which files to upload.

## Uploading Recordings

The primary upload flow lives on `/upload`.

### Prepare the original recording files

For the organized bulk archive, use a supported dialer that saves original call
recordings in storage visible to your phone’s file manager. Copy the files
together without renaming them and keep a separate backup. On supported Samsung
Phone setups, start at **My Files → Internal storage → Recordings → Call**.
Xiaomi, OnePlus, OPPO, realme, and vivo/iQOO OEM options depend on the exact
model, firmware, region, file access, and filename layout; a recording button
alone is insufficient. The same brand can require different dialer methods.

Google Phone’s individual Share workflow is unsupported for this archive.
Callery cannot read private dialer storage, import the dialer’s private call log,
or reconstruct caller/date details missing from shared filenames. Switching to
a supported OEM dialer affects future recordings; it does not migrate old ones.
Check the [phone compatibility guide](https://getcallery.com/phone-compatibility)
and try a few original files before importing a whole collection. Each device
guide includes copyable instructions for ChatGPT, Gemini, Claude, or Codex and the
[AI setup limits](https://getcallery.com/guides/set-up-call-recording-with-ai): no
root, external APKs, or firmware changes; stop an attempted route when its required
OEM apps are missing or restoration fails. Research another route only when the
matching guide permits it and its evidence applies to the device. The dialer
writes originals into shared storage, the file
manager uses normal permissions to copy them, and Callery's browser file picker
reads the selected files without unrestricted phone-storage write access.

Automatic caller and date recognition depends on the original filename; see the
[recognized layouts](recording-filenames.md). An unfamiliar supported audio file
can still upload, but its unknown caller and upload time do not provide the
intended contact-and-date archive.

### Transfer and resume uploads

Uploads use a resumable session lasting 24 hours. The queue shows byte progress,
expiry and per-file status. Pause keeps completed parts; cancel discards the
unfinished upload. Two files can transfer concurrently, with four part transfers
across the queue. Uploads continue while navigating inside the app.

After a reload or browser restart, choose **Select original file** to continue.
The browser stores session metadata and part fingerprints, not another copy of
your audio. Completed parts are checked against the selected file before reuse.
Offline uploads wait for connectivity; uncertain completion retries the same
session rather than transferring the file again. Closing the browser stops
transfers until it is reopened.

Bytes travel directly to storage when the bucket supports verified multipart
uploads, or through bounded part requests to the app. Finalization validates the
object, creates one recording and optionally queues auto-transcription. Bulk
imports retain their processing hold through retries.

If the filename contains a recognizable contact name, phone number, or timestamp, the uploader uses that to pre-fill the recording context and storage key.

Current limits:

- maximum upload size: `5 GiB`
- maximum transcription-eligible size: `2 GiB`
- supported formats: `mp3`, `wav`, `m4a`, `mp4`, `webm`

Files larger than the transcription limit still upload and remain playable.
When selecting several files, the browser skips empty, oversized or unsupported
files and shows the reasons. Check that filenames are 1–255 characters long and
that the files have valid modification dates. The other files can still upload.

## Recordings Workspace

`/recordings` is the main archive view. Users can:

- browse and paginate recordings
- filter by contact and recording date, and sort by date or duration
- search by text or semantic meaning
- save custom views locally in the browser
- apply the `Recent week`, `Longest calls`, and `Needs transcription` collections; `Recent week` uses the recording date
- open a recording detail view
- request manual transcription
- generate signed share links

The main recording list starts in **Active**. Choose **Archived** to recover
archived entries or **All** to browse both. Use **Starred only** and **Match all
tags** alongside contact/date filters in text and AI search. Saved views remember
these filters for the signed-in account in this browser. Changes appear in
other tabs for that account. Saving an eleventh view replaces the oldest one.
Recording dates and date filters use the browser's local calendar, including
daylight saving changes.
Desktop and mobile action menus provide Star and Archive; open a
recording for tags and Unarchive. Archiving does not delete audio, change retention,
or revoke an existing share link.

Uploaders can organize their own recordings; company administrators can organize
the company archive. Tags are trimmed and deduplicated without case distinctions,
with up to 50 tags of 64 characters each. In Edit tags, enter one tag per line.

In **AI search**, **Index saved transcripts** makes older transcripts searchable
by meaning without transcribing their audio again. Contact, date, archive, star
and tag filters apply. The search phrase does not limit indexing.
Each request queues up to the confirmed count, at most 100. Check the queue and
repeat for the remaining library. Indexing uses the configured embedding provider,
so provider charges may apply. Saved embedding responses are reused on retry;
uncertain provider outcomes require administrator review. This also rebuilds
indexes after an embedding-profile change. **Refresh indexing status** checks
the queue. Search results refresh when indexing finishes for the current filters.

Keyword fallback can paginate the full matching archive. Search by meaning ranks
up to 200 conversations per query. Narrow the contact or date filters when needed.
A search that starts in keyword fallback keeps that ordering as you page through
the results. If search by meaning becomes unavailable partway through, submit
the query again to start from the first page.

Recording detail state can include:

- playback
- transcript segments with speaker labels
- summary
- transliteration output when available
- transcription provider metadata
- sharing controls

### Finding a moment in a call

In **AI search**, describe what you remember. Search covers transcript passages,
including details absent from the summary. Contact and date filters also apply.
Results show matching excerpts; open one to jump to its transcript segment and
its audio time when timing is available. Search coverage indicates recordings
still indexing or needing processing attention. A deployment without a ready
vector index displays explicitly labelled keyword matches instead.

Within a recording, click a timestamp to seek and follow the highlighted current
segment. **Find in transcript** supports previous/next matches in the displayed
original or transliterated script. Playback position is remembered per signed-in
account and recording; an explicit search result takes precedence. Public-share
recipient positions are not saved. Speakers initially appear as Speaker 1,
Speaker 2 and so on. Missing timing is shown as unavailable. Authenticated playback
renews expiring audio access while preserving position and playback rate; a
persistent network problem shows a manual renewal action.

### Correcting a transcript

Open **Edit transcript** to correct segment text or name speakers. Uploaders may
edit their own calls, and company admins may edit company recordings. Segment
timing and provider speaker identifiers stay unchanged. Use **Original text** to
inspect or reset a corrected segment. The original provider text and latest edit
are retained; there is no full revision-history browser.

Editing waits until processing finishes. If another edit or job wins a race, the
save is rejected and your draft remains available to copy. Close and reopen the
editor after loading the latest recording before applying the correction again.

Saving corrections does not start paid work. Corrected text is immediately used
by keyword search; summaries and derived search/transliteration output are marked
stale. **Refresh AI outputs** asks for confirmation before queuing search indexing
alone or all stale outputs through the configured providers and account limits.
Refreshing saved text does not transcribe or charge for the audio again. If a
refresh fails and **Resume AI refresh** appears, use it to continue from the
saved transcript. This also works on a corrected call from a completed import.
Updated speaker names and corrected text appear in viewers, shares, copy/download,
archive exports, and integration reads. Original source text and editor identities
are available only through authorized editing, never public shares or exports.

Use **Copy transcript** or **Download TXT** to take a single transcript out of the
viewer. Both include all loaded segments with speaker labels and available
timestamps, even when Find highlights only a few matches. They follow the selected
Original or Transliteration script, falling back to original text where a segment
has no transliteration. No new processing or archive export job is started.

## Transcription Workspace

Open **Transcription → Bulk import** to upload recordings without starting provider
processing. On `/transcription`, select waiting recordings to start a batch or save
it for later. Saved batches can be started, paused, and resumed explicitly; finishing
one does not start another saved draft. Other batches already started remain
eligible for processing. See [transcription batches](transcription-batches.md)
for processing limits, saved-transcript recovery, and uncertain provider outcomes.

### When a transcript needs review

Some providers return usable text without timing or speaker information. Callery
can save that text as a single segment with an unknown speaker. If the provider
returns no usable text or the result exceeds the processing limits, Callery keeps
the previous transcript, edits and summary. Contact your administrator if the
recording needs review. Confirming that the attempt produced no usable transcript
releases its reservation. Starting another transcription requires a separate retry.

If the transcript is already saved and only the summary, transliteration or
search index failed, resume those steps from the saved text. This uses no
additional transcription minutes.

## Sharing

Share the complete recording, including its audio, transcript, transliteration
and summary when available. Recipients do not need an account.

Each link has an expiry: choose one hour, 24 hours (the default), seven days or a
custom future date/time. Open **Share** to copy existing links, review their
status and revoke them individually. Expiry and revocation deny subsequent page
and audio requests; content already received or buffered cannot be withdrawn.

Public sharing is disabled in a company archive, including links issued before
company mode was enabled. Administrators use **Company recordings** instead.

## Contacts

`/contacts` is the relationship-focused view of the archive.

Users can:

- search contacts
- open a contact detail page
- review linked recordings for a person or company
- sync Google Contacts from Settings

Contact records track aggregate information such as total recordings and last recording date so the app can use contacts as an index into the archive. In **Settings → Sources**, **Connect Google** opens a separate Contacts authorization flow and starts the initial sync in the background. Once connected, **Sync now** waits for a refresh to finish. **Disconnect** removes the saved connection while keeping the last synced contacts until a future sync replaces them. Shared phone numbers appear as review items to resolve in Google Contacts. The sign-in identity and Contacts consent are separate, even when both use the same Google Cloud project.

## Files

`/files` shows a storage-oriented view derived from recording keys.

Use it when you want to:

- browse the archive like a folder tree
- inspect recordings from their storage path
- clean up intentionally through the file browser workflow

This is different from `/recordings`, which is optimized for retrieval and search. The file browser can also open a recording detail dialog or launch the single-item delete flow from the storage view.
Company members cannot permanently delete recordings through this or any other view.

## Settings

The current settings tabs are:

- `Profile`: name, password changes, and account details
- `General` explains how the browser’s timezone determines recording dates and filters.
- `Sources`: Google Contacts connection state
- `Processing`: auto-transcription and its default provider
- `Integrations`: named API tokens and upload/sync client access
- `Retention`: usage review and automatic deletion policy
- `Export`: archive export jobs and downloads
- `Notifications`: activity digest and browser notification preferences
- `Billing`: plan, usage, payment history, portal, and checkout when billing is enabled

Notable settings behavior:

- deletion policy values are `never`, `3m`, `6m`, and `1y`
- export jobs create downloadable archive parts and an offline viewer
- billing is hidden unless `NEXT_PUBLIC_ENABLE_BILLING=true`
- billing controls appear under the `Billing & Plans` panel title when enabled

In **Settings → Processing**, choose your default from the configured
transcription providers and save your settings. The choice applies to automatic
transcription and is the default for manual requests, even when auto-transcription
is off. If the inherited provider is unavailable, choose an available provider
or turn off automatic transcription before saving. Individual recordings and
batches can also offer a provider choice.

**Recordings over 30 minutes** appears when Gemini 3.5 Transcribe is the
default. A recording exactly 30 minutes long stays on Gemini. For longer
recordings the default is **Keep audio only**. To transcribe them automatically,
turn on **Auto-Transcribe**, select an available provider for longer recordings
and save. This authorizes Callery to send those recordings to that provider.
Changing your default provider clears this choice.

| Long recording provider | Automatic limit | Managed weight | 45 minutes of audio |
| --- | ---: | ---: | ---: |
| ElevenLabs | 10 hours | 2× | 90 weighted minutes |
| Soniox | 5 hours | 1× | 45 weighted minutes |

Callery checks duration before sending audio. Only the provider that transcribes
the recording counts toward usage. Your normal quota and extra usage settings
apply. If the recording exceeds the selected limit, Callery saves the audio
without a transcript. Open the recording and choose **Transcribe** to review
other available providers. Callery never switches providers after a timeout
or a failed submission. A manual request or [bulk import](transcription-batches.md)
requires its own provider choice.

In a company archive, **Processing** and **Retention** show the administrator's
policy instead of personal editing controls. **Integrations** creates scoped API
tokens for clients, displays each new secret once, and lets you rotate or revoke
tokens separately. Connected OAuth apps are listed with their permissions and
can be disconnected independently. AI search results link back to Callery for
playback; opening a link still requires an authorized Callery session. The public
website publishes [integration setup](integration-api.md) and
[AI assistant connection instructions](mcp-platforms.md). Each app instance exposes
its live OpenAPI reference at `/api/v1/openapi.json`; manage credentials in
**Settings → Integrations**.

### Closing a personal account

Use **Profile → Delete account** to permanently close a personal account. Export
your archive first if you want to keep a copy. Confirmation requires typing your
email address and a login from the last ten minutes; an older login requires
signing in again and repeating confirmation. The last active administrator must
make another user an administrator before closing their account.

Accepted closure removes access immediately and signs you out. If storage or
active processing delays deletion, the confirmation page explains that cleanup
will continue automatically. Existing charges and billing settlement still apply.
For managed billing, Callery collects final usage balances of $1 or more and waives smaller balances.
Company accounts instead show guidance to contact an administrator, who can
remove access while retaining the company archive.

## Exports

Exports are designed to stay useful outside the app.

Each export job packages:

- zipped archive parts stored in the instance's private S3-compatible storage
- recordings grouped by contact and date
- JSON metadata
- transcript text files
- a `viewer.html` file for offline browsing

Only one pending or processing export job is allowed per user at a time.

One fresh full archive is available per 24 hours. If a storage transfer fails, **Retry export** resumes the same job once without starting a new quota window. Saved archive parts are reused only after verification. Retry is unavailable if the recordings changed, the archive expired, access was removed, or both generation attempts were used; the export panel explains the reason. Individual recording downloads remain available.

Callery emails a link to the instance’s signed-in export page when the archive is
ready and email is configured. You can also reach the page from **Settings → Export**
on the web or **Settings → Request data export** in Android. Archive parts are
retained for seven days after completion. Download links last 15 minutes. Reopen
the export panel for fresh links. If audio is missing, the
incomplete archive stays available until its original expiry while you rebuild
it or if the rebuild fails. Outside billing recovery, the panel also offers the
previous complete archive if it is still available.

Extract every archive part into the same folder, then open `viewer.html`. If the
browser asks for a directory, select the extracted `Contacts` folder. An export
contains your recording library; complete deployment backup and restore require
the [database, bucket, and configuration backups](small-team-setup.md#back-up-the-complete-deployment).

## Notifications

The notification center can show:

- transcription completion or failure
- export completion
- billing-related notices

The center initially loads the newest 20 notifications. **Load older notifications**
opens more history; the unread badge counts all unread notifications, including
those not loaded yet. **Mark all read** and **Clear list** apply to the whole
notification history.

Recording activity emails are limited to optional weekly or monthly activity digests;
individual uploads and transcriptions do not send processing emails. New accounts
start with weekly digests, which can be disabled in Settings.
Monthly digests cover the previous UTC calendar month. Weekly digests cover the
seven days ending Monday at 08:00 UTC. Future-dated recordings are excluded.

If VAPID keys are configured, users can also register browser push notifications.
A preview requires a current session for the account that owns the notification.
Signing out disconnects this browser. Enable alerts again after signing in.
Expired browser subscriptions are removed after a permanent provider response;
temporary delivery errors keep the subscription for future notifications.
Administrator announcements appear separately as workspace notices.

## Billing

Self-hosted installations keep usage counters and have no plan-enforced upload
or transcription quotas. When billing is available, users can:

- review the active plan
- see storage and transcription usage
- choose a storage pack at checkout or schedule a change on Standard or Pro
- choose separate storage and transcription settings and a shared spending limit
- open checkout or the available Dodo customer portal
- review payment and usage history

In **Billing & Plans → Billing history**, eligible paid customers can use **Open
payment portal**, when available, to view receipts or update a payment method on
Dodo. Updating the payment method on an overdue subscription can collect the
outstanding renewal. The Callery billing history shows payment summaries; Dodo
provides the invoice in its transaction email and customer portal. If the portal
is unavailable, contact support for help updating a payment method.

### Weighted transcription minutes

Callery rounds **each recording** up to the next 15-second block, then applies
the provider's weight. Check the weight in **Settings → Processing**, the
recording's provider picker or a draft batch. The table shows the managed
defaults. Use the weights displayed in your app if they differ.

| Provider | Default weight | Weighted minutes for a 16-second recording |
| --- | ---: | ---: |
| Soniox | 1× | 0.5 |
| ElevenLabs | 2× | 1 |
| Gemini | 2× | 1 |

For example, a 16-second Gemini recording rounds to 30 seconds and uses
60 weighted seconds at 2×. With 30 included seconds left and overages enabled,
only the remaining 30 weighted seconds count as extra usage. At a rate of
$0.05 per weighted minute, that adds $0.025 before tax. Check **Your plan’s rates**
under **Billing & Plans** for your actual price. An accepted recording keeps
its original weight and price if these settings change during processing.

### Reserved and outstanding usage

Pending jobs reserve included time and may also reserve an amount for possible
overage. On a paid account, open **Billing & Plans → Usage statement** and
choose **View statement**. **Reserved** shows potential charges.
**Outstanding** shows unpaid usage. Only outstanding usage counts toward
a payment threshold.

For example, if you have 10 included minutes left and start two jobs of
10 weighted minutes each, the second may require an overage reservation.
If it finishes first, the reservation can remain while the first job is
pending. If the first job fails, the successful job fits within the allowance
and the reservation is released. If both succeed, 10 weighted minutes count
as extra usage regardless of completion order. An entry can show the portion
already accrued while the remaining amount is still reserved.

### Payments and storage

Check [plans and availability](https://getcallery.com/pricing) for current trial
terms and paid rates. A trial allowance is a one-time total. For example, a
15-minute recording at 2× uses 30 weighted minutes.

On a paid plan, open **Billing & Plans** to choose extra transcription and extra storage separately. Both start off. Before saving, set a shared monthly limit in USD for additional usage. Early payments count toward that limit. Your plan and any prepaid storage pack are separate.

New Standard and Pro subscriptions collect unpaid extra usage at $11 and $21 respectively, before tax. The charge can exceed the trigger if your last job takes you over it. The next monthly payment combines the plan, any storage pack and remaining usage. Extra storage is limited to 20 GiB beyond your paid capacity.

Founder Lifetime covers access. Set up a payment method to use transcription and storage, billed from the first unit. Retained storage incurs a charge every month even if you upload nothing. Founder accounts pay quarterly or earlier when unpaid usage reaches $30 before tax. Founder storage is limited to $34 of usage per month, or 680 GiB at $0.05 per GiB. A large storage balance may require earlier payment before another month of storage. Balances below $1 carry forward until payable. Check **Billing & Plans** for the terms on your account.

Storage charges use the highest retained storage above your allowance during
the billing period. Deleting a recording frees space immediately and leaves
the peak already reached for that period unchanged.

Standard and Pro customers can add one monthly pack at initial checkout. Check the total price and capacity before paying. Your pack adds storage without changing transcription minutes. It works with both extra usage switches off.

In **Billing & Plans → Storage packs**, you can schedule a change for your next renewal or undo a scheduled change. The new capacity becomes available after payment succeeds. To reduce or remove a pack, first make sure your files and pending uploads fit the smaller allowance. New uploads must also fit a scheduled reduction.

When enabling paid storage, review the charge for existing files and the estimated cost next month. Turning storage off preserves charges already earned. If your files exceed your coverage, watch for a 30-day recovery notice. In **Billing & Plans → Review recordings**, you can see the deadline and which files will be removed. Choose up to 1,000 recordings to keep within your storage allowance. Callery uses the remaining space for the newest uploads that fit. Save your choices, download other files you want, or restore coverage before the deadline. After the deadline, uncovered recordings are permanently removed once billing and pending work have been checked. With no covered storage, this can include every recording. Founder access stays active.

If you cancel your subscription, paid access continues through the paid period. After cancellation is confirmed and billing is settled, you have at least 30 days to export your archive or restore coverage. Recordings and exports can be permanently deleted after the recovery deadline.

## Company Archives

Company members see their own recordings and contacts. Administrators can retrieve
employee recordings through `/admin/recordings`, including former employees'
archives. Removing access keeps those recordings; a timed company retention policy
can still delete them. See [small team setup](small-team-setup.md).

## Android recordings

Check [Android recording compatibility](https://getcallery.com/phone-compatibility)
for supported folders and backup options. To import an older collection in your
browser, follow [Uploading Recordings](#uploading-recordings).

The [native Android app](android-app.md) supports recording management,
contacts, transcription, exports and account preferences. Automatic backup skips
files already in the folder when you connect it. Use **Transcribe → Import older
recordings** to upload a collection for later review.
The [retired Android wrapper](android-app.md#archived-capacitor-wrapper-and-retained-apis)
has separate historical documentation.

## Support

`/support` lets users submit a support request with:

- name
- email
- subject
- message

The request is stored in MongoDB. If support email delivery is configured, the app also sends the outbound email after the response is returned.
The route works for signed-in and signed-out visitors, but it enforces origin checks, rate limits, and a honeypot field.
