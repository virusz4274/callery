// Build from independent source snapshots. Never read deployment .env files or
// write generated files into the checkout used by a running development server.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sourceFileAllowed, isolatedEnvironment } from './ci-acceptance.mjs';

const root = process.cwd();
const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const requiredNode = (await readFile(path.join(root, '.nvmrc'), 'utf8')).trim();
if (process.versions.node !== requiredNode) throw new Error(`Use host Node ${requiredNode}; found ${process.versions.node}.`);
const safe = isolatedEnvironment(process.env);
safe.PATH = `${path.dirname(process.execPath)}${path.delimiter}${safe.PATH || ''}`;
if (`pnpm@${execFileSync('pnpm', ['--version'], { env: safe, encoding: 'utf8' }).trim()}` !== manifest.packageManager) throw new Error('Use the pinned host pnpm version.');
const selected = process.argv.find(arg => arg.startsWith('--target='))?.slice('--target='.length) || 'all';
const targets = [
  { name: 'next-selfhost', script: 'build', billing: 'false' },
  { name: 'next-managed', script: 'build', billing: 'true' },
  { name: 'vinext', script: 'build:vinext', billing: 'false' },
  { name: 'vinext-managed', script: 'build:vinext:production', billing: 'true', liveDodoBindings: true },
  { name: 'vinext-worker-launch', script: 'build:vinext:production', billing: 'true', liveDodoBindings: true, workerBackground: true },
  { name: 'vinext-worker-dodo-test', script: 'build:vinext', billing: 'true', workerBackground: true, workerDodoTest: true },
].filter(target => selected === 'all' || selected === target.name);
if (!targets.length) throw new Error('Use --target=all, next-selfhost, next-managed, vinext, vinext-managed, vinext-worker-launch or vinext-worker-dodo-test.');
const files = [...new Set(execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' })
  .split('\0').filter(file => file && sourceFileAllowed(file)))];
