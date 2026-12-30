import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { ObjectId } from 'mongodb';
import type { Recording } from '@/lib/db/types';
import type { ApiActor } from './tokens';
import { ApiError } from './contracts';
import { SearchModeChangedError } from '@/lib/search/types';

const state = { owner: '', input: undefined as unknown, results: [] as Recording[], error: undefined as Error | undefined };
(globalThis as Record<symbol, unknown>)[Symbol.for('callery.test.integration-search')] = state;
registerHooks({ resolve(specifier, context, next) {
    if (specifier === '@/lib/search/retrieval' && context.parentURL?.endsWith('/integrations/recording-access.ts')) return {
        url: 'data:text/javascript,' + encodeURIComponent(`export async function retrieveRecordings(owner,input){const s=globalThis[Symbol.for('callery.test.integration-search')];s.owner=owner;s.input=input;if(s.error)throw s.error;return {results:s.results,matches:Object.fromEntries(s.results.map(r=>[r._id.toString(),[{text:'delivery moved',segmentIndex:2,offset:6,start:12,transcriptRevision:'revision'}]])),coverage:{ready:1,pending:0,failed:0,total:1},totalCount:1,hasMore:false,mode:'vector',resultLimit:200};}`), shortCircuit: true,
    };
    if (specifier === './database' && context.parentURL?.endsWith('/integrations/recordings.ts')) return {
        url: 'data:text/javascript,' + encodeURIComponent(`export async function integrationDb() {
            const { results } = globalThis[Symbol.for('callery.test.integration-search')];
            return { collection() { return { async findOne(filter) {
                return results.find(recording => recording._id.equals(filter._id) && recording.authSubject === filter.authSubject);
            } }; } };
        }`), shortCircuit: true,
    };
    return next(specifier, context);
} });
const { RecordingSearchSchema, TranscriptPageSchema, searchAccessibleRecordings, transcriptPage, MAX_TRANSCRIPT_CHARACTERS,
    readAccessibleTranscriptContext, transcriptContext } = await import('./recording-access');
const date = new Date('2026-11-11T12:00:00Z');
const row = (text = 'hello') => ({ _id: new ObjectId(), authSubject: 'owner', r2Key: 'secret/key', summaryEmbedding: [1, 2], fileName: 'call.wav',
    recordedAt: date, createdAt: date, updatedAt: date, summary: 'summary', transcriptionStatus: 'completed',
    fullTranscript: [{ text, speakerId: 'speaker-1', start: 12, end: 60, words: [], privateField: 'never exposed' }],
    aiWorkPlan: { private: 'secret plan' }, searchIndexWork: { token: 'secret work' },
} as unknown as Recording);
const actor = { principal: { owner: 'owner', scopes: ['recordings:read', 'company:recordings:read'] } } as ApiActor;

test('semantic search validates bounds and filters without accepting an owner override', () => {
    assert.ok(RecordingSearchSchema.safeParse({ query: 'delivery', startDate: '2026-11-01', endDate: '2026-11-11' }).success);
    // The device's local calendar day may cross UTC midnight or a DST transition.
    assert.ok(RecordingSearchSchema.safeParse({ query: 'delivery', startDate: '2026-11-01T04:00:00Z', endDate: '2026-11-02T04:59:59.999Z' }).success);
    assert.equal(RecordingSearchSchema.safeParse({ query: 'x', startDate: '2026-11-01T00:00:00.001Z', endDate: '2026-11-01T00:00:00Z' }).success, false);
    for (const input of [{ query: '' }, { query: 'x'.repeat(2001) }, { query: 'x', pageSize: 51 }, { query: 'x', owner: 'other' },
        { query: 'x', startDate: '2026-11-12', endDate: '2026-11-11' }]) assert.equal(RecordingSearchSchema.safeParse(input).success, false);
    assert.equal(TranscriptPageSchema.safeParse({ limit: 101 }).success, false);
    const organized = RecordingSearchSchema.parse({ query: 'delivery', archiveState: 'archived', isStarred: false, tags: [' Sales ', 'sales', 'Review'] });
    assert.deepEqual(organized.tags, ['sales', 'Review']);
    assert.equal(organized.archiveState, 'archived'); assert.equal(organized.isStarred, false);
    assert.equal(RecordingSearchSchema.safeParse({ query: 'delivery', archiveState: 'invalid' }).success, false);
    assert.equal(RecordingSearchSchema.safeParse({ query: 'delivery', expectedMode: 'invalid' }).success, false);
});

