import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { ObjectId } from 'mongodb';
import type { Recording } from '@/lib/db/types';
import { transcriptRevision } from '@/lib/transcription/ai-work-plan';

interface Fixture {
    searchState?: string; steps?: Record<string, boolean>;
    actor: string | null; recording: Recording; cas: boolean; releaseFails: boolean;
    leases: string[]; releases: string[]; queued: string[]; wakes: (() => Promise<void>)[];
    update: (filter: Record<string, unknown>, update: { $set: Partial<Recording>; $addToSet?: { obsoletePassageGenerations: { $each: string[] } } }) => Promise<Recording | null>;
}
const key = Symbol.for('callery.test.correction-actions');
const world = globalThis as typeof globalThis & { [key]: Fixture };
const ref = "globalThis[Symbol.for('callery.test.correction-actions')]";
const hook = registerHooks({ resolve(specifier, context, next) {
    if (!context.parentURL?.endsWith('/app/actions/transcript-corrections.ts') && !context.parentURL?.endsWith('/lib/transcript-edit-service.ts')) return next(specifier, context);
    const sources: Record<string, string> = {
        '@/lib/integrations/dispatch-wake': `export function wakeRecordingJobs(){${ref}.wakes.push(async()=>{${ref}.queued.push('wake')})}`,
        'next/cache': 'export function revalidatePath(){}',
        '@/lib/auth-utils': `export async function getAuthSubjectFromSession(){return ${ref}.actor}`,
        '@/lib/team-policy': `export async function getRecordingForActor(id,actor){return ${ref}.recording._id.toString()===id&&actor===${ref}.actor?${ref}.recording:null}`,
        '@/lib/mongodb': `export const Collections={RECORDINGS:'recordings'};export async function getMongoDb(){return{collection(){return{findOneAndUpdate:(...args)=>${ref}.update(...args)}}}}`,
        '@/lib/processing-coordinator': `export async function acquireRecordingMutationLease(owner,id,revision){${ref}.leases.push(owner+':'+id+':'+revision);return 'edit-lease'};export async function releaseRecordingMutationLease(owner,id,token){${ref}.releases.push(token);if(${ref}.releaseFails)throw new Error('fixture release interrupted')}`,
        '@/lib/search/passages': 'export async function flushSearchMetadata(){throw new Error("Offline")}',
        '@/lib/search/reindex': `export async function assertSearchIndexingAccess(owner){${ref}.queued.push('access:'+owner)}`,
        '@/lib/search/profile': `export function embeddingProfile(){return{id:'fixture-profile'}}`,
        '@/lib/integrations/jobs': `export async function resumeTranscriptRefresh(owner,id,revision){${ref}.queued.push('resume:'+owner+':'+id+':'+revision)};export async function enqueueSearchIndex(owner){${ref}.queued.push('search:'+owner);return{state:${ref}.searchState||'queued'}};export async function enqueueTranscriptRefresh(owner,id,revision,steps){${ref}.steps=steps;${ref}.queued.push('refresh:'+owner);return{state:'queued'}};export async function processTranscriptionJobs(){${ref}.queued.push('wake')}`,
    };
    return specifier in sources ? { url: `data:text/javascript,${encodeURIComponent(sources[specifier])}`, shortCircuit: true } : next(specifier, context);
} });
const { getTranscriptEditorAction, saveTranscriptCorrectionsAction, refreshCorrectedTranscriptAction } = await import('./transcript-corrections');
hook.deregister();

function reset() {
    const now = new Date('2026-01-01T00:00:00Z');
    const recording = { _id: new ObjectId(), authSubject: 'fixture-owner', contactId: null, contactName: null, phoneNumber: '', normalizedPhoneNumber: '',
        r2Key: 'fixture.wav', fileName: 'fictional.wav', standardizedDisplayName: 'Fictional', fileSize: 1, mimeType: 'audio/wav', duration: 60,
        recordedAt: now, createdAt: now, updatedAt: now, transcriptionStatus: 'completed', fullTranscript: [{ speakerId: 'A', text: 'Fictional Fridey.', words: [], start: 1, end: 2 }],
        tags: [], isStarred: false, isArchived: false } as Recording;
    world[key] = { actor: 'fixture-owner', recording, cas: true, releaseFails: false, leases: [], releases: [], queued: [], wakes: [],
        async update(filter, update) {
            assert.equal(filter.authSubject, recording.authSubject);
            assert.equal(filter['processingLease.token'], 'edit-lease');
            assert.deepEqual(filter.fullTranscript, recording.fullTranscript);
            if (!world[key].cas) return null;
            if (update.$addToSet) {
                assert.equal(filter['searchIndex.generation'], recording.searchIndex?.generation);
                recording.obsoletePassageGenerations = [...new Set([...(recording.obsoletePassageGenerations ?? []), ...update.$addToSet.obsoletePassageGenerations.$each])];
            }
            Object.assign(recording, update.$set); return recording;
        } };
    return world[key];
}
function input(state: Fixture) { return { expectedActor: state.actor!, expectedRevision: transcriptRevision(state.recording.fullTranscript!), expectedVersion: state.recording.transcriptEdit?.version ?? 0, changes: [{ index: 0, text: 'Fictional Friday.' }] }; }

