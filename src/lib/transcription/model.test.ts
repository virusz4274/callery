import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { MANAGED_TRANSCRIPTION_PROVIDERS } from '@/lib/billing/catalog';
import { serverEnv } from '@/lib/config';
import { defaultTranscriptionModel } from './model';

function setEnv(t: TestContext, values: Record<string, string | undefined>) {
    for (const [key, value] of Object.entries(values)) {
        const previous = process.env[key];
        t.after(() => {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
        });
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
}

test('self-host batch transcription uses the same defaults as the provider services', (t) => {
    setEnv(t, { NEXT_PUBLIC_ENABLE_BILLING: 'false', SONIOX_MODEL_ID: undefined, ELEVENLABS_MODEL_ID: undefined });
    const sonioxDefault = serverEnv.SONIOX_MODEL_ID;
    const elevenLabsDefault = serverEnv.ELEVENLABS_MODEL_ID;
    assert.ok(sonioxDefault);
    assert.ok(elevenLabsDefault);

    for (const blank of [undefined, '', '  ']) {
        if (blank !== undefined) {
            process.env.SONIOX_MODEL_ID = blank;
            process.env.ELEVENLABS_MODEL_ID = blank;
        }
        assert.equal(defaultTranscriptionModel('soniox'), sonioxDefault);
        assert.equal(defaultTranscriptionModel('elevenlabs'), elevenLabsDefault);
    }

    process.env.SONIOX_MODEL_ID = ' fixture-soniox ';
    process.env.ELEVENLABS_MODEL_ID = ' fixture-elevenlabs ';
    assert.equal(defaultTranscriptionModel('soniox'), 'fixture-soniox');
    assert.equal(defaultTranscriptionModel('elevenlabs'), 'fixture-elevenlabs');
});

test('managed batch transcription uses the catalog independently of self-host model overrides', (t) => {
    setEnv(t, { NEXT_PUBLIC_ENABLE_BILLING: 'true', SONIOX_MODEL_ID: 'fixture-soniox', ELEVENLABS_MODEL_ID: 'fixture-elevenlabs', GEMINI_MODEL_TRANSCRIPTION: 'fixture-gemini' });
    assert.equal(defaultTranscriptionModel('soniox'), MANAGED_TRANSCRIPTION_PROVIDERS.soniox.model);
    assert.equal(defaultTranscriptionModel('elevenlabs'), MANAGED_TRANSCRIPTION_PROVIDERS.elevenlabs.model);
    assert.equal(defaultTranscriptionModel('gemini'), MANAGED_TRANSCRIPTION_PROVIDERS.gemini.model);
});
