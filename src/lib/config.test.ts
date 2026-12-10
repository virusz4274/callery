import test from 'node:test';
import assert from 'node:assert/strict';
import { emailFrom, geminiApiKey, storageConfig, transcriptionMultiplier, transcriptionPricing } from './config';
import { isBootstrapAdminEmail } from './admin-bootstrap';
import { weightedBlocks } from './billing/catalog';

test('only canonical configuration names activate the corresponding options', () => {
    const values: Record<string, string | undefined> = {
        GOOGLE_GENERATIVE_AI_API_KEY: undefined, GEMINI_API_KEY: 'removed-key',
        EMAIL_FROM: undefined, SMTP_FROM: 'removed@example.com',
        S3_REGION: undefined, R2_REGION: 'removed-region',
        S3_FORCE_PATH_STYLE: undefined, R2_FORCE_PATH_STYLE: 'true',
    };
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    try {
        for (const [key, value] of Object.entries(values)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        assert.equal(geminiApiKey(), undefined);
        assert.throws(emailFrom, /Missing EMAIL_FROM/);
        assert.equal(storageConfig().region, 'auto');
        assert.equal(storageConfig().forcePathStyle, false);
        assert.equal(isBootstrapAdminEmail('admin@example.com', { NODE_ENV: 'test', ADMIN_BOOTSTRAP_EMAILS: 'admin@example.com' }), false);

        process.env.GOOGLE_GENERATIVE_AI_API_KEY = 'canonical-key';
        process.env.EMAIL_FROM = 'canonical@example.com';
        process.env.S3_REGION = 'us-east-1';
        process.env.S3_FORCE_PATH_STYLE = 'true';
        assert.equal(geminiApiKey(), 'canonical-key');
        assert.equal(emailFrom(), 'canonical@example.com');
        assert.equal(storageConfig().region, 'us-east-1');
        assert.equal(storageConfig().forcePathStyle, true);
        assert.equal(isBootstrapAdminEmail('admin@example.com', { NODE_ENV: 'test', ADMIN_EMAILS: 'admin@example.com' }), true);
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});

test('transcription pricing accepts JSON with env-escaped quotes without changing multipliers', () => {
    const previous = process.env.TRANSCRIPTION_PRICING_JSON;
    const previousBilling = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    try {
        process.env.NEXT_PUBLIC_ENABLE_BILLING = 'false';
        delete process.env.TRANSCRIPTION_PRICING_JSON;
        assert.deepEqual(transcriptionPricing(), { soniox: 1, elevenlabs: 5, gemini: 0.5, openai_compat: 0.1 });

        const configured = { soniox: 2, gemini: 0.25, custom: 3 };
        const json = JSON.stringify(configured);
        for (const raw of [json, json.replace(/"/g, '\\"')]) {
            process.env.TRANSCRIPTION_PRICING_JSON = raw;
            assert.deepEqual(transcriptionPricing(), { ...configured, elevenlabs: 5, openai_compat: 0.1 });
            assert.equal(transcriptionMultiplier('gemini'), 0.25);
            assert.equal(transcriptionMultiplier('unknown'), 1);
        }

        // Already-valid JSON must keep escaped characters in provider names.
        process.env.TRANSCRIPTION_PRICING_JSON = JSON.stringify({ 'custom"provider': 2 });
        assert.equal(transcriptionMultiplier('custom"provider'), 2);
    } finally {
        if (previous === undefined) delete process.env.TRANSCRIPTION_PRICING_JSON;
        else process.env.TRANSCRIPTION_PRICING_JSON = previous;
        if (previousBilling === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING;
        else process.env.NEXT_PUBLIC_ENABLE_BILLING = previousBilling;
    }
});

test('transcription pricing still rejects malformed JSON and invalid multipliers', () => {
    const previous = process.env.TRANSCRIPTION_PRICING_JSON;
    try {
        for (const raw of [
            '{soniox:1}', '{"soniox":}', 'null', '[]', '1', '"value"',
            '{"soniox":0}', '{"soniox":-1}', '{"soniox":"2"}', '{"soniox":1e309}',
            String.raw`{\"soniox\":0}`, String.raw`{\"soniox\":}`,
        ]) {
            process.env.TRANSCRIPTION_PRICING_JSON = raw;
            assert.throws(transcriptionPricing, /Invalid TRANSCRIPTION_PRICING_JSON:/);
        }
    } finally {
        if (previous === undefined) delete process.env.TRANSCRIPTION_PRICING_JSON;
        else process.env.TRANSCRIPTION_PRICING_JSON = previous;
    }
});

async function withConfiguration(values: Record<string, string | undefined>, work: () => void | Promise<void>) {
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    try {
        for (const [key, value] of Object.entries(values)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        await work();
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

test('managed transcription weights use whole weighted blocks and fall back to the managed defaults', async () => {
    await withConfiguration({ NEXT_PUBLIC_ENABLE_BILLING: 'true', TRANSCRIPTION_PRICING_JSON: undefined }, () => {
        assert.deepEqual(transcriptionPricing(), { soniox: 1, gemini: 3, elevenlabs: 2 });
        assert.equal(weightedBlocks(61, transcriptionMultiplier('elevenlabs')), 10);
        process.env.TRANSCRIPTION_PRICING_JSON = '{"elevenlabs":4,"openai_compat":0.1}';
        assert.deepEqual(transcriptionPricing(), { soniox: 1, gemini: 3, elevenlabs: 4 });
        assert.equal(weightedBlocks(61, transcriptionMultiplier('elevenlabs')), 20);
        for (const invalid of [0.5, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
            process.env.TRANSCRIPTION_PRICING_JSON = JSON.stringify({ elevenlabs: invalid });
            assert.throws(transcriptionPricing, /^Error: Invalid TRANSCRIPTION_PRICING_JSON: multiplier for "elevenlabs" must be a positive whole number/);
        }
    });
});

test('public settings do not require unrelated services for lazy server configuration', async () => {
    await withConfiguration({
        MONGODB_URI: undefined, SMTP_HOST: undefined, SMTP_PORT: 'invalid',
        NEXT_PUBLIC_APP_URL: 'https://configured.invalid', NEXT_PUBLIC_ENABLE_BILLING: 'false',
        NEXT_PUBLIC_MARKETING_URL: 'https://website.invalid',
    }, async () => {
        const { serverEnv, billingEnabled, smtpConfig, mongoUri } = await import('./config');
        assert.equal(serverEnv.NEXT_PUBLIC_APP_URL, 'https://configured.invalid');
        assert.equal(serverEnv.NEXT_PUBLIC_MARKETING_URL, 'https://website.invalid');
        assert.equal(billingEnabled(), false);
        assert.throws(mongoUri, /Missing MONGODB_URI/);
        assert.throws(smtpConfig, /Missing SMTP_HOST/);
        assert.throws(() => serverEnv.SMTP_PORT, /Invalid SMTP_PORT/);
    });
});

test('server configuration preserves defaults and remains lazy after an override changes', async () => {
    await withConfiguration({
        NODE_ENV: undefined, NEXT_PUBLIC_APP_URL: undefined, NEXT_PUBLIC_ENABLE_BILLING: undefined,
        NEXT_PUBLIC_SHOW_MOBILE_BURGER_MENU: undefined, EXPORT_JOB_STALE_MINUTES: undefined,
        SOFT_DELETE_RESTORE_DAYS: undefined, SONIOX_API_BASE_URL: undefined, SONIOX_MODEL_ID: undefined,
        ELEVENLABS_API_BASE_URL: undefined, ELEVENLABS_MODEL_ID: undefined, ELEVENLABS_WEBHOOK_ID: undefined,
    }, async () => {
        const { serverEnv } = await import('./config');
        const { publicEnv } = await import('./public-env');
        assert.equal(serverEnv.NODE_ENV, 'development');
        assert.equal(serverEnv.NEXT_PUBLIC_APP_URL, 'http://localhost:9000');
        assert.equal(publicEnv.NEXT_PUBLIC_APP_URL, '', 'Browser configuration preserves its explicit-origin default.');
        assert.equal(serverEnv.NEXT_PUBLIC_ENABLE_BILLING, false);
        assert.equal(serverEnv.NEXT_PUBLIC_SHOW_MOBILE_BURGER_MENU, true);
        assert.equal(serverEnv.EXPORT_JOB_STALE_MINUTES, 30);
        assert.equal(serverEnv.SOFT_DELETE_RESTORE_DAYS, 30);
        assert.equal(serverEnv.SONIOX_API_BASE_URL, 'https://api.soniox.com/v1');
        assert.equal(serverEnv.SONIOX_MODEL_ID, 'stt-async-v6');
        assert.equal(serverEnv.ELEVENLABS_API_BASE_URL, 'https://api.elevenlabs.io/v1');
        assert.equal(serverEnv.ELEVENLABS_MODEL_ID, 'scribe_v3');
        assert.equal(serverEnv.ELEVENLABS_WEBHOOK_ID, '');
        process.env.NEXT_PUBLIC_APP_URL = 'https://preserved-origin.invalid';
        process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
        process.env.EXPORT_JOB_STALE_MINUTES = '45';
        assert.equal(serverEnv.NEXT_PUBLIC_APP_URL, 'https://preserved-origin.invalid');
        assert.equal(publicEnv.NEXT_PUBLIC_APP_URL, serverEnv.NEXT_PUBLIC_APP_URL);
        assert.equal(serverEnv.NEXT_PUBLIC_ENABLE_BILLING, true);
        assert.equal(serverEnv.EXPORT_JOB_STALE_MINUTES, 45);
    });
});

test('SMTP accessors use one validation and secure-port policy', async () => {
    await withConfiguration({ SMTP_HOST: 'relay.invalid', SMTP_PORT: undefined, SMTP_SECURE: undefined }, async () => {
        const { serverEnv, smtpConfig } = await import('./config');
        assert.equal(serverEnv.SMTP_PORT, 587);
        assert.equal(smtpConfig().port, serverEnv.SMTP_PORT);
        assert.equal(smtpConfig().secure, false);
        process.env.SMTP_PORT = '465';
        assert.equal(serverEnv.SMTP_SECURE, true);
        assert.equal(smtpConfig().secure, true);
        process.env.SMTP_SECURE = 'false';
        assert.equal(smtpConfig().secure, false);
        assert.equal(serverEnv.SMTP_SECURE, false);
        process.env.SMTP_PORT = '2.5';
        assert.throws(smtpConfig, /Invalid SMTP_PORT/);
        assert.throws(() => serverEnv.SMTP_PORT, /Invalid SMTP_PORT/);
    });
});
