# Callery AI integrations

**Self-hosting?** Copy your MCP URL from **Settings → Integrations → Connected
apps**. Paste it into an eligible AI client and select OAuth. Callery supports
dynamic client registration (DCR), so a custom connection needs no packaged
plugin or shared API key. See the [client setup guide](../docs/mcp-platforms.md).

## Prepare the managed integrations

Run the following command from the repository root with dependencies installed.

```sh
pnpm integrations:pack
```

The command uses the managed app origin `https://app.getcallery.com` from
[the public production profile](../deployment/production.json). It runs offline,
ignores local environment settings and creates two files under the Git-ignored
`release-artifacts/integrations/` directory.

- `chatgpt.zip` contains `plugin.json`, `mcp.json` and `assets/callery-logo.png`.
- `gemini.md` gives the MCP and OAuth URLs, scopes and a test prompt for manual setup.

Each build targets a single instance. Choose a new folder with `--out` for
repeat builds. To test another deployment, supply its HTTPS origin without a path.

```sh
pnpm integrations:pack --origin https://preview.example.com --out release-artifacts/preview
```

Packaging never publishes, registers accounts or checks a live service. Keep
API keys, client secrets and reviewer credentials out of templates and builds.

## ChatGPT

Test the endpoint as a [custom MCP server](https://developers.openai.com/api/docs/guides/custom-mcp-server)
with OAuth and DCR. Verify consent, transcript retrieval, token refresh and
disconnection with a synthetic archive. Review the identity and permissions
before following [OpenAI's submission guide](https://developers.openai.com/plugins/deploy/submission).
The draft developer name must match the verified publisher. Check the listing
links, icon, review cases, demo and reviewer access before submitting.

OpenAI requires the server's `extensions["com.openai"].auth` block for OAuth.
The [generic MCP schema](https://agent-plugins.org/schemas/1.0.0/mcp.schema.json)
currently rejects that extension. Keep it for ChatGPT and check the package
with OpenAI's validator.

## Claude

Add a remote connector using `https://YOUR_CALLERY_ORIGIN/mcp/v1`, with OAuth.
The connector directory form needs live server, listing, documentation, privacy,
support, and reviewer details. Optional plugin packaging is a separate step; a
desktop extension is not required for this remote integration.

## Gemini

Use the values in `gemini.md` when configuring the managed endpoint. Check
account and category eligibility, domain ownership and protocol requirements
before registering with the [Connected Apps Platform](https://developers.google.com/connected-apps/mcp/).
Enter the settings manually in Google's console.

See [platform setup and review checklist](../docs/mcp-platforms.md). Run real
web/mobile acceptance checks before claiming a client is supported.
