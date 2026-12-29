import test from 'node:test';
import assert from 'node:assert/strict';
import { processingChanges, providerUsageLabel, selectedProcessingProvider } from './processing-preferences';

const gemini = { id: 'gemini' as const, name: 'Gemini', description: '', multiplier: 1 };

test('provider labels reflect the supplied policy, including fractional self-hosted weights', () => {
    assert.equal(providerUsageLabel(gemini), 'Gemini · 1× weight');
    assert.equal(providerUsageLabel({ ...gemini, multiplier: 3 }), 'Gemini · 3× weight');
    assert.equal(providerUsageLabel({ ...gemini, multiplier: 0.5 }), 'Gemini · 0.5× weight');
    assert.equal(providerUsageLabel({ ...gemini, multiplier: NaN }), 'Gemini');
});

test('an unavailable default is never presented as the first available provider', () => {
    assert.equal(selectedProcessingProvider([gemini]), undefined);
    assert.equal(selectedProcessingProvider([gemini], 'gemini'), 'gemini');
    assert.equal(selectedProcessingProvider([{ ...gemini, isInstanceDefault: true }]), 'gemini');
    assert.equal(selectedProcessingProvider([{ ...gemini, isInstanceDefault: true }], 'soniox'), undefined);
});

test('provider changes leave automatic transcription alone and vice versa', () => {
    const off = { autoTranscribe: false };
    assert.deepEqual(processingChanges(off, { ...off, defaultProvider: 'gemini' }), { defaultProvider: 'gemini' });
    assert.deepEqual(processingChanges({ autoTranscribe: true }, off), off);
    assert.deepEqual(processingChanges(off, off), {});
});

test('only an explicit long recording provider change writes the opt-in or opt-out', () => {
    const primary = { autoTranscribe: true, defaultProvider: 'gemini' as const };
    const disabled = { ...primary, longRecordingProvider: 'none' as const };
    const enabled = { ...primary, longRecordingProvider: 'elevenlabs' as const };
    assert.deepEqual(processingChanges(primary, disabled), {});
    assert.deepEqual(processingChanges(primary, enabled), { longRecordingProvider: 'elevenlabs' });
    assert.deepEqual(processingChanges(enabled, { ...enabled, autoTranscribe: false }), { autoTranscribe: false });
    assert.deepEqual(processingChanges(enabled, disabled), { longRecordingProvider: 'none' });
    assert.deepEqual(processingChanges(enabled, { ...disabled, defaultProvider: 'soniox' }), {
        defaultProvider: 'soniox', longRecordingProvider: 'none',
    });
});
