import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { ObjectId } from 'mongodb';
import { Collections } from '@/lib/mongodb';
import type { TranscriptionWorkspace } from '@/lib/transcription/batch-types';
import type { ApiActor } from './tokens';

const fixture = Symbol.for('callery.test.workspace');
const state = globalThis as typeof globalThis & { [fixture]: import('@/test/billing-fixtures').MemoryBillingDatabase };
const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier === '@/lib/mongodb' && context.parentURL?.endsWith('/transcription/batches.ts')) {
        const source = `export const Collections=${JSON.stringify(Collections)};
            export async function getMongoDb() { return globalThis[Symbol.for('callery.test.workspace')]; }`;
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    }
    return next(specifier, context);
} });
const { handleTranscription, providerWeights } = await import('./transcription');
hook.deregister();
const { MemoryBillingDatabase, userFixture } = await import('@/test/billing-fixtures');

const actor: ApiActor = { user: userFixture(), principal: { kind: 'api-key', owner: 'owner', connectionId: 'sample',
    credentialId: 'fixture', scopes: ['recordings:read', 'recordings:transcribe'], issuedAt: new Date(), expiresAt: null } };
function post(path: string[], body: unknown, caller = actor) {
    return handleTranscription(caller, path, new Request('https://example.test/', { method: 'POST', body: JSON.stringify(body) }));
}
test('history import, batch changes and indexing cannot borrow another permission or account', async () => {
    const read: ApiActor = { ...actor, principal: { ...actor.principal, scopes: ['recordings:read'] } };
    const upload: ApiActor = { ...actor, principal: { ...actor.principal, scopes: ['recordings:upload'] } };
    await assert.rejects(post(['imports'], {}), { code: 'insufficient_scope' });
    await assert.rejects(post(['imports'], { owner: 'another' }, upload), { code: 'invalid_request' });
    await assert.rejects(post(['batches'], {}, read), { code: 'insufficient_scope' });
    await assert.rejects(post(['indexing'], { scope: {} }, read), { code: 'insufficient_scope' });
    await assert.rejects(post(['indexing'], { scope: { owner: 'another' } }), { code: 'invalid_request' });
    await assert.rejects(post(['batches'], {}, upload), { code: 'insufficient_scope' });
});
test('billable actions need a complete reviewed snapshot and explicit approval', async () => {
    const selection = { provider: 'gemini', model: 'example', recordingIds: ['123456789abcdef012345678'], reviewedMultiplier: 1 };
    for (const action of ['start', 'retry', 'resume']) {
        const path = ['batches', '123456789abcdef012345678'];
        await assert.rejects(post(path, { action, ...selection }), { code: 'approval_required' });
        await assert.rejects(post(path, { action, ...selection, reviewedMultiplier: 0, approveProcessing: true }), { code: 'approval_required' });
        await assert.rejects(post(path, { action, ...selection, model: undefined, approveProcessing: true }), { code: 'approval_required' });
    }
    for (const approval of [{ approvedMaximum: 50 }, { approveProcessing: true }, { approveProcessing: true, approvedMaximum: 101 }]) {
        await assert.rejects(post(['indexing'], { scope: {}, ...approval }), { code: 'invalid_request' });
    }
});

test('batch progress requires a bounded selection and personal read access', async () => {
    const request = new Request('https://example.test/progress');
    const onlyUpload: ApiActor = { ...actor, principal: { ...actor.principal, scopes: ['recordings:upload'] } };
    await assert.rejects(handleTranscription(onlyUpload, ['progress'], request), { code: 'insufficient_scope' });
    await assert.rejects(handleTranscription(actor, ['progress'], request), { code: 'invalid_batch' });
});

test('the workspace quotes compatible providers with per-file rounding and callback checks', () => {
    const row = { id: '1', fileName: 'sample.wav', displayName: 'Sample', duration: 15.01,
        dateKey: null, recordedAt: '2026-10-09', importId: 'synthetic' };
    const provider = { id: 'soniox' as const, name: 'Soniox', description: '', multiplier: 1.25, maximumAudioSeconds: 18_000 };
    assert.deepEqual(providerWeights(row, [provider]), { soniox: 38 });
    assert.deepEqual(providerWeights({ ...row, duration: 1801 }, [provider]), {});
    assert.deepEqual(providerWeights({ ...row, duration: 1801 }, [{ ...provider, canReceiveLongRecordings: true }]), { soniox: 2269 });
    assert.deepEqual(providerWeights({ ...row, fileSize: 2 ** 31 + 1 }, [provider]), {});
});

test('workspace and progress preserve reviewed metadata and submitted calls while redacting processing diagnostics', async () => {
    const db = state[fixture] = new MemoryBillingDatabase();
    const owner = actor.principal.owner;
    const date = new Date('2026-04-15T09:30:00Z');
    const batchId = new ObjectId().toHexString(), foreignId = new ObjectId().toHexString();
    const call = { _id: new ObjectId(), fileName: 'sample.wav', fileSize: 20, duration: 31, authSubject: owner,
        recordedAt: date, recordingDateKey: '2026-04-15', bulkImportId: 'fixture', transcriptionStatus: 'pending' };
    const id = call._id.toHexString();
    db.collection(Collections.USERS).values.push({ ...actor.user });
    db.collection(Collections.RECORDINGS).values.push(
        { ...call, transcriptionBatchId: batchId, transcriptionStatus: 'processing' }, { ...call, _id: new ObjectId() },
        { ...call, _id: new ObjectId(), authSubject: 'another' },
    );
    const batch = { _id: batchId, owner, name: 'Test draft', dateKey: call.recordingDateKey, status: 'paused',
        provider: 'soniox', model: 'test', recordingIds: [id], createdAt: date, updatedAt: date,
        totalDuration: call.duration, error: 'private-diagnostic' };
    db.collection('transcription_batches').values.push(batch, { ...batch, owner: 'another', _id: foreignId });
    db.collection('integration_jobs').values.push({ batchId, owner, recordingId: id, state: 'submitted', error: 'private-diagnostic' });
    const workspace = await handleTranscription(actor, ['workspace'], new Request('https://example.test/?owner=another')) as TranscriptionWorkspace;
    assert.equal(workspace.waitingTotal, 1);
    assert.equal(workspace.batchesTotal, 1);
    assert.deepEqual(workspace.batches[0].recordingIds, [id]);
    assert.equal(workspace.batches[0].status, 'paused');
    assert.equal(workspace.batches[0].recordings[0].jobState, 'submitted');
    assert.equal(workspace.batches[0].recordings[0].displayName, 'sample.wav');
    assert.deepEqual((workspace.waiting[0] as unknown as { providerWeights: unknown }).providerWeights,
        providerWeights(workspace.waiting[0], workspace.providers));
    assert.doesNotMatch(JSON.stringify(workspace), /private-diagnostic/);
    const progress = await handleTranscription(actor, ['progress'],
        new Request(`https://example.test/?id=${batchId}&id=${foreignId}`));
    assert.deepEqual(JSON.parse(JSON.stringify(progress)), { batches: [{
        id: batchId, status: 'paused', updatedAt: date.toISOString(), completedCount: 0, failedCount: 0,
        recordings: [{ id, status: 'processing', jobState: 'submitted',
            processingProgress: { transcriptAvailable: false, enrichmentState: 'not_started' } }],
    }] });
});
