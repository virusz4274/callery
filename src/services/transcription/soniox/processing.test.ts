import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSonioxTranscript } from './processing';

test('Soniox groups contiguous speakers and keeps original token text and timing', () => {
    const result = parseSonioxTranscript({
        id: 'fixture-transcript',
        text: 'How are you? Hola.',
        tokens: [
            { text: 'How', speaker: '1', language: 'en', start_ms: 100, end_ms: 220, confidence: 0.9 },
            { text: ' are', speaker: '1', language: 'en', start_ms: 220, end_ms: 340 },
            { text: ' you', speaker: '1', language: 'en', start_ms: 340, end_ms: 500 },
            { text: '?', speaker: '1', language: 'en' },
            { text: ' Ho', speaker: '2', language: 'es', start_ms: 800, end_ms: 920 },
            { text: 'la', speaker: '2', language: 'es', start_ms: 920, end_ms: 1000 },
            { text: '.', speaker: '2', language: 'es' },
        ],
    }, 'fixture-transcript');

    assert.equal(result.text, 'How are you? Hola.');
    assert.equal(result.languageCode, 'en');
    assert.deepEqual(result.segments, [
        { speakerId: 'Speaker 1', text: 'How are you?', start: 0.1, end: 0.5, words: [
            { text: 'How', speakerId: '1', confidence: 0.9, start: 0.1, end: 0.22 },
            { text: ' are', speakerId: '1', start: 0.22, end: 0.34 },
            { text: ' you', speakerId: '1', start: 0.34, end: 0.5 },
            { text: '?', speakerId: '1' },
        ] },
        { speakerId: 'Speaker 2', text: ' Hola.', start: 0.8, end: 1, words: [
            { text: ' Ho', speakerId: '2', start: 0.8, end: 0.92 },
            { text: 'la', speakerId: '2', start: 0.92, end: 1 },
            { text: '.', speakerId: '2' },
        ] },
    ]);
});

test('Soniox accepts a silent result and rejects malformed or mismatched transcripts', () => {
    const silent = { id: 'fixture-transcript', text: '', tokens: [] };
    assert.deepEqual(parseSonioxTranscript(silent, silent.id), { text: '', segments: [], languageCode: 'unknown' });
    assert.throws(() => parseSonioxTranscript(silent, 'other-transcript'), /invalid transcript/);
    assert.throws(() => parseSonioxTranscript({ ...silent, tokens: null }, silent.id), /invalid transcript/);
    assert.throws(() => parseSonioxTranscript({ ...silent, tokens: [{}] }, silent.id), /invalid transcript token/);
});
