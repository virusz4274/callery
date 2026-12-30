import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after } from 'node:test';
import { ObjectId } from 'mongodb';
import type { Recording } from '@/lib/db/types';
import { transcriptRevision } from '@/lib/transcription/ai-work-plan';
import { userFixture } from '@/test/billing-fixtures';
import type { ApiActor } from './tokens';
import type { Scope } from './contracts';

const user = userFixture(), id = new ObjectId(), now = new Date(0);
const recording: Recording = {
    _id: id, authSubject: user.authSubject, r2Key: 'private-key', recordedAt: now, createdAt: now, updatedAt: now,
    contactId: null, contactName: null, phoneNumber: '', normalizedPhoneNumber: '', tags: ['old'], isArchived: false, isStarred: false,
    fileName: 'fictional.wav', fileSize: 16044, standardizedDisplayName: 'Synthetic call', mimeType: 'audio/wav', duration: 1,
    transcriptionStatus: 'completed', transcriptEdit: { updatedAt: now, version: 2, updatedBy: user.authSubject },
    fullTranscript: [{ text: 'Fictional text', speakerId: 's1', start: 0, end: 1, words: [], source: { text: 'Fictional original', words: [] } }],
};
const key = Symbol.for('callery.test.recording-actions');
const world = globalThis as typeof globalThis & { [key]?: Recording };
world[key] = recording;
after(() => { delete world[key]; });
const ref = "globalThis[Symbol.for('callery.test.recording-actions')]";
const hook = registerHooks({ resolve(specifier, context, next) {
    if (!context.parentURL?.endsWith('/integrations/recording-actions.ts')) return next(specifier, context);
    const sources: Record<string, string> = {
        '@/lib/db/recordings/read': `export async function getRecordingById(id, owner) {
            const row = ${ref}; return row._id.toString() === id && row.authSubject === owner ? row : null;
        }`,
        '@/lib/db/recordings/write': `export async function updateRecording(id, owner, changes, expectedTags) {
            const row = ${ref}; return row._id.toString() === id && row.authSubject === owner &&
                (!expectedTags || String(row.tags) === String(expectedTags)) ? { ...row, ...changes } : null;
        }`,
    };
    return specifier in sources ? { url: 'data:text/javascript,' + encodeURIComponent(sources[specifier]), shortCircuit: true } : next(specifier, context);
} });
const { handleRecordingAction, transcriptionRequest } = await import('./recording-actions');
hook.deregister();

function actor(scopes: Scope[], owner = user.authSubject): ApiActor {
    return { user, principal: { kind: 'oauth', owner, connectionId: 'oauth:fixture', credentialId: 'fixture', scopes, issuedAt: now, expiresAt: null } };
}
const editor = actor(['recordings:read', 'recordings:edit']);
const request = (method: string, body?: unknown) => new Request('https://example.test', { method, body: JSON.stringify(body) });
function action(who: ApiActor, path: string, method: string, body?: unknown) {
    return handleRecordingAction(who, [id.toHexString(), ...path.split('/')], request(method, body));
}

test('organization requires explicit edit scope, owner, strict metadata and the original tags', async () => {
    await assert.rejects(action(actor(['recordings:read']), 'organize', 'POST', { isArchived: true }), { code: 'insufficient_scope' });
    const outsider = actor(['company:recordings:read', 'recordings:read', 'recordings:edit'], 'other-owner');
    await assert.rejects(action(outsider, 'editor', 'GET'), { code: 'not_found' });
    for (const invalid of [{}, { tags: [] }, { isStarred: true, contactId: 'other' }, { isStarred: true, owner: 'other' }]) {
        await assert.rejects(action(editor, 'organize', 'POST', invalid), { code: 'invalid_request' });
    }
    await assert.rejects(action(editor, 'organize', 'POST', { tags: [], expectedTags: ['stale'] }), { code: 'recording_changed' });
    const result = await action(editor, 'organize', 'POST', { isStarred: true, tags: [' new ', 'new'], expectedTags: ['old'] });
    assert.ok('isStarred' in result && result.isStarred);
    assert.deepEqual(result.tags, ['new']);
    assert.doesNotMatch(JSON.stringify(result), /private-key|Fictional original|updatedBy|authSubject/);
});

test('editor uses authenticated account, revision and version. Reading original text and public links is separately gated', async () => {
    await assert.rejects(action(actor(['recordings:read']), 'editor', 'GET'), { code: 'insufficient_scope' });
    const revision = transcriptRevision(recording.fullTranscript!);
    assert.deepEqual(await action(editor, 'editor', 'GET'), { revision, version: 2, originalTexts: { 0: 'Fictional original' } });
    const body = { expectedRevision: revision, expectedVersion: 2 };
    await assert.rejects(action(editor, 'transcript', 'POST', { ...body, expectedActor: user.authSubject }), { code: 'invalid_request' });
    await assert.rejects(action(editor, 'transcript', 'POST', { ...body, expectedVersion: 1 }), { code: 'transcript_changed' });
    await assert.rejects(action(editor, 'transcript/refresh', 'POST', { expectedRevision: revision, mode: 'all' }), { code: 'insufficient_scope' });
    assert.doesNotMatch(JSON.stringify(await action(editor, 'transcript', 'POST', body)), /Fictional original/);
    await assert.rejects(action(actor(['recordings:read', 'recordings:share']), 'shares', 'GET'), { code: 'insufficient_scope' });
    await assert.rejects(action(editor, 'shares/123', 'DELETE'), { code: 'insufficient_scope' });
});

test('ordinary transcription and confirmed transcript replacement are distinct grants', async () => {
    const caller = actor(['recordings:read', 'recordings:transcribe']);
    const post = (body: unknown, who = caller) => transcriptionRequest(who, recording, request('POST', body));
    const replaceTranscriptEdits = { expectedRevision: transcriptRevision(recording.fullTranscript!), expectedVersion: 2 };
    assert.deepEqual((await post({ provider: 'gemini' })).options, { provider: 'gemini' });
    await assert.rejects(post({ reprocess: true }), { code: 'invalid_request' });
    await assert.rejects(post({ replaceTranscriptEdits }), { code: 'invalid_request' });
    await assert.rejects(post({ reprocess: true, replaceTranscriptEdits }), { code: 'insufficient_scope' });
    const approved = actor([...caller.principal.scopes, 'recordings:edit']);
    await assert.rejects(post({ reprocess: true, replaceTranscriptEdits: { ...replaceTranscriptEdits, expectedVersion: 1 } }, approved),
        { code: 'transcript_changed' });
    assert.deepEqual(await post({ reprocess: true, replaceTranscriptEdits }, approved), { reprocess: true, options: { replaceTranscriptEdits } });
});
