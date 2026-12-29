import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AvailableProvider } from '@/app/actions/transcription-providers';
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

test('only limited Gemini offers an automatic handoff and it starts off', () => {
    const gemini: AvailableProvider = { id: 'gemini', name: 'Gemini', description: '', multiplier: 2, isInstanceDefault: true };
    const soniox: AvailableProvider = { id: 'soniox', name: 'Soniox', description: '', multiplier: 1, canReceiveLongRecordings: true };
    const limited = { ...gemini, maximumAudioSeconds: 1800 };
    const render = (providers: AvailableProvider[], longRecordingProvider?: 'soniox' | 'none') =>
        renderToStaticMarkup(createElement(TranscriptionSettingsCard, { autoTranscribe: true, providers, longRecordingProvider, onChange() {} }));
    assert.doesNotMatch(render([gemini, soniox]), /Recordings over 30 minutes/);
    assert.match(render([limited, soniox]), /Keep the audio without a transcript/);
    assert.equal(render([limited, soniox]).includes('automatically sends longer recordings'), false);
    assert.match(render([limited, soniox], 'soniox'), /automatically sends longer recordings to Soniox at 1×/);
    assert.match(render([limited, { ...soniox, canReceiveLongRecordings: false }]), /No other provider is available/);
    assert.match(render([limited], 'soniox'), /Your saved provider is unavailable/);
});
