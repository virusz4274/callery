import test from 'node:test';
import assert from 'node:assert/strict';
import { processingChanges, selectedProcessingProvider } from './processing-preferences';

const gemini = { id: 'gemini' as const, name: 'Gemini', description: '', multiplier: 1 };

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
