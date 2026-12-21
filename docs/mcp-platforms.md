# Connect AI assistants to Callery

In **Settings → Integrations → Connected apps**, select **Copy MCP URL**.
Add that URL in your AI app, choose **OAuth**, sign in to Callery and review the
permissions. A custom connection needs no shared API key or public listing.

Each self-hosted business uses its own `https://YOUR_CALLERY_ORIGIN/mcp/v1`.
Sign-in and access to recordings stay on that instance. The AI client receives
the results of authorized tool calls, which can include private transcript text.
The planned directory integrations target managed Callery at
`https://app.getcallery.com/mcp/v1`. They do not route requests to self-hosted servers.
The AI service must be able to reach Callery's MCP and sign-in URLs over HTTPS.
Use the exact URL, including `/mcp/v1`. The CRM API URL ends in `/api/v1`.
Check your AI provider's account and workspace requirements below.

## Choose authentication

For ChatGPT and public user-facing connections, choose **OAuth**. The client
discovers Callery's authorization endpoints, opens Callery sign-in and consent,
and receives a resource-bound token. The initial MCP OAuth challenge requests
`recordings:read` for personal recording access and `offline_access` for token
refresh. If you explicitly request transcription, clients that support additional
consent can ask for `recordings:transcribe` while keeping previously granted read
and refresh access. Transcription can use your account's processing allowance.

For clients that support a fixed bearer credential, create a separately named API
key in **Settings → Integrations**. Put it in that client's secure credential
store or header configuration, never in a public package or prompt. API-key
rotation and OAuth reconnection are different operations. Disconnect an OAuth app
or revoke an API key in Callery to stop its future authorized requests.

OAuth grants are bound to the requested resource. A token issued for `/api/v1`
cannot access `/mcp/v1` or vice versa. Signing out of Callery or ending the
authorizing session can require reconnecting the AI app. Never paste a browser
session token into a client.

### Check a self-hosted server

Select **Check MCP setup** next to the URL. Callery tests the sign-in challenge
and discovery routes from your browser without sending credentials or reading
recordings. A pass confirms the local configuration. Connecting from the AI
app also checks reachability from that service and the sign-in callback.

From a machine that can reach the public instance, set the origin once and run
these discovery checks. They need no credentials.

```sh
ORIGIN=https://callery.example.com
curl -fsS "$ORIGIN/.well-known/oauth-protected-resource/mcp/v1"
curl -fsS "$ORIGIN/.well-known/oauth-authorization-server/api/auth"
curl -fsS "$ORIGIN/api/auth/.well-known/oauth-authorization-server"
```

The first response should identify the exact MCP URL and the issuer ending
in `/api/auth`. Both issuer discovery paths must return JSON with the same
authorization, token and registration endpoints and support for S256.
Forward the `Authorization` and `WWW-Authenticate` headers through the reverse
proxy. An unauthenticated POST to the MCP endpoint returns 401 with discovery
information. Visiting the URL in a browser sends GET and returns 405 by design.

## What assistants can do

| Tool | Purpose |
| --- | --- |
| `search_recordings` | Find conversations with optional contact/date filters and return evidence and Callery links. |
| `list_recordings` | Browse the personal recording archive with contact, date, archive, star, tag, and keyword filters. |
| `get_call_summaries` | Collect saved summaries, private links and transcript availability across calls. Flags missing, outdated and shortened summaries. |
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

Try asking, “Summarize my five most recent calls with Alex. Which ones still
need a follow-up?” The assistant can resolve Alex's contact and use
`get_call_summaries` to read saved summaries. The tool returns five calls by
default, up to ten per page, newest first. It accepts a linked `contactId`,
inclusive UTC dates in `YYYY-MM-DD` format and archive, star and tag filters.
Use the next page when `hasMore` is true. For summaries longer than 1,600
characters, `summaryTruncated` indicates that `get_recording` has the full text.
Missing and stale summaries return `null`. A recap never launches a processing job.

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
boolean `isStarred`, and up to 50 `tags`. All requested tags must match, ignoring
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

1. On ChatGPT web, open **Plugins → + → Add custom MCP server**. Workspace
   permissions can limit this option.
2. Name it **Callery**, paste the MCP URL into **Server URL** and choose **OAuth**.
   Choose dynamic client registration (DCR) if prompted. Callery also supports
   client ID metadata documents (CIMD).
3. Review the warning, select **Create as a plugin** and install it. Complete
   Callery sign-in and approve the requested permissions when prompted.
4. In a conversation, type `@`, select Callery and ask for your latest calls.
   Open a result to check that it links to the correct private recording.

Android availability and the sign-in return need separate testing on the target
account and device.

Self-hosted connections need only the custom server setup above. For a public
listing, use the [managed integration build](../integrations/README.md) and
validate the tools against the deployed service.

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

Google currently limits custom Gemini Apps connections to US users aged 18 or
older with a personal Google Account, History on and English selected. Work and
school accounts cannot use this setup. Check [Google's availability requirements](https://support.google.com/gemini/answer/17209137?hl=en)
before troubleshooting the server.

1. On Gemini web, open **Settings → Connected Apps**. Some accounts show this
   under **Personal Intelligence**.
2. Under **Custom apps**, add the MCP URL and choose **Next**. Callery supports
   dynamic registration, so leave manual client credentials empty.
3. Complete Callery sign-in and consent. Type `@` and select Callery to try
   a search. Google makes connected custom apps available on web and mobile.

[Gemini Enterprise](https://docs.cloud.google.com/gemini/enterprise/docs/connectors/custom-mcp-server/set-up-custom-mcp-server)
has a separate administrator setup with a registered OAuth client, client secret
and Google callback URL. Its setup has not been verified with Callery.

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

For the managed service, run `pnpm integrations:pack` from the repository root.
This creates a ChatGPT plugin ZIP and a Gemini configuration guide in
`release-artifacts/integrations/`. It makes no network calls. The ZIP contains
the OAuth configuration, logo, draft listing and reviewer scenarios. The Gemini
guide lists the values for manual entry in Google's console.

Before submitting, verify the following against the deployed service.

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
