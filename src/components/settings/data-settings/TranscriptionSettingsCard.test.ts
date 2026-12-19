import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TranscriptionSettingsCard } from './TranscriptionSettingsCard';

test('the default provider remains selectable when automatic transcription is off', () => {
    const providers = [
        { id: 'soniox' as const, name: 'Soniox', description: 'Cloud transcription', multiplier: 1 },
        { id: 'gemini' as const, name: 'Gemini', description: 'Audio transcription', multiplier: 3 },
        { id: 'elevenlabs' as const, name: 'ElevenLabs', description: 'Cloud transcription', multiplier: 2 },
    ];
    for (const autoTranscribe of [false, true]) {
        const html = renderToStaticMarkup(createElement(TranscriptionSettingsCard, {
            autoTranscribe, defaultProvider: 'soniox', providers, onChange() {},
        }));
        assert.match(html, /Default transcription provider/);
        assert.match(html, /default for manual requests/);
    }
});
