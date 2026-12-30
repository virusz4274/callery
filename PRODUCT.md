# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Design the Callery app first for someone trying to find a detail in their own
recorded calls. They might remember who called, roughly when, or just a few
words about a delivery. They may have years of files and no useful notes.

Company members also work with their own calls. Administrators retrieve company
recordings and manage access and retention.

## Product Purpose

Callery turns existing phone recordings into a searchable archive. Give equal
weight to organizing years of calls with little manual work, verifying details
against the audio and keeping control of recordings, processing and exports.

## Positioning

Callery reads caller and date information from supported filenames. People can
browse and listen before transcribing anything. Optional transcripts make spoken
details searchable, and timed passages lead back to the moment in the call.
People can self-host and export their library with an offline browser viewer.

## Operating Context

People use a desktop or mobile browser or the installed web app. The phone’s
dialer records the calls. Callery accepts uploads and has no automatic phone
folder sync.

- Copy originals together from accessible storage without renaming them.
  Check caller, date and playback on a few files before importing years of
  calls. After a browser restart, resuming an upload requires the original file.
- In **Recordings**, filter by contact, local date or tag, or search for a phrase.
  Open a match to read the surrounding conversation and listen. Use **Contacts**
  to browse by person and **Files** to inspect storage paths.
- Export original audio, metadata, available transcripts and a viewer.
  Keep an independent backup of the originals.

## Capabilities and Constraints

- Audio format and filename recognition are separate checks. A file may play
  even when the caller or call date is unknown. Google Phone’s individual Share
  workflow cannot supply a bulk archive.
- Ordinary uploads can trigger automatic transcription. Bulk import holds
  recordings until someone explicitly starts a batch. Processing can send audio
  or text to configured providers and incur charges.
- Search by meaning requires indexed transcripts and a configured service.
  Tell people when results use keywords, which calls still need indexing and
  when timing is unavailable. Corrections update keyword search immediately.
  People choose when to refresh summaries, transliterations and search indexes.
- Anyone with an active personal share link can access the full recording and
  available text. Archiving leaves links active. Company archives disable public
  sharing. Administrators retain access after an employee leaves, subject to
  retention policy.

## Brand Commitments

Use Callery’s name and assets in `public/brand/` and `public/icons/callery/`.
Use the app’s terms consistently. Explain what an action changes, what remains
available and how to recover when it fails.

## Evidence on Hand

- [User guide](docs/user-guide.md), [filename rules](docs/recording-filenames.md),
  [batch processing](docs/transcription-batches.md) and [company access](docs/small-team-setup.md)
  document current behavior.
- Use [synthetic recordings](e2e/fixtures/recordings.ts) for public examples.
  Keep real calls, transcripts and identities out of screenshots and fixtures.

## Product Principles

1. Save manual work without guessing missing caller or date information.
2. Let people verify a search result against the recording, even when a transcript
   is incomplete or has been corrected.
3. Keep people in control of processing, sharing and export. Explain who gets
   access and when a choice can incur costs or remove data.

## Accessibility & Inclusion

Keep search, playback and dialogs operable by keyboard with visible focus.
Preserve controls at narrow phone widths and 200% zoom, respect reduced motion
and support long transcripts in original and transliterated scripts. See the
[mobile](e2e/mobile-workspace.spec.ts), [recordings](e2e/recordings-polish.spec.ts)
and [transcript](e2e/transcript-navigation.spec.ts) tests.
