import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolvePackageChain } from './dependency-resolution.mjs';

const command = fileURLToPath(new URL('./pack-integrations.mjs', import.meta.url));
const fflate = resolvePackageChain(['vinext', '@vercel/og', 'satori', 'fflate']);
const { unzipSync } = createRequire(path.join(fflate, 'package.json'))('fflate');

function fixture(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'callery-integrations-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, [command, ...args], {
    cwd, encoding: 'utf8', env: { NEXT_PUBLIC_APP_URL: 'https://ignored.example.com' },
  });
  return { cwd, run };
}

test('managed package uses the public app origin and includes only the plugin, MCP manifest and logo', t => {
  const { cwd, run } = fixture(t);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const folder = path.join(cwd, 'release-artifacts/integrations');
  assert.deepEqual(readdirSync(folder).sort(), ['chatgpt.zip', 'gemini.md']);
  const files = unzipSync(readFileSync(path.join(folder, 'chatgpt.zip')));
  const asset = 'assets/callery-logo.png';
  assert.deepEqual(Object.keys(files).sort(), [asset, 'mcp.json', 'plugin.json']);
  assert.deepEqual(Buffer.from(files[asset]), readFileSync(new URL('../public/brand/callery-logo.png', import.meta.url)));
  const plugin = JSON.parse(Buffer.from(files['plugin.json']));
  const branding = plugin.extensions['com.openai'].interface;
  for (const icon of [branding.logo, branding.composerIcon]) assert.equal(icon.replace(/^\.\//, ''), asset);
  const mcp = JSON.parse(Buffer.from(files['mcp.json']));
  const server = mcp.mcpServers.callery;
  const auth = server.extensions['com.openai'].auth;
  const origin = 'https://app.getcallery.com';
  assert.equal(server.url, origin + '/mcp/v1');
  assert.equal(auth.resource, server.url);
  assert.equal(auth.client.mode, 'dcr');
  const guide = readFileSync(path.join(folder, 'gemini.md'), 'utf8');
  for (const value of [server.url, auth.authorizationUrl, auth.registrationUrl, auth.tokenUrl, auth.baseScopes.join(' ')]) {
    assert.ok(guide.includes(value), value);
  }
  assert.doesNotMatch(JSON.stringify({ guide, plugin, mcp }), /ignored\.example\.com|your-callery\.example/);
});

test('a preview package uses a single explicit origin and cannot replace an existing build', t => {
  const { cwd, run } = fixture(t);
  const origin = 'https://preview.example.com:8443';
  const result = run('--origin', origin + '/', '--out', 'preview');
  assert.equal(result.status, 0, result.stderr);
  const archive = path.join(cwd, 'preview/chatgpt.zip');
  const before = readFileSync(archive);
  const server = JSON.parse(Buffer.from(unzipSync(before)['mcp.json'])).mcpServers.callery;
  const auth = server.extensions['com.openai'].auth;
  assert.equal(server.url, origin + '/mcp/v1');
  assert.equal(auth.resource, server.url);
  assert.equal(auth.authorizationUrl, origin + '/api/auth/oauth2/authorize');
  assert.equal(auth.registrationUrl, origin + '/api/auth/oauth2/register');
  assert.equal(auth.tokenUrl, origin + '/api/auth/oauth2/token');
  assert.notEqual(run('--out', 'preview').status, 0);
  assert.deepEqual(readFileSync(archive), before);
});

test('refuses malformed origins and credentials before producing any files', t => {
  const { cwd, run } = fixture(t);
  for (const origin of ['http://example.com', 'https://fixture:private@example.com', 'https://example.com/mcp/v1',
    'https://example.com/?private', 'https://example.com/#private', 'https://your-callery.example']) {
    const result = run('--origin', origin);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /HTTPS origin/);
    assert.doesNotMatch(result.stderr + result.stdout, /private/);
  }
  assert.deepEqual(readdirSync(cwd), []);
});
