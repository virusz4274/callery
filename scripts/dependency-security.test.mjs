import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { ZipArchive } from 'archiver';
import { resolvePackageChain } from './dependency-resolution.mjs';
import { prepareWindowsStandalone } from './prepare-standalone.mjs';

const chains = [
    ['eslint-config-next', '@next/eslint-plugin-next', 'fast-glob', 'micromatch', 'braces'],
    ['vinext', 'vite-plugin-commonjs', 'vite-plugin-dynamic-import', 'fast-glob', 'micromatch', 'braces'],
];
const directories = [...new Set(chains.map(resolvePackageChain))];
const require = createRequire(import.meta.url);

test('SVGO preserves used CSS selectors while removing unused rules', () => {
    const directory = resolvePackageChain(['@serwist/next', 'webpack', 'minimizer-webpack-plugin', 'svgo']);
    const { optimize } = createRequire(path.join(directory, 'package.json'))('svgo');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><style>.primary{fill:#ff0000}.unused{fill:blue}</style><g class="primary"><path d="M0 0h10v10H0z"/></g></svg>';
    const result = optimize(svg, { multipass: true });
    assert.match(result.data, /<svg/);
    assert.match(result.data, /<path/);
    assert.match(result.data, /fill:\s*red/);
    assert.doesNotMatch(result.data, /\.unused/);
});

for (const directory of directories) {
    const braces = require(path.join(directory, 'index.js'));
    test('braces preserves ordinary expansion, balanced nesting, escaped and quoted literals', () => {
        assert.deepEqual(braces.expand('src/{app,lib}/{a,b}.ts'), [
            'src/app/a.ts', 'src/app/b.ts', 'src/lib/a.ts', 'src/lib/b.ts',
        ]);
        assert.deepEqual(braces.expand('clip-{01..03}.wav'), ['clip-01.wav', 'clip-02.wav', 'clip-03.wav']);
        assert.equal(braces.compile('src/{app,lib}/*.ts'), 'src/(app|lib)/*.ts');
        assert.doesNotThrow(() => braces.compile('{'.repeat(100) + 'a' + '}'.repeat(100)));
        assert.doesNotThrow(() => braces.compile('\\{'.repeat(1_500) + 'a' + '\\}'.repeat(1_500)));
        assert.doesNotThrow(() => braces.compile('"' + '{'.repeat(3_500) + 'a' + '}'.repeat(3_500) + '"'));
    });
}

test('Archiver 8 produces a readable ZIP with streamed audio, Unicode paths and transcript files', async () => {
    const fflateDirectory = resolvePackageChain(['vinext', '@vercel/og', 'satori', 'fflate']);
    const { unzipSync } = createRequire(path.join(fflateDirectory, 'package.json'))('fflate');
    const archive = new ZipArchive({ zlib: { level: 9 } });
    const chunks = [];
    const complete = new Promise((resolve, reject) => {
        archive.on('data', chunk => chunks.push(chunk));
        archive.on('error', reject);
        archive.on('end', resolve);
    });
    archive.append('viewer content', { name: 'viewer.html' });
    archive.append(Readable.from([Buffer.from([0, 1, 2, 255])]), { name: 'Contacts/മലയാളം/2026/10/clip.wav' });
    archive.append(JSON.stringify({ transcript: 'Call transcript' }), { name: 'recording.json' });
    await archive.finalize();
    await complete;
    const files = unzipSync(Buffer.concat(chunks));
    assert.equal(Buffer.from(files['viewer.html']).toString(), 'viewer content');
    assert.deepEqual(Buffer.from(files['Contacts/മലയാളം/2026/10/clip.wav']), Buffer.from([0, 1, 2, 255]));
    assert.deepEqual(JSON.parse(Buffer.from(files['recording.json']).toString()), { transcript: 'Call transcript' });
});

test('Archiver glob traversal preserves Unicode filenames and excludes ignored audio', async () => {
    const temporary = mkdtempSync(path.join(tmpdir(), 'callery-archive-glob-'));
    try {
        mkdirSync(path.join(temporary, 'മലയാളം'), { recursive: true });
        writeFileSync(path.join(temporary, 'മലയാളം', 'call.wav'), Buffer.from([1, 2, 3]));
        writeFileSync(path.join(temporary, 'മലയാളം', 'skip.wav'), 'ignored');
        writeFileSync(path.join(temporary, 'transcript.json'), '{"synthetic":true}');
        const archive = new ZipArchive();
        const chunks = [];
        const complete = new Promise((resolve, reject) => {
            archive.on('data', chunk => chunks.push(chunk));
            archive.on('error', reject); archive.on('end', resolve);
        });
        archive.glob('**/*.{wav,json}', { cwd: temporary, ignore: ['**/skip.wav'] });
        await archive.finalize(); await complete;
        const directory = resolvePackageChain(['vinext', '@vercel/og', 'satori', 'fflate']);
        const { unzipSync } = createRequire(path.join(directory, 'package.json'))('fflate');
        const files = unzipSync(Buffer.concat(chunks));
        assert.deepEqual(Object.keys(files).sort(), ['transcript.json', 'മലയാളം/call.wav']);
        assert.deepEqual(Buffer.from(files['മലയാളം/call.wav']), Buffer.from([1, 2, 3]));
    } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('Serwist and Sentry glob consumers retain discovery, ignore and cancellation behavior', async () => {
    const temporary = mkdtempSync(path.join(tmpdir(), 'callery-build-glob-'));
    try {
        mkdirSync(path.join(temporary, 'nested'), { recursive: true });
        writeFileSync(path.join(temporary, 'nested', 'route.js'), 'fixture');
        writeFileSync(path.join(temporary, 'nested', 'route.js.map'), 'fixture');
        for (const chain of [['@serwist/next', 'glob'], ['@sentry/nextjs', '@sentry/bundler-plugins', 'glob']]) {
            const directory = resolvePackageChain(chain);
            const { glob } = createRequire(path.join(directory, 'package.json'))('glob');
            assert.deepEqual(await glob('**/*', { cwd: temporary, nodir: true, ignore: ['**/*.map'] }), ['nested/route.js']);
            await assert.rejects(glob('**/*', { cwd: temporary, signal: AbortSignal.abort(new Error('Synthetic cancellation')) }), /Synthetic cancellation/);
        }
    } finally { rmSync(temporary, { recursive: true, force: true }); }
});

test('Google query serialization handles ordinary contacts filters and malformed own toString values', () => {
    const directory = resolvePackageChain(['@googleapis/people', 'googleapis-common', 'qs']);
    const qs = createRequire(path.join(directory, 'package.json'))('qs');
    assert.equal(qs.stringify({ personFields: ['names', 'phoneNumbers'] }, { arrayFormat: 'comma' }), 'personFields=names%2CphoneNumbers');
    assert.doesNotThrow(() => qs.stringify({ fields: [{ toString: 1 }] }, { arrayFormat: 'comma' }));
});

test('Miniflare Undici performs isolated fetches and enforces integrity with its patched dispatcher', async () => {
    const directory = resolvePackageChain(['cf', 'miniflare', 'undici']);
    const { MockAgent, fetch } = createRequire(path.join(directory, 'package.json'))('undici');
    const dispatcher = new MockAgent(); dispatcher.disableNetConnect();
    try {
        const pool = dispatcher.get('https://dependency-fixture.invalid');
        pool.intercept({ path: '/ok' }).reply(200, 'synthetic response');
        assert.equal(await (await fetch('https://dependency-fixture.invalid/ok', { dispatcher })).text(), 'synthetic response');
        pool.intercept({ path: '/integrity' }).reply(200, 'synthetic response');
        await assert.rejects(fetch('https://dependency-fixture.invalid/integrity', { dispatcher, integrity: `SHA256-${Buffer.alloc(32).toString('base64')}` }), /fetch failed/);
    } finally { await dispatcher.close(); }
});

test('SMTP message construction retains one quoted display-name recipient without sending mail', async () => {
    const nodemailer = require('nodemailer');
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
    const message = await transport.sendMail({ from: 'Callery <sender@example.test>', to: '"Synthetic; recipient" <recipient@example.test>', subject: 'Synthetic verification', text: 'Fixture only' });
    assert.deepEqual(message.envelope.to, ['recipient@example.test']);
    assert.match(message.message.toString(), /Synthetic verification/);
    transport.close();
});

test('Windows standalone repairs file-typed directory links and rejects external targets', { skip: process.platform !== 'win32' }, () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), 'vosift-standalone-test-'));
    try {
        const output = path.join(sandbox, 'output');
        const target = path.join(output, 'package');
        mkdirSync(target, { recursive: true });
        writeFileSync(path.join(target, 'index.js'), 'module.exports = 42;');
        const link = path.join(output, 'dependency');
        symlinkSync('package', link, 'file');
        assert.throws(() => statSync(link), { code: 'EPERM' });
        assert.equal(prepareWindowsStandalone(output), 1);
        assert.equal(readFileSync(path.join(link, 'index.js'), 'utf8'), 'module.exports = 42;');
        assert.equal(prepareWindowsStandalone(output), 0);
        const outside = path.join(sandbox, 'outside');
        mkdirSync(outside);
        writeFileSync(path.join(outside, 'keep.txt'), 'keep');
        symlinkSync('../outside', path.join(output, 'escape'), 'file');
        assert.throws(() => prepareWindowsStandalone(output), /outside the build output/);
        assert.equal(readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
    } finally {
        // This fixture was created here; never delete a caller-provided path.
        assert.equal(path.dirname(sandbox), path.resolve(tmpdir()));
        assert.ok(path.basename(sandbox).startsWith('vosift-standalone-test-'));
        rmSync(sandbox, { recursive: true, force: true });
    }
});
