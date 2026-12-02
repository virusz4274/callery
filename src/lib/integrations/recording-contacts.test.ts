import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { ObjectId, type Document } from 'mongodb';
import { ApiError } from './contracts';
import type { ApiActor } from './tokens';

const state = { pipeline: [] as Document[], queries: 0, rows: [] as Document[] };
(globalThis as Record<symbol, unknown>)[Symbol.for('callery.test.recording-contacts')] = state;
const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier === './database' && context.parentURL?.endsWith('/integrations/recording-contacts.ts')) return {
        url: 'data:text/javascript,' + encodeURIComponent(`export async function integrationDb() {
            const state = globalThis[Symbol.for('callery.test.recording-contacts')];
            return { collection(name) {
                if (name !== 'contacts') throw new Error('Unexpected collection');
                return { aggregate(pipeline) { state.queries++; state.pipeline = pipeline;
                    return { toArray: async () => state.rows }; } };
            } };
        }`), shortCircuit: true,
    };
    return next(specifier, context);
} });
const { resolveRecordingContact } = await import('./recording-contacts');
hook.deregister();

const actor = { principal: { owner: 'researcher', scopes: ['recordings:read', 'company:recordings:read'] } } as ApiActor;
const companyOnly = { principal: { owner: 'researcher', scopes: ['company:recordings:read'] } } as ApiActor;
const lastRecordedAt = new Date('2026-11-12T08:00:00.000Z');
const row = (name: string) => ({ _id: new ObjectId(), name, normalizedName: name.toLowerCase(), lastRecordedAt, email: 'privacy-fixture@example.invalid' });

test('resolver requires personal read permission and checks names before a database query', async () => {
    state.queries = 0;
    await assert.rejects(resolveRecordingContact(companyOnly, { name: 'Maya' }),
        (error: unknown) => error instanceof ApiError && error.code === 'insufficient_scope');
    for (const input of [{ name: '' }, { name: ' '.repeat(201) }, { name: 'a'.repeat(201) }, { name: 'Maya', owner: 'other' }]) {
        await assert.rejects(resolveRecordingContact(actor, input),
            (error: unknown) => error instanceof ApiError && error.code === 'invalid_query');
    }
    assert.equal(state.queries, 0);
});

test('resolver scopes the contact and latest linked recording to the owner and prefers an exact normalized name', async () => {
    const exact = row('Maya J.');
    state.rows = [exact, row('Maya J. Anand')];
    const result = await resolveRecordingContact(actor, { name: '  ＭＡＹＡ   J.  ' });
    assert.deepEqual(state.pipeline[0], { $match: { authSubject: 'researcher', normalizedName: { $regex: '^maya j\\.' } } });
    assert.deepEqual(state.pipeline[2].$lookup.pipeline[0], { $match: { authSubject: 'researcher' } });
    assert.equal(state.pipeline[2].$lookup.foreignField, 'contactId');
    assert.deepEqual(state.pipeline[3], { $unwind: '$latestRecording' });
    assert.deepEqual(result, { status: 'matched', contacts: [{
        contactId: exact._id.toString(), name: exact.name, lastRecordedAt: lastRecordedAt.toISOString(),
    }], hasMore: false });
});

test('resolver retains exact-name ambiguity and caps broader prefix candidates', async () => {
    state.rows = [row('Maya'), row('Maya'), row('Maya Anand')];
    const exact = await resolveRecordingContact(actor, { name: 'Maya' });
    assert.equal(exact.status, 'ambiguous');
    assert.deepEqual(exact.contacts.map(contact => contact.name), ['Maya', 'Maya']);
    assert.equal(exact.hasMore, false);
    state.rows = Array.from({ length: 6 }, (_, index) => row(`Maya ${index}`));
    const partial = await resolveRecordingContact(actor, { name: 'Maya' });
    assert.equal(partial.status, 'ambiguous');
    assert.equal(partial.contacts.length, 5);
    assert.equal(partial.hasMore, true);
    state.rows = [];
    assert.deepEqual(await resolveRecordingContact(actor, { name: 'Nobody' }), { status: 'not_found', contacts: [], hasMore: false });
});
