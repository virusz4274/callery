# Connect AI assistants to Callery

Callery exposes a remote MCP endpoint at **`https://YOUR_CALLERY_ORIGIN/mcp/v1`**.
Replace the origin with your instance's public HTTPS address. Use the same endpoint
when setting up Codex, ChatGPT, Claude, or Gemini where eligible.

This document describes connection configuration and release preparation. It is
not evidence that a public listing has been approved or that a particular mobile
client has passed testing. Platform availability and requirements can change.

## Choose authentication

For ChatGPT and public user-facing connections, choose **OAuth**. The client
discovers Callery's authorization endpoints, opens Callery sign-in and consent,
and receives a resource-bound token. The initial MCP OAuth challenge requests
`recordings:read` for personal recording access and `offline_access` for token
refresh. Explicit transcription needs its own permission.

For clients that support a fixed bearer credential, create a separately named API
key in **Settings → Integrations**. Put it in that client's secure credential
store or header configuration, never in a public package or prompt. API-key
rotation and OAuth reconnection are different operations. Disconnect an OAuth app
or revoke an API key in Callery to stop its future authorized requests.

The MCP resource is the exact public endpoint, including `/mcp/v1`. An OAuth token
issued for `/api/v1` is not an MCP token, and the reverse is also true. Do not
reuse browser session tokens as integration credentials.

## What assistants can do

| Tool | Purpose |
| --- | --- |
| `search_recordings` | Find conversations with optional contact/date filters and return evidence and Callery links. |
| `list_recordings` | Browse the personal recording archive with contact, date, archive, star, tag, and keyword filters. |
| `resolve_recording_contact` | Look up a person by name among contacts linked to your recordings. If several contacts match, use the candidates to clarify who you mean. |
| `get_recording` | Read metadata, summary, and processing state. |
| `get_transcript` | Read bounded transcript pages. |
| `get_transcript_context` | Read the passage around a search hit and get timestamped links when timing is available. |
| `open_upload` | Return the Callery upload page; it does not transfer a file or start transcription. |
| `request_transcription` | Request processing with the separate transcription permission. |

Recording links open Callery, where the browser signs in if needed and obtains
authorized playback. Results do not create public shares or return permanent
bucket URLs. The HTTP API separately supports real file uploads and explicitly
authorized audio downloads; see the [integration API guide](integration-api.md).

### Research across calls

Try asking, “Did we ever settle on a delivery date, and did it change? Link to the passages where we agreed.”

1. The assistant can resolve a named contact before searching. If multiple contacts
   match, it can ask which one you mean. A name mentioned in a transcript establishes
   only that the name was mentioned.
2. It can search with the requested contact and date filters and try up to two
   alternate phrasings if the evidence is thin. Listing by contact can establish the
   order of calls. Search reports incomplete indexing and keyword fallback.
3. For each relevant hit, the assistant can call `get_transcript_context` with the
   recording ID, segment index, any available offset, and a nonempty
   `transcriptRevision` as `revision`. If the
   transcript has changed, it can search again to get current evidence.
4. The assistant can compare calls and cite each commitment with a private Callery
   link. It should flag incomplete or inconclusive evidence. The research flow uses
   read tools throughout.

Both list and search tools accept `archiveState` (`active`, `archived`, or `all`),
boolean `isStarred`, and up to 20 `tags`. All requested tags must match, ignoring
case and surrounding whitespace. Transcript results use saved corrections and
assigned speaker labels; stale summaries are suppressed until refreshed.

## Codex

Add the remote endpoint to Codex and complete Callery's OAuth sign-in. If Codex
prompts for a separate login, run `codex mcp login callery`.

```sh
codex mcp add callery --url https://YOUR_CALLERY_ORIGIN/mcp/v1
```