test('server action saves with lease and revision CAS, projects originals privately and performs no paid call', async () => {
    const state = reset();
    const result = await saveTranscriptCorrectionsAction(state.recording._id.toString(), input(state));
    assert.equal(result.success, true);
    assert.equal(state.recording.fullTranscript![0].source!.text, 'Fictional Fridey.');
    if (result.success) assert.equal(JSON.stringify(result.recording).includes('Fridey'), false);
    assert.equal(state.leases.length, 1); assert.deepEqual(state.releases, ['edit-lease']); assert.deepEqual(state.queued, []);
    const editor = await getTranscriptEditorAction(state.recording._id.toString(), state.actor!);
    assert.equal(editor.success, true); if (editor.success) assert.equal(editor.originalTexts['0'], 'Fictional Fridey.');
});

test('account changes and CAS conflicts reject save without replacing transcript and release the claimed lease', async () => {
    const state = reset(), request = input(state);
    state.actor = 'another-account';
    assert.equal((await saveTranscriptCorrectionsAction(state.recording._id.toString(), request)).success, false);
    assert.deepEqual(state.leases, []);
    state.actor = 'fixture-owner'; state.cas = false;
    const result = await saveTranscriptCorrectionsAction(state.recording._id.toString(), request);
    assert.equal(result.success, false); assert.equal(state.recording.fullTranscript![0].text, 'Fictional Fridey.');
    assert.deepEqual(state.releases, ['edit-lease']);
});

test('an accepted edit remains accepted when releasing the lease fails', async () => {
    const state = reset(); state.releaseFails = true;
    const result = await saveTranscriptCorrectionsAction(state.recording._id.toString(), input(state));
    assert.equal(result.success, true);
    assert.equal(state.recording.fullTranscript![0].text, 'Fictional Friday.');
});

test('a correction queues the exact old generation with the edit when immediate removal fails', async () => {
    const state = reset();
    state.recording.searchIndex = { generation: 'old', profileId: 'test', transcriptRevision: 'first', totalPassages: 1, completedPassages: 1, state: 'ready' };
    state.recording.obsoletePassageGenerations = ['earlier'];
    const result = await saveTranscriptCorrectionsAction(state.recording._id.toString(), input(state));
    assert.equal(result.success, true);
    assert.ok(state.recording.searchMetadataPending);
    assert.deepEqual(state.recording.obsoletePassageGenerations, ['earlier', 'old']);
    assert.match(state.recording.searchIndex.generation, /^correction:/);
});

test('company-admin refresh uses the recording owner and explicit selection; stale revisions queue nothing', async () => {
    const state = reset(); state.actor = 'fixture-admin';
    const id = state.recording._id.toString(), expectedRevision = transcriptRevision(state.recording.fullTranscript!);
    assert.equal((await refreshCorrectedTranscriptAction(id, { expectedActor: state.actor!, expectedRevision: '0'.repeat(64), mode: 'all' })).success, false);
    assert.deepEqual(state.queued, []);
    assert.equal((await refreshCorrectedTranscriptAction(id, { expectedActor: state.actor!, expectedRevision, mode: 'search' })).success, true);
    assert.deepEqual(state.queued, ['access:fixture-owner', 'search:fixture-owner']);
    state.recording.derivedContentStale = { summary: true, transliteration: true, embedding: false };
    assert.equal((await refreshCorrectedTranscriptAction(id, { expectedActor: state.actor!, expectedRevision, mode: 'all' })).success, true);
    assert.deepEqual(state.queued.slice(-2), ['access:fixture-owner', 'refresh:fixture-owner']);
    assert.deepEqual(state.steps, state.recording.derivedContentStale);
    for (const searchState of ['completed', 'needs_review']) {
        state.searchState = searchState;
        const result = await refreshCorrectedTranscriptAction(id, { expectedActor: state.actor!, expectedRevision, mode: 'search' });
        assert.equal(result.success, searchState === 'completed');
        assert.match(result.success ? result.message : result.error, /current|review/);
    }
    assert.equal(state.wakes.length, 2);
});

test('resuming a failed correction uses the existing journal only for the current transcript revision', async () => {
    const state = reset();
    const { expectedActor, expectedRevision } = input(state), id = state.recording._id.toHexString();
    Object.assign(state.recording, { transcriptionStatus: 'failed', transcriptionEnrichmentPending: true, bulkImportId: 'finished' });
    assert.equal((await refreshCorrectedTranscriptAction(id, { expectedActor, expectedRevision, mode: 'all' })).success, false);
    assert.equal((await refreshCorrectedTranscriptAction(id, { expectedActor, expectedRevision: '0'.repeat(64), mode: 'resume' })).success, false);
    assert.equal((await refreshCorrectedTranscriptAction(id, { expectedActor, expectedRevision, mode: 'resume' })).success, true);
    assert.deepEqual(state.queued, ['access:fixture-owner', `resume:fixture-owner:${id}:${expectedRevision}`]);
    assert.equal(state.wakes.length, 1);
});
