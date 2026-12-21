import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { Readable } from 'node:stream';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { getStorageClient } from '@/lib/r2';
import { ingestionStorage } from '@/lib/integrations/storage';

// Run the CRM quick start through the real v1 handlers without a provider or a deployed instance.
test('a CRM uploads once, polls by recording ID and retrieves the completed call', async t => {
    const db = new MemoryBillingDatabase();
    const symbol = Symbol.for('callery.test.crm');
    const shared = globalThis as Record<symbol, unknown>;
    shared[symbol] = db;
    const hooks = registerHooks({ resolve(specifier, context, next) {
        let source;
        if (specifier === './database' && context.parentURL?.includes('/lib/integrations/')) {
            source = `export { IntegrationCollections } from '${new URL('../../../../lib/integrations/database.ts', import.meta.url).href}';
                export async function integrationDb() { return globalThis[Symbol.for('callery.test.crm')]; }`;
        } else if (specifier === '@/lib/integrations/dispatch-wake') {
            source = 'export function wakeRecordingJobs() {}';
        } else if (specifier === '@/lib/rate-limit' && context.parentURL?.endsWith('/integrations/http.ts')) {
            source = 'export async function consumeRateLimit() { return { allowed: true }; }';
        }
        return source ? { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true } : next(specifier, context);
    } });
    t.after(() => { hooks.deregister(); delete shared[symbol]; });
    const { POST, GET } = await import('./route');
    const { createApiToken } = await import('@/lib/integrations/tokens');
    const users = db.collection('users');
    users.values.push({ ...userFixture(), transcriptionSettings: { autoTranscribe: true } });
    const token = await createApiToken('owner', { name: 'Synthetic CRM' }, db.asDb());
    const headers = { Authorization: `Bearer ${token.secret}` };
    const jobs = db.collection('integration_jobs');
    // Supply the two Mongo features that the in-memory fixture lacks.
    const update = users.updateOne.bind(users);
    t.mock.method(users, 'updateOne', (filter: Record<string, unknown>, patch: Record<string, unknown>) => {
        delete filter.$expr;
        return update(filter, patch);
    });
    t.mock.method(jobs, 'findOneAndUpdate', async (filter: Record<string, unknown>, patch: Record<string, unknown>) => {
        await jobs.updateOne(filter, patch, { upsert: true });
        return jobs.findOne(filter);
    });

    // One second of synthetic WAV silence. Keep the multipart parser and audio validator real.
    const audio = Buffer.alloc(16044);
    audio.write('RIFF'); audio.writeUInt32LE(audio.length - 8, 4); audio.write('WAVEfmt ', 8);
    audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
    audio.writeUInt32LE(8000, 24); audio.writeUInt32LE(16000, 28); audio.writeUInt16LE(2, 32);
    audio.writeUInt16LE(16, 34); audio.write('data', 36); audio.writeUInt32LE(16000, 40);
    const objects = new Map<string, Buffer>();
    t.mock.method(ingestionStorage, 'create', async () => 'part');
    t.mock.method(ingestionStorage, 'abort', async () => {});
    t.mock.method(ingestionStorage, 'putPart', async (key: string, _id: string, _part: number, bytes: Buffer) => objects.set(key, bytes));
    t.mock.method(ingestionStorage, 'head', async (key: string) => objects.has(key) ? { ContentLength: objects.get(key)!.length, ContentType: 'audio/wav' } : null);
    t.mock.method(ingestionStorage, 'promote', async (from: string, to: string) => objects.set(to, objects.get(from)!));
    t.mock.method(ingestionStorage, 'remove', async (key: string) => objects.delete(key));
    t.mock.method(getStorageClient(), 'send', async ({ input }: { input: { Key: string } }) =>
        ({ Body: Readable.from([objects.get(input.Key)!], { objectMode: false }) }));

    const base = 'https://app.example.com/api/v1/recordings';
    const upload = async () => {
        const body = new FormData();
        body.set('metadata', JSON.stringify({ fileName: 'call.wav', fileSize: audio.length, source: 'crm', externalId: 'call-123' }));
        body.set('file', new Blob([audio], { type: 'audio/wav' }), 'call.wav');
        const response = await POST(new NextRequest(base, { method: 'POST', headers: { ...headers, 'Idempotency-Key': 'crm-call-123' }, body }),
            { params: Promise.resolve({ path: ['recordings'] }) });
        const result = await response.json();
        assert.equal(response.status, 201, result.error?.code);
        return result.data.recordingId as string;
    };
    const id = await upload();
    assert.equal(await upload(), id);
    assert.equal(objects.size, 1);
    assert.deepEqual([...objects.values()][0], audio);
    assert.equal(jobs.values.length, 1);
    assert.equal(jobs.values[0].recordingId, id);

    const read = async (...suffix: string[]) => {
        const path = ['recordings', id, ...suffix];
        const response = await GET(new NextRequest([base, id, ...suffix].join('/'), { headers }), { params: Promise.resolve({ path }) });
        assert.equal(response.status, 200);
        return (await response.json()).data;
    };
    const queued = await read();
    assert.equal(queued.externalId, 'call-123');
    assert.equal(queued.processing.state, 'pending');
    assert.equal(queued.transcript, null);

    // Simulate the worker's result without submitting audio for paid processing.
    const [recording] = db.collection('recordings').values;
    delete recording.transcriptionQueuedJobId;
    Object.assign(recording, { transcriptionStatus: 'completed', summary: 'Synthetic summary',
        fullTranscript: [{ text: 'Synthetic transcription', speakerId: '1', words: [] }] });
    jobs.values[0].state = 'completed';
    const completed = await read();
    assert.equal(completed.processingProgress.transcriptAvailable, true);
    assert.equal(completed.transcript[0].text, 'Synthetic transcription');
    assert.equal(completed.summary, 'Synthetic summary');
    assert.equal(new URL(completed.url).searchParams.get('id'), id);
    assert.equal((await read('transcript')).segments[0].text, completed.transcript[0].text);
});
