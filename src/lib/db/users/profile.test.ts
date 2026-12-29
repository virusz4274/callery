import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after, afterEach, beforeEach } from 'node:test';
import type { User } from '../types';

const fixtureKey = Symbol.for('callery.test.processing-profile');
type Fixture = {
    settings: User['transcriptionSettings'];
    team?: boolean;
    changed?: boolean;
    write?: { filter: Record<string, unknown>; fields: Record<string, unknown> };
};
const fixtures = globalThis as typeof globalThis & { [fixtureKey]: Fixture };
const helpers = `const state = () => globalThis[Symbol.for('callery.test.processing-profile')];`;
const stubs: Record<string, string> = {
    '@/lib/team-policy': 'export async function getTeamSettings() { return { enabled: state().team }; }',
    '@/lib/mongodb': `export const Collections = { USERS: 'users' };
        export async function getMongoDb() { return { collection: () => ({
            findOne: async () => ({ transcriptionSettings: state().settings }),
            findOneAndUpdate: async (filter, pipeline) => {
                state().write = { filter, fields: pipeline[0].$set };
                return state().changed ? null : {};
            }
        }) }; }`,
};
const hook = registerHooks({ resolve(name, context, next) {
    const source = context.parentURL?.endsWith('/db/users/profile.ts') ? stubs[name] : undefined;
    return source ? { url: `data:text/javascript,${encodeURIComponent(helpers + source)}`, shortCircuit: true } : next(name, context);
} });
const { updateUserProfile, ProcessingPreferenceError } = await import('./profile');
const original = { ...process.env };
after(() => hook.deregister());
afterEach(() => { Object.assign(process.env, original); });
beforeEach(() => {
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'false';
    fixtures[fixtureKey] = { settings: { autoTranscribe: true, defaultProvider: 'gemini', defaultModel: 'gemini-3.5-transcribe' } };
});

test('a new automatic handoff requires a limited Gemini primary and an available provider with a callback', async () => {
    const state = fixtures[fixtureKey];
    const enable = () => updateUserProfile('owner', { transcriptionSettings: { longRecordingProvider: 'soniox' } });
    await enable();
    assert.deepEqual(state.write?.fields['transcriptionSettings.longRecordingProvider'], { $literal: 'soniox' });
    assert.deepEqual(state.write?.filter, {
        authSubject: 'owner', 'transcriptionSettings.defaultProvider': 'gemini',
        'transcriptionSettings.defaultModel': 'gemini-3.5-transcribe', 'transcriptionSettings.longRecordingProvider': { $exists: false },
    });
    state.write = undefined;
    state.settings.defaultModel = 'gemini-3.8-flash';
    await assert.rejects(enable(), ProcessingPreferenceError);
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    await enable(); // Managed Gemini ignores self-hosted model overrides.
    state.write = undefined;
    state.settings.defaultProvider = 'elevenlabs';
    await assert.rejects(enable(), ProcessingPreferenceError);
    state.settings.defaultProvider = 'gemini';
    state.team = true;
    await assert.rejects(enable(), /administrator/);
    state.team = false;
    delete process.env.SONIOX_WEBHOOK_SECRET;
    await assert.rejects(enable(), ProcessingPreferenceError);
    process.env.SONIOX_WEBHOOK_SECRET = 'test';
    delete process.env.SONIOX_API_KEY;
    await assert.rejects(enable(), ProcessingPreferenceError);
    assert.equal(state.write, undefined);
});

test('changing provider or opting out clears the choice even after the callback becomes unavailable', async () => {
    const state = fixtures[fixtureKey];
    state.settings.longRecordingProvider = 'elevenlabs';
    delete process.env.ELEVENLABS_WEBHOOK_SECRET;
    for (const transcriptionSettings of [{ longRecordingProvider: 'none' }, { defaultProvider: 'soniox' }] as const) {
        await updateUserProfile('owner', { transcriptionSettings });
        assert.deepEqual(state.write?.fields['transcriptionSettings.longRecordingProvider'], { $literal: 'none' });
    }
    await updateUserProfile('owner', { transcriptionSettings: { autoTranscribe: false } });
    assert.equal(state.write?.fields['transcriptionSettings.longRecordingProvider'], undefined);
});

test('a concurrent preference change cannot silently turn a provider back on', async () => {
    fixtures[fixtureKey].changed = true;
    await assert.rejects(updateUserProfile('owner', { transcriptionSettings: { longRecordingProvider: 'elevenlabs' } }), /settings changed/);
});