Try the research prompt above in a fresh Codex session. Open a citation and check
that the recording and passage match the answer. [Codex MCP setup](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

## ChatGPT web and Android

1. In ChatGPT's web plugin interface, add a custom remote MCP server.
2. Set the endpoint to your exact `https://YOUR_CALLERY_ORIGIN/mcp/v1` URL and
   choose OAuth. Use discovery rather than a manually copied API key.
3. Complete Callery sign-in and approve the requested permissions.
4. Install/enable the connection for a normal conversation and try a search.
5. Test the connected account in the Android app, including Callery links and
   the return from sign-in. If the client requires initial setup on the web,
   document that setup path.

A custom connection is separate from a public directory listing. For a public
plugin, start from the [configuration templates](../integrations/README.md),
replace the example endpoint, validate every tool against the public deployment,
and provide the publisher/listing materials described below. A plugin backed only
by a local desktop server does not satisfy this web/mobile integration.

Official references: [custom MCP connection](https://developers.openai.com/api/docs/guides/custom-mcp-server),
[OAuth authentication](https://developers.openai.com/plugins/build/auth),
[plugin packaging](https://developers.openai.com/plugins/build/plugins), and
[submission](https://developers.openai.com/plugins/deploy/submission).

## Claude web and mobile

1. Add a remote custom connector using the same MCP endpoint.
2. Use OAuth and complete Callery consent. A compatible custom client can also
   use its supported bearer-header setup with a separately scoped API key.
3. Run the example search in normal chat and open a recording link.
4. Test mobile access after connection, permission errors, reconnection, and
   revocation. Record the account type and device used.

Public distribution uses Claude's connector directory process. A plugin may
package a remote connector, but its listing does not replace the server's
authorization. Self-hosted custom URLs need their own setup; do not assume a
single managed-service listing automatically routes to other instances.

Official references: [custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp),
[supported surfaces](https://support.claude.com/en/articles/11725091-when-to-use-desktop-and-web-connectors),
and [directory submission](https://claude.com/docs/connectors/building/submission).

## Gemini Connected Apps

Use the same HTTPS endpoint with Streamable HTTP and OAuth. Add a custom app in
Gemini's web Connected Apps settings where available, or use the applicable
developer test workflow. Validate search and Callery links on the web and mobile.

Custom-app account/region availability and the reviewed Connected Apps program
are separate checks. Do not describe Gemini as generally supported based only on
a local protocol test. Before public registration, verify category eligibility,
Connected Console access, domain ownership, OAuth, and current product/region
availability. Record the actual protocol negotiated; the server must support a
version accepted by the target client. Version changes to registered tools and
schemas through the platform's release process.

Official references: [custom apps](https://support.google.com/gemini/answer/17209137),
[MCP server guide](https://developers.google.com/connected-apps/mcp/),
[integration standards](https://developers.google.com/connected-apps/mcp/server-optimization),
and [registration prerequisites](https://developers.google.com/connected-apps/gpc/prerequisites).

## Review and publication materials

Prepare these against the final deployed tools. They are not supplied by an API
or MCP implementation alone:

- Verified publisher identity, intended countries/languages, live endpoint, and
  support contact.
- Actual product, documentation, privacy, and terms URLs.
- A brand icon meeting the platform's current requirements.
- A reviewer account with synthetic recordings and populated search results;
  deliver credentials only through the platform's secure reviewer fields.
- A recorded demo and test evidence where required; a script is not a recording.
- Accurate permission and processing-usage descriptions. Legal attestations are
  completed by the publisher.

Use the same synthetic archive and prompts in Codex, Gemini, and Claude. Record
the client version, connection method, expected recording IDs, and results.

| Synthetic case | Prompt and expected behavior |
| --- | --- |
| Late, paraphrased evidence | Ask, “What happened to the freight schedule?” when a passage late in a long call says the shipment moved. Check that the assistant locates and cites that passage. |
| Changing commitments | Put an agreement for Tuesday in an earlier call and a change to Friday in a later call. Ask, “Did the delivery date change?” Check the dates and playback targets for both citations. |
| Duplicate contact names | Link recordings to two contacts named Alex. Ask about a call with Alex and check that the assistant asks which contact you mean. |
| Corrected transcript | Save an edit after the search and before reading context. Check that a stale revision prompts a fresh search before the assistant quotes the corrected passage. |
| Missing or inaccessible evidence | Ask about a topic absent from the connected account or present only in a second account. Check that the assistant reports which evidence it found and surfaces incomplete coverage when reported. |

For every research case, check that no transcription job, recording change, or
public share was created. Check revoked connections, inaccessible recording IDs,
and the upload-page handoff with the same synthetic accounts. If the review includes
the transcription tool, test it separately with and without the required permission.

| Release check | Current status |
| --- | --- |
| Codex connection and multi-step research | Not tested in a platform account |
| ChatGPT web connection and OAuth | Not tested in a platform account |
| ChatGPT Android use and sign-in return | Not tested |
| Claude web/mobile connector | Not tested in a platform account |
| Gemini custom/reviewed app eligibility and web/mobile | Not verified |
| Public listings, reviewer demo, publisher verification | Not submitted |

Update statuses with dated evidence after real tests. Local unit/protocol tests
are separate from platform account tests. Submission, approval, and publication
are separate actions; configuration templates are not submission-ready packages.