test('a requested ranking is forwarded and a mode change returns a restartable conflict', async () => {
    state.error = new SearchModeChangedError();
    const input = { query: 'delivery', expectedMode: 'vector', page: 2, pageSize: 10 };
    try {
        await assert.rejects(searchAccessibleRecordings(actor, input), (error: unknown) =>
            error instanceof ApiError && error.status === 409 && error.code === 'search_mode_changed');
        assert.deepEqual(state.input, input);
    } finally { state.error = undefined; }
});

test('reader results preserve corrections and aliases while hiding correction sources and stale summaries', async () => {
    const recording = row('Corrected delivery schedule');
    recording.fullTranscript![0].source = { text: 'Private original provider error', words: [{ text: 'Private original word' }] };
    recording.speakerNames = { 'speaker-1': 'Synthetic manager' };
    recording.derivedContentStale = { summary: true, embedding: true };
    state.results = [recording];
    const result = await searchAccessibleRecordings(actor, { query: 'delivery', archiveState: 'all', isStarred: true, tags: [' Follow up '] });
    assert.equal(result.recordings[0].summary, null);
    assert.deepEqual(result.recordings[0].speakerNames, recording.speakerNames);
    assert.deepEqual(state.input, { query: 'delivery', page: 1, pageSize: 10, archiveState: 'all', isStarred: true, tags: ['Follow up'] });
    const page = transcriptPage(recording, {});
    assert.equal(page.segments[0].text, 'Corrected delivery schedule');
    assert.equal(page.segments[0].speakerLabel, 'Synthetic manager');
    assert.deepEqual(page.derivedContentStale, recording.derivedContentStale);
    assert.equal(JSON.stringify(page).includes('Private original'), false);
});

test('search uses the token owner, whitelists records, and returns authenticated evidence links', async () => {
    state.results = [row()];
    const result = await searchAccessibleRecordings(actor, { query: 'delivery', contactId: new ObjectId().toString() });
    assert.equal(state.owner, 'owner');
    assert.equal(result.mode, 'vector');
    const record = result.recordings[0];
    const link = new URL(record.matches[0].url);
    assert.equal(link.pathname, '/recordings'); assert.equal(link.searchParams.get('id'), state.results[0]._id.toString());
    assert.equal(link.searchParams.get('segment'), '2'); assert.equal(link.searchParams.get('t'), '12');
    assert.equal(link.searchParams.get('revision'), 'revision');
    assert.equal(record.matches[0].offset, 6);
    const serialized = JSON.stringify(result);
    for (const field of ['secret/key', 'summaryEmbedding', 'aiWorkPlan', 'searchIndexWork', 'fullTranscript', 'authSubject']) assert.ok(!serialized.includes(field), field);
    const companyOnly = { ...actor, principal: { ...actor.principal, scopes: ['company:recordings:read'] } } satisfies ApiActor;
    await assert.rejects(searchAccessibleRecordings(companyOnly, { query: 'x' }), (error: unknown) => error instanceof ApiError && error.status === 403);
});

test('transcript cursor pages preserve complete large segments and reject stale revisions', () => {
    const recording = row('x'.repeat(MAX_TRANSCRIPT_CHARACTERS - 1) + '😀' + 'y'.repeat(MAX_TRANSCRIPT_CHARACTERS));
    let cursor: string | null = null; let combined = ''; let count = 0;
    do {
        const page = transcriptPage(recording, cursor ? { cursor, limit: 1 } : { limit: 1 });
        assert.ok(page.segments.reduce((sum, segment) => sum + segment.text.length, 0) <= MAX_TRANSCRIPT_CHARACTERS);
        assert.ok(!JSON.stringify(page).includes('never exposed'));
        combined += page.segments.map(segment => segment.text).join(''); cursor = page.nextCursor; count++;
    } while (cursor);
    assert.ok(count >= 3); assert.equal(combined, recording.fullTranscript![0].text);
    const first = transcriptPage(recording, {});
    assert.throws(() => transcriptPage({ ...recording, fullTranscript: [{ text: 'changed', speakerId: 's', words: [] }] }, { cursor: first.nextCursor }),
        (error: unknown) => error instanceof ApiError && error.code === 'transcript_changed');
    assert.throws(() => transcriptPage(recording, { cursor: 'invalid' }), (error: unknown) => error instanceof ApiError && error.code === 'invalid_cursor');
    assert.throws(() => transcriptPage(recording, { revision: 'old-revision' }), (error: unknown) => error instanceof ApiError && error.code === 'transcript_changed');
});

