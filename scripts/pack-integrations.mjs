import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { ZipArchive } from 'archiver';
import production from '../deployment/production.json' with { type: 'json' };
import plugin from '../integrations/chatgpt/plugin.template.json' with { type: 'json' };
import template from '../integrations/chatgpt/mcp.template.json' with { type: 'json' };

const placeholder = 'https://your-callery.example';

function geminiGuide(origin, server) {
  const auth = server.extensions['com.openai'].auth;
  return `# Connect Callery to Gemini

On Gemini web, open **Settings → Connected Apps → Custom apps**. Add the
MCP URL below, choose **Next** and approve the requested permissions in Callery.
Callery supports dynamic client registration (DCR). Leave manual credentials empty.
Check [Google's account requirements](https://support.google.com/gemini/answer/17209137?hl=en)
if the option is missing.

| Setting | Value |
| --- | --- |
| MCP URL and OAuth resource | \`${server.url}\` |
| Transport | Streamable HTTP |
| Authorization | OAuth authorization code with PKCE (S256) |
| Initial scopes | \`${auth.baseScopes.join(' ')}\` |
| Protected resource discovery | \`${origin}/.well-known/oauth-protected-resource/mcp/v1\` |
| Issuer | \`${origin}/api/auth\` |
| Issuer discovery | \`${origin}/api/auth/.well-known/oauth-authorization-server\` |
| Client registration | \`${auth.registrationUrl}\` |
| Authorization endpoint | \`${auth.authorizationUrl}\` |
| Token endpoint | \`${auth.tokenUrl}\` |

Use an account with a synthetic recording. Select Callery in Gemini and ask
“What did we decide about the delivery date? Link to the passage.”
Check the link and compare the answer with the transcript. Disconnect the app
in **Callery → Settings → Integrations** after testing.

For publication, use the [Connected Apps Platform](https://developers.google.com/connected-apps/mcp/)
and verify the domain, application category and review requirements.
`;
}

async function pack() {
  const { values: { origin, out } } = parseArgs({ options: {
    origin: { type: 'string', default: production.appOrigin },
    out: { type: 'string', default: 'release-artifacts/integrations' },
  } });
  const url = URL.parse(origin);
  if (!url || !/^https:\/\/[^/\\@?#\s]+\/?$/i.test(origin) || !/^[a-z0-9.:[\]_-]+$/i.test(url.host) || url.origin === placeholder) {
    throw new Error('Use a public HTTPS origin without credentials, path, query or fragment.');
  }

  // Package only the public manifests and logo, independent of local deployment settings.
  const mcp = JSON.stringify(template, (_, value) =>
    typeof value === 'string' ? value.replaceAll(placeholder, () => url.origin) : value, 2);
  const guide = geminiGuide(url.origin, JSON.parse(mcp).mcpServers.callery);
  const logo = await readFile(new URL('../public/brand/callery-logo.png', import.meta.url));
  const zip = new ZipArchive();
  const date = new Date('1980-01-01T00:00:00Z');
  zip.append(JSON.stringify(plugin, null, 2) + '\n', { name: 'plugin.json', date });
  zip.append(mcp + '\n', { name: 'mcp.json', date });
  zip.append(logo, { name: 'assets/callery-logo.png', date });
  const [archive] = await Promise.all([buffer(zip), zip.finalize()]);

  await mkdir(path.dirname(out), { recursive: true });
  await mkdir(out);
  await writeFile(path.join(out, 'chatgpt.zip'), archive, { flag: 'wx' });
  await writeFile(path.join(out, 'gemini.md'), guide, { flag: 'wx' });
  console.log(`Prepared chatgpt.zip and gemini.md for ${url.origin} in ${out}. Nothing was published.`);
}

try {
  await pack();
} catch (error) {
  console.error(error.code === 'EEXIST' ? 'Output already exists. Choose a new folder with --out.' : error.message);
  process.exitCode = 1;
}
