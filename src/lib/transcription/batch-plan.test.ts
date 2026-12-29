import assert from 'node:assert/strict';
import test from 'node:test';
import { draftProvider, planBatchSelection } from './batch-plan';
import type { BatchProvider, WaitingRecording } from './batch-types';

const gemini: BatchProvider = { id: 'gemini', name: 'Gemini', multiplier: 2, maximumAudioSeconds: 1800, description: '' };
const soniox: BatchProvider = { id: 'soniox', name: 'Soniox', multiplier: 1, canReceiveLongRecordings: true, description: '' };
const eleven: BatchProvider = { id: 'elevenlabs', name: 'ElevenLabs', multiplier: 2, maximumAudioSeconds: 36_000, canReceiveLongRecordings: true, description: '' };
const providers = [gemini, soniox, eleven];
function audio(duration: number, id = String(duration)): WaitingRecording {
    return { id, duration, fileName: 'call.wav', displayName: 'Call', importId: 'import', dateKey: null, recordedAt: '2026-12-01' };
}

test('only an explicit provider choice separates over-limit files, with per-file block rounding and effective weights', () => {
    const recordings = [audio(1800), audio(1800.1), audio(1), audio(16)];
    assert.deepEqual(planBatchSelection(recordings, providers, 'gemini', '').groups, []);
    const split = planBatchSelection(recordings, providers, 'gemini', 'soniox');
    assert.deepEqual(split.groups.map(group => [group.provider.name, group.recordingIds, group.weightedSeconds]), [
        ['Gemini', ['1800', '1', '16'], 3690], ['Soniox', ['1800.1'], 1815],
    ]);
    assert.equal(planBatchSelection([audio(1801)], providers, 'gemini', 'soniox').groups.length, 1);
    assert.equal(planBatchSelection([audio(1800)], providers, 'gemini', 'soniox').groups.length, 1);
});

test('team policy, callbacks and duration caps apply to every recording, including self-hosted alternates', () => {
    const long = [audio(1801), audio(18_001)];
    assert.deepEqual(planBatchSelection(long, [gemini], 'gemini', 'soniox').groups, []);
    assert.deepEqual(planBatchSelection(long, providers, 'gemini', 'soniox').alternatives, [eleven]);
    assert.deepEqual(planBatchSelection(long, providers, 'gemini', 'soniox').groups, []);
    assert.deepEqual(planBatchSelection([audio(36_001)], providers, 'gemini', 'elevenlabs').groups, []);
    assert.deepEqual(planBatchSelection(long, [gemini, { ...eleven, canReceiveLongRecordings: false }], 'gemini', 'elevenlabs').groups, []);
    assert.equal(planBatchSelection(long, providers, 'soniox', '').groups.length, 1);
    assert.deepEqual(planBatchSelection([audio(1801)], [gemini, soniox], 'elevenlabs', 'soniox').groups, []);
});

test('unknown duration and oversized files block all writes until explicitly removed', () => {
    const invalid = [audio(0), { ...audio(1801), fileSize: 2 ** 31 + 1 }];
    const plan = planBatchSelection([audio(15), ...invalid], providers, 'gemini', 'soniox');
    assert.deepEqual(plan.blocked, invalid);
    assert.deepEqual(plan.groups, []);
});

test('a saved self-hosted Gemini model takes precedence over a changed default', () => {
    assert.equal(draftProvider(gemini, { provider: 'gemini', model: 'custom' }).maximumAudioSeconds, undefined);
    assert.equal(draftProvider({ ...gemini, maximumAudioSeconds: undefined }, { provider: 'gemini', model: 'models/gemini-3.5-transcribe' }).maximumAudioSeconds, 1800);
});
