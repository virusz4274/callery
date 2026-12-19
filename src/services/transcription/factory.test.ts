import assert from 'node:assert/strict';
import test from 'node:test';
import { TranscriptionFactory, type TranscriptionProviderId } from './factory';

function restoreEnvironment(previous: Record<string, string | undefined>) {
    for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
}

test('managed provider listing includes all configured providers with Soniox as the default', t => {
    const names = ['NEXT_PUBLIC_ENABLE_BILLING', 'TRANSCRIPTION_PROVIDER', 'TRANSCRIPTION_PRICING_JSON',
        'SONIOX_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'ELEVENLABS_API_KEY'] as const;
    const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
    t.after(() => restoreEnvironment(previous));
    Object.assign(process.env, {
        NEXT_PUBLIC_ENABLE_BILLING: 'true', TRANSCRIPTION_PROVIDER: 'soniox', TRANSCRIPTION_PRICING_JSON: '',
        SONIOX_API_KEY: 'synthetic-soniox', GOOGLE_GENERATIVE_AI_API_KEY: 'synthetic-gemini',
        ELEVENLABS_API_KEY: 'synthetic-elevenlabs',
    });

    const listed = () => TranscriptionFactory.getAvailableProviders().map(provider => provider.id);
    assert.deepEqual(listed(), ['soniox', 'elevenlabs', 'gemini']);
    delete process.env.ELEVENLABS_API_KEY;
    assert.deepEqual(listed(), ['soniox', 'gemini']);
    process.env.ELEVENLABS_API_KEY = 'synthetic-elevenlabs';
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    assert.deepEqual(listed(), ['soniox', 'elevenlabs']);
    delete process.env.SONIOX_API_KEY;
    assert.deepEqual(listed(), ['elevenlabs']);
});

test('managed factory listing uses configured weights and filters providers before availability checks', t => {
    const previous = { NEXT_PUBLIC_ENABLE_BILLING: process.env.NEXT_PUBLIC_ENABLE_BILLING, TRANSCRIPTION_PRICING_JSON: process.env.TRANSCRIPTION_PRICING_JSON };
    t.after(() => restoreEnvironment(previous));
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    process.env.TRANSCRIPTION_PRICING_JSON = '{"soniox":1,"elevenlabs":2,"gemini":3,"openai_compat":0.1}';
    const checked: string[] = [];
    class ConfiguredFactory extends TranscriptionFactory {
        static isProviderAvailable(id: TranscriptionProviderId): boolean {
            checked.push(id);
            if (id === 'openai_compat') throw new Error('Managed mode must not inspect the unapproved compatible server.');
            return true;
        }
    }
    assert.deepEqual(Object.fromEntries(ConfiguredFactory.getAvailableProviders().map(provider => [provider.id, provider.defaultMultiplier])), { soniox: 1, elevenlabs: 2, gemini: 3 });
    assert.deepEqual(checked, ['soniox', 'elevenlabs', 'gemini']);
});

test('self-host factory preserves configured weights and compatible provider availability', t => {
    const previous = { NEXT_PUBLIC_ENABLE_BILLING: process.env.NEXT_PUBLIC_ENABLE_BILLING, TRANSCRIPTION_PRICING_JSON: process.env.TRANSCRIPTION_PRICING_JSON,
        TRANSCRIPTION_PROVIDER: process.env.TRANSCRIPTION_PROVIDER };
    t.after(() => restoreEnvironment(previous));
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'false';
    process.env.TRANSCRIPTION_PRICING_JSON = JSON.stringify({ soniox: 2, elevenlabs: 4, gemini: 0.25, openai_compat: 0.05 });
    process.env.TRANSCRIPTION_PROVIDER = 'gemini';
    class ConfiguredFactory extends TranscriptionFactory {
        static isProviderAvailable(): boolean { return true; }
    }
    const providers = ConfiguredFactory.getAvailableProviders();
    assert.equal(providers[0]?.id, 'gemini');
    assert.deepEqual(Object.fromEntries(providers.map(provider => [provider.id, provider.defaultMultiplier])), { soniox: 2, elevenlabs: 4, gemini: 0.25, openai_compat: 0.05 });
});
