# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Visitors to getcallery.com want to check something said on a personal, work or
business call. They may need yesterday’s delivery time or a price agreed last
year. Show how to keep up with new recordings and bring in an older collection.
Help visitors check whether their own phone and files will work.

The site also serves people setting up a dialer, existing users looking for
help, self-hosters and developers connecting other tools.

## Product Purpose

Help visitors make an informed decision before moving an archive. Success
includes recognizing an unsupported setup early. Someone with a compatible
setup should know how to try a few originals, check the result and understand
where the recordings go.

## Positioning

Give equal weight to organizing years of calls with little manual work,
checking details against original audio and keeping control over storage,
processing and exports. Callery reads caller and date information from supported
filenames. Optional transcripts support keyword search. Search by meaning needs
a configured service and indexed transcripts. Timed excerpts lead back to audio.

## Operating Context

Visitors compare instructions with the dialer and file manager on their phone,
often while copying files to a computer. Help them answer three questions.

1. Can this dialer record calls on this phone and software build in this region?
2. Can the person copy original files together with filenames intact?
3. Does Callery accept the audio format, and can it read the caller and date
   from the filename?

On supported Samsung Phone setups, look in `Internal storage/Recordings/Call`.
Google Phone’s individual Share workflow does not support bulk archival.
Changing dialers can affect future calls but cannot migrate private recordings.

## Capabilities and Constraints

- The static website publishes guides, documentation and plan information.
  The separate Callery app handles accounts, audio, checkout, support submissions
  and APIs. The dialer records calls. For the coordinated launch, Callery for
  Android offers opt-in backup of new recordings from a selected, accessible
  folder. Android schedules background work. Import older files separately
  on the web. Both clients use the same account and recording library.
- Follow the [launch stage](src/lib/site.ts). During `coming-soon`, self-hosting,
  guides and the demo remain available. Pricing is provisional. Managed signup,
  purchases and waitlist collection are unavailable. For `open`, use the published
  pricing snapshot and direct account actions to the app.
- Explain that the chosen host stores audio and configured services may receive
  audio or text for processing. Exports include a browser viewer. Encourage a
  separate backup before anyone removes originals.

## Brand Commitments

Use Callery’s [logo and wordmark](public/brand/). Address the reader directly
with concrete questions, file paths and checks they can perform. Scope device
claims to the evidence. Distinguish a source review, a community report and a
physical device test.

## Evidence on Hand

- The [homepage](src/pages/index.astro) explains why the founder needed to find
  commitments made by phone. The [demo video](https://www.youtube.com/watch?v=Z4hJoVGuXgw) and
  [four app screenshots](src/assets/screenshots/) use fictional calls. Keep
  that label. The demo summaries were written editorially.
- The [search example](src/components/ArchiveDemo.astro) matches names and
  phrases locally across three fictional calls. Searching for “delivery”
  finds the revised delivery time. Visitors can play a short synthetic audio
  excerpt from each call. The example has no AI search or connection to an
  archive.
- Use the [device guides](src/content/guides/), [filename reference](../docs/recording-filenames.md)
  and [documentation registry](src/lib/documentation.ts) for product claims.
  The [website README](README.md) records publication and demo requirements.

## Product Principles

1. Show how a folder becomes an organized archive and where recognition can fail.
2. Trace a remembered detail to a specific call. Say when transcription or timing
   is required to find the exact moment.
3. Let visitors judge who will hold their files, which processing is optional
   and how they can take the archive elsewhere.

## Accessibility & Inclusion

Preserve keyboard access, visible focus, skip navigation and reduced motion.
Keep guides usable on small screens and with enlarged text. The walkthrough
and first fictional excerpt remain available without JavaScript. See the
[website browser tests](e2e/website.spec.ts).
