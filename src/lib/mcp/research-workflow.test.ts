import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { ObjectId } from 'mongodb';
import type { Recording } from '@/lib/db/types';
import type { ApiActor } from '@/lib/integrations/tokens';

const owner = 'research-fixture';
const contactId = new ObjectId();
const otherContactId = new ObjectId();
const contact = { _id: contactId, authSubject: owner, name: 'Alex Rivera', normalizedName: 'alex rivera' };
const leadIn = 'We covered the order details. '.repeat(25);
function recording(authSubject: string, contact: ObjectId, day: number, decision: string): Recording {
    const recordedAt = new Date(Date.UTC(2026, 10, day));
    return {
        _id: new ObjectId(), authSubject, contactId: contact, contactName: 'Alex Rivera',
        phoneNumber: '', normalizedPhoneNumber: '', fileName: 'synthetic.wav', fileSize: 10,
        mimeType: 'audio/wav', duration: 60, standardizedDisplayName: 'Synthetic call',
        recordedAt, createdAt: recordedAt, updatedAt: recordedAt,
        transcriptionStatus: 'completed', r2Key: 'fixture/unused', tags: [], isStarred: false, isArchived: false,
        fullTranscript: [
            { text: 'Are we ready to set a date?', speakerId: 'A', start: 10, end: 20, words: [] },
            { text: leadIn + decision, speakerId: 'B', start: 30, end: 50, words: [] },
            { text: 'I will update the order.', speakerId: 'A', start: 52, end: 57, words: [] },
        ],
    };
}

const earlier = recording(owner, contactId, 5, 'The shipment is due Tuesday.');
const later = recording(owner, contactId, 6, 'The shipment is now due Friday.');
const otherContact = recording(owner, otherContactId, 7, 'The shipment is due Monday.');
const foreign = recording('another-account', contactId, 8, 'The shipment is due Sunday.');
const recordings = [foreign, otherContact, later, earlier];

type Filter = {
    authSubject: string;
    _id?: ObjectId;
    contactId?: ObjectId;
    $or?: { 'fullTranscript.text'?: { $regex: string } }[];
};
function matchingRecordings(filter: Filter) {
    return recordings.filter(row => row.authSubject === filter.authSubject &&
        (!filter._id || filter._id.equals(row._id)) && (!filter.contactId || filter.contactId.equals(row.contactId)) &&
        (!filter.$or || filter.$or.some(term => term['fullTranscript.text'] && row.fullTranscript?.some(segment =>
            new RegExp(term['fullTranscript.text']!.$regex, 'iu').test(segment.text)))));
}

function cursor<T>(rows: T[]) {
    return {
        sort() { return this; },
        skip(count: number) { rows = rows.slice(count); return this; },
        limit(count: number) { rows = rows.slice(0, count); return this; },
        async toArray() { return rows; },
    };
}

const database = { collection(name: string) {
    if (name === 'recordings') return {
        createIndexes: async () => [],
        find: (filter: Filter) => cursor(matchingRecordings(filter)),
        findOne: async (filter: Filter) => matchingRecordings(filter)[0] ?? null,
        countDocuments: async (filter: Filter) => matchingRecordings(filter).length,
        aggregate: ([{ $match }]: { $match: Filter }[]) => cursor([
            { _id: { state: 'pending' }, count: matchingRecordings($match).length },
        ]),
    };
    if (name === 'contacts') return {
        find: ({ authSubject }: Filter) => cursor(authSubject === owner ? [contact] : []),
        aggregate: ([{ $match }, , { $lookup }]: [
            { $match: { authSubject: string; normalizedName: { $regex: string } } },
            unknown,
            { $lookup: { pipeline: [{ $match: Filter }] } },
        ]) => {
            const [latest] = matchingRecordings({ ...$lookup.pipeline[0].$match, contactId });
            return cursor(latest && $match.authSubject === owner && new RegExp($match.normalizedName.$regex).test(contact.normalizedName)
                ? [{ ...contact, lastRecordedAt: latest.recordedAt }] : []);
        },
    };
    if (name === 'recording_passages') return { listSearchIndexes: () => cursor([]) };
    return { createIndexes: async () => [] };
} };

const fixtureKey = Symbol.for('callery.test.mcp-research-database');
const world = globalThis as typeof globalThis & { [fixtureKey]?: typeof database };
world[fixtureKey] = database;
const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier === '@/lib/mongodb') {
        const actual = new URL('../mongodb.ts', import.meta.url).href;
        return { url: 'data:text/javascript,' + encodeURIComponent(`export * from '${actual}';
            export async function getMongoDb() { return globalThis[Symbol.for('callery.test.mcp-research-database')]; }`), shortCircuit: true };
    }
    return next(specifier, context);
} });
const { createCalleryMcpHandler } = await import('./server');
const { getConfiguredPublicAppOrigin } = await import('@/lib/public-url');
hook.deregister();

