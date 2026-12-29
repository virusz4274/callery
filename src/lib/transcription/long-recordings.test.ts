import assert from 'node:assert/strict';
import test from 'node:test';
import { assertLongRecordingTarget, automaticTranscriptionProvider, providerRecordingLimits } from './long-recordings';

const preferences = { autoTranscribe: true, longRecordingProvider: 'elevenlabs' } as const;

test('personal Gemini uploads keep the exact boundary and require opt-in and a verified duration', () => {
    const route = automaticTranscriptionProvider;
    assert.equal(route('gemini', preferences, 1800, true), 'gemini');
    assert.equal(route('gemini', preferences, 1800.01, true), 'elevenlabs');
    assert.equal(route('gemini', { ...preferences, longRecordingProvider: 'soniox' }, 1801, true), 'soniox');
    assert.equal(route('gemini', { ...preferences, longRecordingProvider: 'soniox' }, 18001, true), undefined);
    assert.equal(route('gemini', preferences, 36001, true), undefined);
    assert.equal(route('gemini', { autoTranscribe: true }, 1801, true), undefined);
    assert.equal(route('gemini', { ...preferences, longRecordingProvider: 'none' }, 1801, true), undefined);
    assert.equal(route('gemini', { ...preferences, autoTranscribe: false }, 1801, true), undefined);
    for (const duration of [0, -1, NaN, Infinity]) assert.equal(route('gemini', preferences, duration, true), undefined);
    for (const primary of ['soniox', 'elevenlabs', 'openai_compat'] as const) {
        assert.equal(route(primary, preferences, 1801, false), primary);
    }
});

test('self-hosted Gemini overrides use the actual model while managed policy pins the native model', () => {
    const settings = { ...preferences, defaultModel: 'models/gemini-3.5-transcribe' };
    assert.equal(automaticTranscriptionProvider('gemini', settings, 1801, false), 'elevenlabs');
    settings.defaultModel = 'gemini-3.8-flash';
    assert.equal(automaticTranscriptionProvider('gemini', settings, 1801, false), 'gemini');
    assert.equal(automaticTranscriptionProvider('gemini', settings, 1801, true), 'elevenlabs');
    assert.equal(providerRecordingLimits('gemini', false, settings.defaultModel).maximumAudioSeconds, undefined);
    assert.equal(providerRecordingLimits('gemini', true, settings.defaultModel).maximumAudioSeconds, 1800);
});

for (const [provider, maximum, secret] of [
    ['elevenlabs', 36000, 'ELEVENLABS_WEBHOOK_SECRET'], ['soniox', 18000, 'SONIOX_WEBHOOK_SECRET'],
] as const) test(`${provider} automatic handoff requires its own duration limit and callback`, t => {
    const previous = process.env[secret];
    t.after(() => { if (previous === undefined) delete process.env[secret]; else process.env[secret] = previous; });
    process.env[secret] = 'fixture';
    assert.equal(providerRecordingLimits(provider, true).maximumAudioSeconds, maximum);
    assert.equal(providerRecordingLimits(provider, false).maximumAudioSeconds, undefined);
    assert.doesNotThrow(() => assertLongRecordingTarget(provider, maximum));
    assert.throws(() => assertLongRecordingTarget(provider, maximum + 1), /split this recording/);
    delete process.env[secret];
    assert.equal(providerRecordingLimits(provider, true).canReceiveLongRecordings, false);
    assert.throws(() => assertLongRecordingTarget(provider, 1801), /configured callback/);
});
