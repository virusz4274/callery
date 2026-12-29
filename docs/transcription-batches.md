# Transcription batches

Open **Transcription → Bulk import** to upload a collection for processing later.
These uploads are held before any provider call, even when ordinary uploads
automatically transcribe. The normal Upload page keeps its existing policy.

## Prepare and run

- Waiting recordings are grouped by the validated date in their original filenames,
  newest first. Explicit timezone offsets do not change that calendar date. Files
  without a recognized call timestamp appear under **Recording date unavailable**.
- Select a date or a smaller selection from it. Save a named batch for another day,
  or start it immediately. A batch contains up to 1,000 recordings from one date
  group. Saving reserves those recordings so another batch cannot take them.
  You can edit or remove a draft. Removing it returns its recordings to the
  waiting list without deleting the files. After starting, you can only
  change membership by excluding recordings that have since been deleted.
- Pause stops additional recordings from starting. An already submitted recording
  finishes, including related AI processing. Resume requires an explicit action.
- Completing one batch does not start another saved draft. Other batches you
  already started remain eligible for the shared dispatcher. Batches and history
  remain available across sign-outs, refreshes, and application restarts.

Each user manages their own recordings. Company provider/model restrictions and
existing access and billing checks still apply. A batch uses the provider and
model shown when saved. If company policy changes or recordings are deleted,
pause the batch or open **Needs review**. Wait for submitted calls to finish,
then use the batch card to approve the new provider and model for remaining
calls or exclude deleted recordings.

### Recordings over the provider limit

Bulk imports ignore the personal automatic fallback. When a selection
includes recordings over the chosen provider's duration limit, review the
flagged files. Choose **Leave longer recordings waiting** to keep them out
of this batch, or select an eligible provider for them. Check each group's
recording count, provider weight and weighted minutes before saving.

For example, keep a 30-minute call with Gemini 3.5 Transcribe and assign
a 45-minute call to ElevenLabs. Callery saves two drafts. Start each
separately when ready. If the second save fails, check **Saved batches**
before retrying the remaining recordings. Saving a draft never submits audio.

## Usage and failures

The selection shows actual audio duration. The provider selector and draft
cards show the current usage weight. For managed usage, round **each recording**
up to a 15-second block, then multiply by its weight. At 2×, a 10-second call
and a 16-second call use (15 + 30) × 2 = 90 weighted seconds, or 1.5 min.
The provider's own credit balance and charges are separate.
Transcription may also generate a summary, transliteration, and search embedding.
Ordinary automatic work elsewhere in the instance can still use provider credits.

The shared MongoDB dispatcher defaults to two active recording jobs. Large batches
enter the queue in groups as earlier recordings advance. Ordinary requests and
approved batches share available slots, and the dispatcher rotates among
eligible accounts. Only one operation owns a recording at a time.

Asynchronous jobs release their execution slot while the provider processes the
audio. Separate limits default to four outstanding requests across the
installation, two per provider, and two per account. Accepted results queue their
remaining AI work using the saved transcript. Pausing a batch holds new audio
submissions while already accepted results can finish enrichment. Administrators
can tune these settings in [Processing capacity](admin-guide.md#processing-capacity).

On self-hosted installations, Soniox and ElevenLabs use callbacks for recordings
over five minutes when the provider webhook secret is configured. With the secret
unset, Soniox uses polling and ElevenLabs uses synchronous requests. Managed
installations use callbacks for all Soniox requests and for ElevenLabs
recordings over five minutes.

Errors stop the affected batch. Uncertain outcomes need
explicit review before retrying because the provider may already have charged.
Ordinary single-recording requests also ask for acknowledgment before an uncertain
retry. Provider callbacks carry an attempt identity to reject stale completions.

Use **Retry unfinished recordings** after resolving the displayed issue, or
**Resume enrichment** when all affected transcripts are saved. The retry covers
all failed or uncertain recordings in that batch and preserves completed work.
If you had paused the batch, select **Resume batch** after approving the retry.
Any result requiring administrator review blocks the batch retry.

Callery saves an accepted transcript and counts audio usage once. When Soniox
or ElevenLabs supplies only plain text, Callery saves one untimed segment.
If an AI step fails after that, **Transcript saved** indicates that enrichment
needs attention. Resuming skips successful steps and avoids retranscribing
or charging for audio again. Notifications are deduplicated per result and outcome.

If the provider returns no usable text or the transcript exceeds the processing
limits, Callery leaves earlier transcripts, speaker names and edits intact.
The attempt consumes no transcription allowance, but its reservation can remain
until [administrator review](admin-guide.md#review-a-provider-result). After
confirmation, choose **Retry unfinished recordings** to make a new attempt.
The provider may charge again.

New AI plans pack adjacent indexed multilingual text into bounded requests while
retaining speaker, word and timing metadata locally. Summary chunks cover the
whole recording; intermediate requests state their 192-token limit and the final
summary remains limited to 512 tokens. Accepted v1 plans and checkpoints retain
their original prompts, models, request identities and chunk layout.

After 24 hours without a callback, scheduled recovery frees the provider slot
and marks the request for review. An interrupted synchronous call frees its
execution slot when it enters review. The recording stays locked, and a late
callback can still settle its matching attempt.

## Operations

On Node and Docker, keep `/api/cron/process-ingestion` scheduled every five minutes
with the existing cron bearer secret. The Workers launch profile uses its native
schedule and Cloudflare Queues. Starts, resumes, and callbacks wake dispatch.
Scheduled recovery repairs interrupted reservations and job creation and continues
approved work. MongoDB stores imports, batches, execution attempts, and the shared
capacity coordinator.

Deploy one worker version at a time. Existing live singleton leases drain before
pool admission; already submitted asynchronous work is adopted without another
provider request. Legacy outcomes are never silently acknowledged. Lowering
processing limits lets existing work finish before more work is admitted.

Bulk imports are initiated through the web manager in this version. Scheduled batch
starts, provider balance synchronization, and monetary limits are not implemented.
