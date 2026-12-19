import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { productionAppEnvironment, runProductionApp } from './production-app.mjs';

test('production app uses only committed public origins and preserves runtime credentials', async () => {
  const saved = { NEXT_PUBLIC_APP_URL: 'https://test-instance.invalid', DODO_PAYMENTS_API_KEY: 'synthetic-server-fixture', PATH: '/host/tools' };
  const environment = productionAppEnvironment(saved);
  assert.equal(environment.NEXT_PUBLIC_APP_URL, 'https://app.getcallery.com');
  assert.equal(environment.NEXT_PUBLIC_MARKETING_URL, 'https://getcallery.com');
  assert.equal(environment.NEXT_PUBLIC_ENABLE_BILLING, 'true');
  assert.equal(productionAppEnvironment({ NEXT_PUBLIC_ENABLE_BILLING: 'false' }).NEXT_PUBLIC_ENABLE_BILLING, 'false');
  assert.equal(environment.CALLERY_DEPLOYMENT, 'production');
  assert.equal(environment.DODO_PAYMENTS_API_KEY, saved.DODO_PAYMENTS_API_KEY);
  assert.equal(saved.NEXT_PUBLIC_APP_URL, 'https://test-instance.invalid');
  assert.equal(environment.PATH, '/host/tools');
  const profile = JSON.parse(await readFile(new URL('../deployment/production.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(profile).sort(), ['appOrigin', 'websiteOrigin']);
});

test('production wrapper rejects unknown actions without invoking deployment', async () => {
  await assert.rejects(runProductionApp('publish-everything'), /build or deploy/);
});

function readWorkerBindings(environment) {
  const configUrl = new URL('../cloudflare.config.ts', import.meta.url).href;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '--eval', `
    const { default: config } = await import(${JSON.stringify(configUrl)});
    console.log(JSON.stringify(config.worker.env));
  `], { env: environment, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}

test('Workers pass through deployment transcription weights with or without billing', () => {
  const weights = JSON.stringify({ soniox: 1, elevenlabs: 2, gemini: 3, openai_compat: 0.1 });
  const production = productionAppEnvironment({ TRANSCRIPTION_PRICING_JSON: weights });
  const managed = readWorkerBindings(production);
  assert.equal(managed.NEXT_PUBLIC_ENABLE_BILLING.value, 'true');
  assert.deepEqual(managed.TRANSCRIPTION_PRICING_JSON, { type: 'text', value: weights });
  assert.equal(readWorkerBindings(productionAppEnvironment({})).TRANSCRIPTION_PRICING_JSON, undefined);

  const selfhost = readWorkerBindings({ NEXT_PUBLIC_ENABLE_BILLING: 'false', TRANSCRIPTION_PRICING_JSON: weights });
  assert.deepEqual(selfhost.TRANSCRIPTION_PRICING_JSON, { type: 'text', value: weights });
});

test('Worker declares Google OAuth and Contacts only when selected at build time', () => {
  const disabled = readWorkerBindings(productionAppEnvironment({}));
  for (const key of ['NEXT_PUBLIC_GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_TOKEN_ENCRYPTION_KEY', 'NEXT_PUBLIC_GOOGLE_REDIRECT_URI']) {
    assert.equal(disabled[key], undefined);
  }
  const id = 'synthetic-client.apps.googleusercontent.com';
  const google = { NEXT_PUBLIC_GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: 'synthetic-oauth-secret',
    GOOGLE_TOKEN_ENCRYPTION_KEY: 'synthetic-encryption-secret' };
  const login = readWorkerBindings(productionAppEnvironment(google));
  assert.deepEqual(login.NEXT_PUBLIC_GOOGLE_CLIENT_ID, { type: 'text', value: id });
  assert.deepEqual(login.GOOGLE_CLIENT_SECRET, { type: 'secret' });
  assert.equal(login.GOOGLE_TOKEN_ENCRYPTION_KEY, undefined);
  const callback = 'https://app.getcallery.com/api/auth/google/callback';
  const contacts = readWorkerBindings(productionAppEnvironment({ ...google, CALLERY_WORKER_GOOGLE_CONTACTS: 'true',
    NEXT_PUBLIC_GOOGLE_REDIRECT_URI: callback }));
  assert.deepEqual(contacts.GOOGLE_TOKEN_ENCRYPTION_KEY, { type: 'secret' });
  assert.deepEqual(contacts.NEXT_PUBLIC_GOOGLE_REDIRECT_URI, { type: 'text', value: callback });
  assert.equal(JSON.stringify(contacts).includes('synthetic-oauth-secret'), false);
  assert.equal(JSON.stringify(contacts).includes('synthetic-encryption-secret'), false);
  assert.throws(() => readWorkerBindings(productionAppEnvironment({ CALLERY_WORKER_GOOGLE_CONTACTS: 'true' })),
    /requires NEXT_PUBLIC_GOOGLE_CLIENT_ID/);
});

test('Worker declares optional browser push and server Sentry secrets without embedding their values', () => {
  const disabled = readWorkerBindings(productionAppEnvironment({}));
  for (const key of ['NEXT_PUBLIC_VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_CONTACT_EMAIL', 'SENTRY_DSN']) {
    assert.equal(disabled[key], undefined);
  }
  const enabled = readWorkerBindings(productionAppEnvironment({
    NEXT_PUBLIC_VAPID_PUBLIC_KEY: 'synthetic-public-key', VAPID_PRIVATE_KEY: 'synthetic-vapid-secret',
    VAPID_CONTACT_EMAIL: 'synthetic-contact@example.invalid', CALLERY_WORKER_SENTRY: 'true',
    SENTRY_DSN: 'synthetic-server-dsn',
  }));
  assert.deepEqual(enabled.NEXT_PUBLIC_VAPID_PUBLIC_KEY, { type: 'text', value: 'synthetic-public-key' });
  for (const key of ['VAPID_PRIVATE_KEY', 'VAPID_CONTACT_EMAIL', 'SENTRY_DSN']) {
    assert.deepEqual(enabled[key], { type: 'secret' });
  }
  const serialized = JSON.stringify(enabled);
  for (const value of ['synthetic-vapid-secret', 'synthetic-contact@example.invalid', 'synthetic-server-dsn']) {
    assert.equal(serialized.includes(value), false);
  }
});

test('production Worker keeps Dodo credentials server-only and collection opt-in', () => {
  const secretNames = ['DODO_PAYMENTS_API_KEY', 'DODO_PAYMENTS_BRAND_ID', 'DODO_PAYMENTS_BUSINESS_ID', 'DODO_PAYMENTS_WEBHOOK_KEY'];
  const off = readWorkerBindings(productionAppEnvironment({ DODO_PAYMENTS_API_KEY: 'fixture-credential',
    DODO_PAYMENTS_COLLECTION_ENABLED: 'true', DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED: 'true' }));
  assert.equal(off.DODO_PAYMENTS_MODE.value, 'off');
  assert.equal(off.DODO_PAYMENTS_COLLECTION_ENABLED.value, 'false');
  assert.equal(off.DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED.value, 'false');
  for (const key of secretNames) assert.equal(off[key], undefined);

  for (const mode of ['test', 'live']) {
    const environment = { CALLERY_WORKER_BACKGROUND: 'true', CALLERY_WORKER_MEDIA_BUCKET: 'fixture-bucket', DODO_PAYMENTS_MODE: mode };
    const paused = readWorkerBindings(productionAppEnvironment(environment));
    assert.equal(paused.DODO_PAYMENTS_MODE.value, mode);
    assert.equal(paused.DODO_PAYMENTS_COLLECTION_ENABLED.value, 'false');
    assert.equal(paused.DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED.value, 'false');

    const collecting = readWorkerBindings(productionAppEnvironment({ ...environment, DODO_PAYMENTS_API_KEY: 'fixture-credential',
      DODO_PAYMENTS_COLLECTION_ENABLED: 'true', DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED: 'true' }));
    assert.equal(collecting.DODO_PAYMENTS_MODE.value, mode);
    assert.equal(collecting.DODO_PAYMENTS_COLLECTION_ENABLED.value, 'true');
    assert.equal(collecting.DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED.value, 'true');
    for (const key of secretNames) assert.deepEqual(collecting[key], { type: 'secret' });
    assert.deepEqual(Object.keys(collecting).filter(key => key.startsWith('DODO_PAYMENTS_')).sort(), [
      ...secretNames, 'DODO_PAYMENTS_MODE', 'DODO_PAYMENTS_COLLECTION_ENABLED', 'DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED',
    ].sort());
    assert.equal(collecting.NEXT_PUBLIC_APP_URL.value, 'https://app.getcallery.com');
    assert.equal(collecting.NEXT_PUBLIC_MARKETING_URL.value, 'https://getcallery.com');
    assert.equal(JSON.stringify(collecting).includes('fixture-credential'), false);
  }

  const selfhost = readWorkerBindings(productionAppEnvironment({ NEXT_PUBLIC_ENABLE_BILLING: 'false' }));
  assert.equal(Object.keys(selfhost).some(key => key.startsWith('DODO_PAYMENTS_')), false);
});

test('Worker preview defaults to self-host and binds its own public settings', () => {
  const environment = {
    CALLERY_WORKER_BACKGROUND: 'true', CALLERY_WORKER_MEDIA_BUCKET: 'fixture-bucket',
    NEXT_PUBLIC_APP_URL: 'https://preview.example.invalid', NEXT_PUBLIC_MARKETING_URL: 'https://website.example.invalid',
  };
  const preview = readWorkerBindings(environment);
  assert.equal(preview.NEXT_PUBLIC_APP_URL.value, environment.NEXT_PUBLIC_APP_URL);
  assert.equal(preview.NEXT_PUBLIC_MARKETING_URL.value, environment.NEXT_PUBLIC_MARKETING_URL);
  assert.equal(preview.NEXT_PUBLIC_ENABLE_BILLING.value, 'false');
  assert.equal(preview.CALLERY_MAX_ACTIVE_JOBS.value, '4');
  assert.equal(Object.keys(preview).some(key => key.startsWith('DODO_PAYMENTS_')), false);

  const managed = readWorkerBindings({ ...environment, NEXT_PUBLIC_ENABLE_BILLING: 'true', DODO_PAYMENTS_MODE: 'test',
    DODO_PAYMENTS_COLLECTION_ENABLED: 'true' });
  assert.equal(managed.NEXT_PUBLIC_ENABLE_BILLING.value, 'true');
  assert.equal(managed.CALLERY_MAX_ACTIVE_JOBS.value, '16');
  assert.deepEqual(managed.DODO_PAYMENTS_API_KEY, { type: 'secret' });
  assert.equal(managed.DODO_PAYMENTS_MODE.value, 'test');
  assert.equal(managed.DODO_PAYMENTS_COLLECTION_ENABLED.value, 'true');
  assert.equal(managed.DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED.value, 'false');
});

test('Worker rejects invalid payment modes and unsafe profiles before deployment', () => {
  const environment = { NEXT_PUBLIC_APP_URL: 'https://preview.example.invalid', NEXT_PUBLIC_ENABLE_BILLING: 'true',
    CALLERY_WORKER_BACKGROUND: 'true', CALLERY_WORKER_MEDIA_BUCKET: 'fixture-bucket' };
  for (const mode of ['', 'other']) {
    assert.throws(() => readWorkerBindings({ ...environment, DODO_PAYMENTS_MODE: mode }), /DODO_PAYMENTS_MODE must be off, test, or live/);
  }
  assert.throws(() => readWorkerBindings({ ...environment, DODO_PAYMENTS_MODE: 'live' }), /Live Mode requires the production Worker profile/);
  for (const missing of [{ CALLERY_WORKER_BACKGROUND: 'false' }, { NEXT_PUBLIC_ENABLE_BILLING: 'false' }]) {
    assert.throws(() => readWorkerBindings({ ...environment, ...missing, DODO_PAYMENTS_MODE: 'test' }), /requires CALLERY_WORKER_BACKGROUND=true and NEXT_PUBLIC_ENABLE_BILLING=true/);
  }
  for (const origin of ['https://getcallery.com', 'https://getcallery.com.', 'https://user@preview.example.invalid']) {
    assert.throws(() => readWorkerBindings({ ...environment, DODO_PAYMENTS_MODE: 'test', NEXT_PUBLIC_APP_URL: origin }), /requires an eligible HTTPS NEXT_PUBLIC_APP_URL/);
  }
});

test('Worker background uses deployment model settings and reserves managed speech models for the catalog', () => {
  const background = {
    CALLERY_WORKER_BACKGROUND: 'true', CALLERY_WORKER_MEDIA_BUCKET: 'fixture-bucket',
    NEXT_PUBLIC_APP_URL: 'https://preview.example.invalid',
  };
  const selectedModels = {
    TRANSCRIPTION_PROVIDER: 'elevenlabs',
    SONIOX_MODEL_ID: 'fixture-soniox', ELEVENLABS_MODEL_ID: 'fixture-elevenlabs',
    GEMINI_MODEL_TRANSCRIPTION: 'fixture-speech', GEMINI_MODEL_SUMMARY: 'fixture-summary',
    GEMINI_MODEL_TRANSLITERATION: 'fixture-transliteration', GEMINI_MODEL_EMBEDDING: 'fixture-embedding',
    SEARCH_EMBEDDING_DIMENSIONS: '768',
  };
  const defaults = readWorkerBindings({ ...background, GEMINI_MODEL_SUMMARY: '  ', ELEVENLABS_WEBHOOK_ID: 'off' });
  assert.equal(defaults.TRANSCRIPTION_PROVIDER.value, 'soniox');
  assert.equal(defaults.GEMINI_MODEL_SUMMARY, undefined);
  assert.equal(defaults.ELEVENLABS_WEBHOOK_ID, undefined);
  assert.equal(defaults.ELEVENLABS_API_KEY, undefined);

  const elevenlabsDefault = readWorkerBindings({ ...background, TRANSCRIPTION_PROVIDER: 'elevenlabs', ELEVENLABS_WEBHOOK_ID: 'fixture-webhook' });
  assert.deepEqual(elevenlabsDefault.ELEVENLABS_API_KEY, { type: 'secret' });
  assert.deepEqual(elevenlabsDefault.ELEVENLABS_WEBHOOK_SECRET, { type: 'secret' });
  assert.equal(elevenlabsDefault.ELEVENLABS_WEBHOOK_ID.value, 'fixture-webhook');
  const elevenlabsAdditional = readWorkerBindings({ ...background, CALLERY_WORKER_ELEVENLABS: 'true' });
  assert.equal(elevenlabsAdditional.TRANSCRIPTION_PROVIDER.value, 'soniox');
  assert.deepEqual(elevenlabsAdditional.ELEVENLABS_API_KEY, { type: 'secret' });

  const managedDefaults = readWorkerBindings(productionAppEnvironment({ ...background, CALLERY_WORKER_ELEVENLABS: 'false' }));
  assert.equal(managedDefaults.TRANSCRIPTION_PROVIDER.value, 'soniox');
  for (const key of ['SONIOX_API_KEY', 'SONIOX_WEBHOOK_SECRET', 'GOOGLE_GENERATIVE_AI_API_KEY', 'ELEVENLABS_API_KEY', 'ELEVENLABS_WEBHOOK_SECRET']) {
    assert.deepEqual(managedDefaults[key], { type: 'secret' });
  }

  const deployment = { ...background, ...selectedModels, CALLERY_WORKER_ELEVENLABS: 'true', ELEVENLABS_WEBHOOK_ID: 'fixture-webhook' };
  const selfhost = readWorkerBindings(deployment);
  for (const [key, value] of Object.entries(selectedModels)) assert.equal(selfhost[key].value, value);
  assert.equal(selfhost.ELEVENLABS_WEBHOOK_ID.value, 'fixture-webhook');
  assert.deepEqual(selfhost.ELEVENLABS_WEBHOOK_SECRET, { type: 'secret' });

  const managed = readWorkerBindings(productionAppEnvironment(deployment));
  for (const key of ['SONIOX_MODEL_ID', 'ELEVENLABS_MODEL_ID', 'GEMINI_MODEL_TRANSCRIPTION']) assert.equal(managed[key], undefined);
  for (const key of ['TRANSCRIPTION_PROVIDER', 'GEMINI_MODEL_SUMMARY', 'GEMINI_MODEL_TRANSLITERATION', 'GEMINI_MODEL_EMBEDDING', 'SEARCH_EMBEDDING_DIMENSIONS']) {
    assert.equal(managed[key].value, selectedModels[key]);
  }
  assert.equal(managed.ELEVENLABS_WEBHOOK_ID.value, 'fixture-webhook');
});

test('production commands refuse deployment files before starting a child process', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'callery-production-guard-'));
  try {
    await mkdir(path.join(directory, 'scripts'));
    await mkdir(path.join(directory, 'deployment'));
    const script = path.join(directory, 'scripts/production-app.mjs');
    await copyFile(new URL('./production-app.mjs', import.meta.url), script);
    await copyFile(new URL('../deployment/production.json', import.meta.url), path.join(directory, 'deployment/production.json'));
    const isolated = await import(pathToFileURL(script).href);
    for (const name of ['.env', '.env.production.local', '.dev.vars', '.dev.vars.production']) {
      const deploymentFile = path.join(directory, name);
      await writeFile(deploymentFile, 'SYNTHETIC_TEST_SETTING=fixture\n');
      await assert.rejects(isolated.runProductionApp('build'), /isolated checkout without \.env or \.dev\.vars files/);
      await rm(deploymentFile);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
