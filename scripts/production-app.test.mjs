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
  `], { env: environment, encoding: 'utf8' }));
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

test('production Worker keeps Dodo credentials server-only and collection opt-in', () => {
  const paused = readWorkerBindings(productionAppEnvironment({ DODO_PAYMENTS_LIVE_ENABLED: 'true' }));
  assert.deepEqual(paused.DODO_PAYMENTS_API_KEY, { type: 'secret' });
  assert.deepEqual(paused.DODO_PAYMENTS_WEBHOOK_KEY, { type: 'secret' });
  assert.equal(paused.DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON, undefined);

  const reviewed = readWorkerBindings(productionAppEnvironment({ DODO_PAYMENTS_LIVE_ENABLED: 'true',
    DODO_PAYMENTS_LIVE_COLLECTION_ENABLED: 'true', DODO_PAYMENTS_API_KEY: 'fixture-credential' }));
  assert.deepEqual(reviewed.DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON, { type: 'secret' });
  assert.deepEqual(Object.keys(reviewed).filter(key => key.startsWith('DODO_PAYMENTS_')).sort(), [
    'DODO_PAYMENTS_API_KEY', 'DODO_PAYMENTS_BRAND_ID', 'DODO_PAYMENTS_BUSINESS_ID',
    'DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON', 'DODO_PAYMENTS_LIVE_COLLECTION_ENABLED',
    'DODO_PAYMENTS_LIVE_ENABLED', 'DODO_PAYMENTS_LIVE_PORTAL_REVIEWED', 'DODO_PAYMENTS_WEBHOOK_KEY',
  ]);
  assert.equal(reviewed.NEXT_PUBLIC_APP_URL.value, 'https://app.getcallery.com');
  assert.equal(reviewed.NEXT_PUBLIC_MARKETING_URL.value, 'https://getcallery.com');
  assert.equal(JSON.stringify(reviewed).includes('fixture-credential'), false);

  const selfhost = readWorkerBindings(productionAppEnvironment({ NEXT_PUBLIC_ENABLE_BILLING: 'false', DODO_PAYMENTS_LIVE_ENABLED: 'true' }));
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

  const managed = readWorkerBindings({ ...environment, NEXT_PUBLIC_ENABLE_BILLING: 'true', CALLERY_WORKER_DODO_TEST: 'true',
    DODO_PAYMENTS_LIVE_ENABLED: 'true', DODO_PAYMENTS_LIVE_COLLECTION_ENABLED: 'true' });
  assert.equal(managed.NEXT_PUBLIC_ENABLE_BILLING.value, 'true');
  assert.equal(managed.CALLERY_MAX_ACTIVE_JOBS.value, '16');
  assert.deepEqual(managed.DODO_PAYMENTS_API_KEY, { type: 'secret' });
  assert.equal(managed.DODO_PAYMENTS_LIVE_ENABLED.value, 'false');
  assert.equal(managed.DODO_PAYMENTS_LIVE_COLLECTION_ENABLED.value, 'false');
  assert.equal(managed.DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON, undefined);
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