test('context uses the current transcript around the requested segment and enforces personal access', async () => {
    const recording = row();
    recording.fullTranscript = Array.from({ length: 9 }, (_, index) => ({
        text: `Corrected statement ${index}`, speakerId: 'speaker-1', start: index * 30, end: index * 30 + 20, words: [],
        source: { text: 'Original provider text', words: [] },
    }));
    recording.speakerNames = { 'speaker-1': 'Synthetic manager' };
    const otherRecording = { ...row(), authSubject: 'other' };
    state.results = [recording, otherRecording];
    const id = recording._id.toString();
    const revision = transcriptPage(recording, {}).revision;
    const context = await readAccessibleTranscriptContext(actor, id, { segmentIndex: 4, offset: 2, revision });
    assert.equal(context.anchorSegmentIndex, 4);
    assert.equal(context.anchorOffset, 2);
    assert.equal(context.revision, revision);
    assert.equal(context.truncated, false);
    assert.deepEqual(context.segments.map(segment => segment.segmentIndex), [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(context.segments[3].speakerLabel, 'Synthetic manager');
    assert.equal(context.segments[3].text, 'Corrected statement 4');
    const link = new URL(context.segments[3].url);
    assert.equal(link.searchParams.get('revision'), revision);
    assert.equal(link.searchParams.get('t'), '120');
    assert.ok(!JSON.stringify(context).includes('Original provider text'));
    await assert.rejects(readAccessibleTranscriptContext(actor, otherRecording._id.toString(), { segmentIndex: 0 }),
        (error: unknown) => error instanceof ApiError && error.status === 404);
    const companyOnly = { ...actor, principal: { ...actor.principal, scopes: ['company:recordings:read'] } } satisfies ApiActor;
    await assert.rejects(readAccessibleTranscriptContext(companyOnly, id, { segmentIndex: 0 }),
        (error: unknown) => error instanceof ApiError && error.status === 403);
    assert.throws(() => transcriptContext(recording, { segmentIndex: 4, revision: 'old-revision' }),
        (error: unknown) => error instanceof ApiError && error.code === 'transcript_changed');
    for (const target of [{ segmentIndex: 9 }, { segmentIndex: 4, offset: 100 }]) {
        assert.throws(() => transcriptContext(recording, target),
            (error: unknown) => error instanceof ApiError && error.code === 'invalid_transcript_target');
    }
});

test('context prioritizes a Unicode-safe anchor and budgets room for neighbors', () => {
    const long = row('😀'.repeat(12_000));
    const offset = 10_001;
    const context = transcriptContext(long, { segmentIndex: 0, offset });
    const [anchor] = context.segments;
    assert.equal(context.truncated, true);
    assert.ok(anchor.from < offset && anchor.to > offset);
    assert.ok(anchor.text.length <= 8_000 && anchor.text.isWellFormed());
    const recording = row('large preceding context '.repeat(1_000));
    const template = recording.fullTranscript![0];
    recording.fullTranscript!.push({ ...template, text: 'The actual decision' }, { ...template, text: 'The next steps' });
    const neighbors = transcriptContext(recording, { segmentIndex: 1 });
    assert.equal(neighbors.truncated, true);
    assert.deepEqual(neighbors.segments.slice(1).map(segment => segment.text), ['The actual decision', 'The next steps']);
    assert.ok(neighbors.segments.reduce((sum, segment) => sum + segment.text.length, 0) <= 8_000);
    template.text = 'x'.repeat(6_000);
    const complete = transcriptContext(recording, { segmentIndex: 1 });
    assert.equal(complete.truncated, false);
    assert.equal(complete.segments[0].text, template.text);
});

test('a name-only correction invalidates paged and contextual reading without changing transcript text', () => {
    const recording = row();
    recording.fullTranscript!.push({ ...recording.fullTranscript![0] });
    const first = transcriptPage(recording, { limit: 1 });
    recording.speakerNames = { 'speaker-1': 'Erin' };
    recording.transcriptEdit = { version: 1, updatedAt: new Date(), updatedBy: 'owner' };
    const changed = (error: unknown) => error instanceof ApiError && error.code === 'transcript_changed';
    assert.throws(() => transcriptPage(recording, { cursor: first.nextCursor }), changed);
    assert.throws(() => transcriptContext(recording, { segmentIndex: 0, revision: first.revision }), changed);
    assert.equal(transcriptPage(recording, {}).segments[0].speakerLabel, 'Erin');
});