type Hit = { id: string; matches: { segmentIndex: number; offset: number; transcriptRevision: string; text: string }[] };
type Context = { revision: string; anchorOffset: number; segments: { segmentIndex: number; text: string; url: string }[] };

test('MCP research traces a changed commitment to two private citations', async t => {
    t.after(() => { delete world[fixtureKey]; });
    const actor = { principal: { kind: 'api-key', owner, scopes: ['recordings:read', 'company:recordings:read'] } } as ApiActor;
    const onQueued = t.mock.fn();
    const handler = createCalleryMcpHandler(actor, onQueued);
    t.after(() => handler.close());
    const origin = getConfiguredPublicAppOrigin();
    let id = 0;
    async function call(name: string, args: object) {
        const requestId = ++id;
        const response = await handler.fetch(new Request(`${origin}/mcp/v1`, { method: 'POST', headers: {
            'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25',
        }, body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method: 'tools/call', params: { name, arguments: args } }) }));
        assert.equal(response.status, 200);
        const body = await response.text();
        const frame = response.headers.get('content-type')?.includes('text/event-stream') ? body.split('\n').find(line => line.startsWith('data: '))?.slice(6) : body;
        assert.ok(frame, body);
        const reply = JSON.parse(frame);
        assert.equal(reply.id, requestId);
        return reply.result as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
    }
    async function read<T>(name: string, args: object): Promise<T> {
        const result = await call(name, args);
        assert.equal(result.isError, undefined, JSON.stringify(result.content));
        assert.ok(result.structuredContent);
        return result.structuredContent as T;
    }

    const resolved = await read<{ status: string; contacts: { contactId: string }[] }>('resolve_recording_contact', { name: 'Alex Rivera' });
    assert.equal(resolved.status, 'matched');
    const scope = { contactId: resolved.contacts[0].contactId };
    const timeline = await read<{ recordings: { id: string }[] }>('list_recordings', scope);
    assert.deepEqual(timeline.recordings.map(row => row.id), [later, earlier].map(row => row._id.toString()));
    const missing = await read<{ recordings: Hit[]; mode: string; coverage: { pending: number } }>('search_recordings', { ...scope, query: 'freight timetable' });
    assert.deepEqual(missing.recordings, []);
    assert.equal(missing.mode, 'fallback');
    assert.equal(missing.coverage.pending, 2);
    const hits = await read<{ recordings: Hit[] }>('search_recordings', { ...scope, query: 'shipment' });
    assert.deepEqual(hits.recordings.map(hit => hit.id), [later, earlier].map(row => row._id.toString()));

    const [current, previous] = await Promise.all(hits.recordings.map(async hit => {
        const match = hit.matches[0];
        assert.equal(match.segmentIndex, 1);
        assert.equal(match.offset, leadIn.length + 'The '.length);
        assert.match(match.text, /shipment/i);
        const args = { recordingId: hit.id, segmentIndex: match.segmentIndex, offset: match.offset, ...(match.transcriptRevision ? { revision: match.transcriptRevision } : {}) };
        const context = await read<Context>('get_transcript_context', args);
        assert.equal(context.anchorOffset, match.offset);
        const passage = context.segments.find(segment => segment.segmentIndex === match.segmentIndex);
        assert.ok(passage);
        const citation = new URL(passage.url);
        assert.equal(citation.origin, origin);
        assert.equal(citation.pathname, '/recordings');
        assert.equal(citation.searchParams.get('id'), hit.id);
        assert.equal(citation.searchParams.get('segment'), '1');
        assert.equal(citation.searchParams.get('t'), '30');
        assert.equal(citation.searchParams.get('revision'), context.revision);
        return { args, context, passage };
    }));
    assert.match(previous.passage.text, /due Tuesday/);
    assert.match(current.passage.text, /now due Friday/);

    const denied = await call('get_transcript_context', { recordingId: foreign._id.toString(), segmentIndex: 1 });
    assert.equal(denied.isError, true);
    assert.equal(JSON.parse(denied.content[0].text).error.code, 'not_found');
    later.fullTranscript![1].text += ' Confirmed in writing.';
    const stale = await call('get_transcript_context', { ...current.args, revision: current.context.revision });
    assert.equal(stale.isError, true);
    assert.equal(JSON.parse(stale.content[0].text).error.code, 'transcript_changed');
    assert.equal(onQueued.mock.callCount(), 0);
});