const temporary = await mkdtemp(path.join(tmpdir(), 'callery-runtime-builds-'));
const keep = process.argv.includes('--keep');
try {
  // Snapshot every target before the first build so no generated declarations,
  // PWA output or vinext metadata can contaminate another target's inputs.
  for (const target of targets) {
    const destination = path.join(temporary, target.name);
    await mkdir(destination);
    for (const file of files) {
      const output = path.join(destination, file);
      await mkdir(path.dirname(output), { recursive: true });
      try { await copyFile(path.join(root, file), output); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    await symlink(path.join(root, 'node_modules'), path.join(destination, 'node_modules'), 'dir');
    // Dependencies were verified in the source checkout. pnpm must not try to
    // install through the snapshot's read-shared node_modules symlink.
    const workspaceFile = path.join(destination, 'pnpm-workspace.yaml');
    let workspace = '';
    try { workspace = await readFile(workspaceFile, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    workspace = /^verifyDepsBeforeRun:/m.test(workspace)
      ? workspace.replace(/^verifyDepsBeforeRun:.*$/m, 'verifyDepsBeforeRun: false')
      : `${workspace}\nverifyDepsBeforeRun: false\n`;
    await writeFile(workspaceFile, workspace);
  }
  for (const target of targets) {
    console.log(`Building ${target.name} in ${path.join(temporary, target.name)}`);
    const environment = { ...safe, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1',
      NEXT_PUBLIC_APP_URL: 'http://127.0.0.1:19473', NEXT_PUBLIC_ENABLE_BILLING: target.billing,
      MONGODB_URI: 'mongodb://127.0.0.1:1/isolated_build', MONGODB_CONNECTION_MODE: 'default', EMAIL_PROVIDER: target.billing === 'true' ? 'smtp' : 'none',
      SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', SMTP_SECURE: 'false', EMAIL_FROM: 'fixture@build.invalid',
      BETTER_AUTH_SECRET: randomBytes(32).toString('hex'), GOOGLE_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      SHARE_LINK_SECRET: randomBytes(32).toString('hex'), SENTRY_SUPPRESS_INSTRUMENTATION_FILE_WARNING: '1',
      ...(target.liveDodoBindings ? { DODO_PAYMENTS_LIVE_ENABLED: 'true', DODO_PAYMENTS_LIVE_COLLECTION_ENABLED: 'true' } : {}),
      ...(target.workerBackground ? { CALLERY_WORKER_BACKGROUND: 'true', CALLERY_WORKER_MEDIA_BUCKET: 'callery-fixture-media' } : {}),
      ...(target.workerDodoTest ? { NEXT_PUBLIC_APP_URL: 'https://callery-preview.example.invalid', CALLERY_WORKER_DODO_TEST: 'true',
        DODO_PAYMENTS_TEST_PORTAL_REVIEWED: 'true', DODO_PAYMENTS_LIVE_ENABLED: 'true', DODO_PAYMENTS_LIVE_COLLECTION_ENABLED: 'true' } : {}),
    };
    await new Promise((resolve, reject) => {
      const child = spawn('pnpm', ['run', target.script], { cwd: path.join(temporary, target.name), env: environment, stdio: 'inherit' });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(new Error(`${target.name} exited with ${code}.`)));
    });
    if (target.workerBackground) {
      const output = path.join(temporary, target.name, '.cloudflare/output/v0/workers/default');
      const config = JSON.parse(await readFile(path.join(output, 'worker.config.json'), 'utf8'));
      for (const key of ['RECORDING_QUEUE', 'MAINTENANCE_QUEUE', 'MEDIA_BUCKET', 'EXPORT_WORKFLOW', 'SONIOX_WEBHOOK_SECRET']) {
        assert.ok(config.env[key], `Worker launch binding missing: ${key}`);
      }
      const consumers = config.triggers.filter(trigger => trigger.type === 'queue' && trigger.deadLetterQueue);
      const workerName = target.workerDodoTest ? 'callery-preview' : 'callery';
      assert.equal(consumers.length, 2);
      assert.equal(config.env.CALLERY_MAX_ACTIVE_JOBS.value, '16');
      assert.equal(config.env.CALLERY_MAX_PROVIDER_JOBS.value, '64');
      assert.equal(consumers.find(trigger => trigger.name === `${workerName}-recordings`)?.maxConcurrency, 24);
      assert.equal(consumers.find(trigger => trigger.name === `${workerName}-maintenance`)?.maxConcurrency, 2);
      assert.equal(config.triggers.filter(trigger => trigger.type === 'scheduled').length, 1);
      assert.ok(config.exports.ExportWorkflow);
      const worker = await readFile(path.join(output, 'assets/sw.js'), 'utf8');
      assert.match(worker, /\/_next\/static\//);
      assert.match(worker, /\/push-sw\.js/);
      assert.doesNotMatch(worker, /self\.__SW_MANIFEST/);
      console.log('Worker launch queues, R2, Workflow and service worker verified.');
      if (target.workerDodoTest) {
        assert.equal(config.env.NEXT_PUBLIC_APP_URL.value, environment.NEXT_PUBLIC_APP_URL);
        assert.equal(config.env.DODO_PAYMENTS_LIVE_ENABLED.value, 'false');
        assert.equal(config.env.DODO_PAYMENTS_LIVE_COLLECTION_ENABLED.value, 'false');
        assert.equal(config.env.DODO_PAYMENTS_TEST_PORTAL_REVIEWED.value, 'true');
        assert.equal(config.env.DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON, undefined);
        for (const key of ['DODO_PAYMENTS_API_KEY', 'DODO_PAYMENTS_WEBHOOK_KEY', 'DODO_PAYMENTS_BUSINESS_ID', 'DODO_PAYMENTS_BRAND_ID']) {
          assert.equal(config.env[key]?.type, 'secret', `Worker Test Mode secret slot missing: ${key}`);
        }
        console.log('Worker Dodo Test Mode origin, secret slots, portal review and live-mode isolation verified.');
      }
    }
  }
} finally {
  if (keep) console.log(`Retained isolated build snapshots: ${temporary}`);
  else await rm(temporary, { recursive: true, force: true });
}
