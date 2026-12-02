import test from 'node:test';
import assert from 'node:assert/strict';
import type { Db } from 'mongodb';
import { consumeWorkerJobs, publishScheduledTasks, scheduledTasks } from '../../worker/background';
import { publishRecordingWork } from '@/lib/integrations/dispatch-wake';
import { runWithWorkerBindings, workerBindings, type WorkerJobMessage } from '@/lib/worker-bindings';

function processingDb(active: number, occupied: number): Db {
    const coordinator = { _id: 'pool', version: 2, revision: 0, limits: { active, asyncGlobal: 4, asyncPerProvider: 2, asyncPerOwner: 2 },
        slots: Array.from({ length: occupied }, () => ({ state: 'running' })), waits: [] };
    return { collection: (name: string) => {
        assert.equal(name, 'processing_coordinator');
        return { updateOne: async () => {}, findOne: async () => coordinator };
    } } as unknown as Db;
}

test('native schedule staggers expensive jobs and keeps daily and weekly recovery windows', async () => {
    const minute = (value: string) => new Date(`2026-11-02T${value}:00Z`);
    assert.deepEqual(scheduledTasks(minute('03:00')), ['ingestion', 'uploads']);
    assert.deepEqual(scheduledTasks(minute('03:01')), ['payment-events']);
    assert.deepEqual(scheduledTasks(minute('03:07')), ['billing', 'retention']);
    assert.deepEqual(scheduledTasks(minute('08:08')), ['support', 'digest']);

    const tasks: unknown[] = [];
    await publishScheduledTasks({ MAINTENANCE_QUEUE: { send: async job => { tasks.push(job); } } }, minute('03:04').valueOf());
    assert.deepEqual(tasks, [{ task: 'exports' }]);
});

test('queue acknowledges saved work and retries a failed invocation or continuation signal', async () => {
    const actions: string[] = [];
    const message = (task: unknown) => ({ body: { task }, ack: () => { actions.push('ack'); }, retry: () => { actions.push('retry'); } });
    const queue = { send: async () => { actions.push('signal'); }, sendBatch: async () => { assert.fail('A continuation only publishes one signal'); } };
    await consumeWorkerJobs([message('unknown'), message('recordings'), message('billing')], { RECORDING_QUEUE: queue }, async ({ task }) => {
        actions.push(task);
        if (task === 'billing') throw new Error('fixture');
        return true;
    });
    assert.deepEqual(actions, ['ack', 'recordings', 'signal', 'ack', 'billing', 'retry']);

    actions.length = 0;
    await consumeWorkerJobs([message('recordings')], { RECORDING_QUEUE: { send: async () => { throw new Error('fixture'); } } }, async () => true);
    assert.deepEqual(actions, ['retry']);
});

test('upload backlog continues separately from the recording repair task', async () => {
    const completed: string[] = [];
    const continuations: WorkerJobMessage[] = [];
    await consumeWorkerJobs(['ingestion', 'uploads', 'uploads'].map(task => ({
        body: { task }, ack: () => completed.push(task), retry: () => assert.fail('retry'),
    })), {
        RECORDING_QUEUE: { send: async () => assert.fail('Upload maintenance stays on the maintenance queue') },
        MAINTENANCE_QUEUE: { send: async job => { continuations.push(job); } },
    }, async ({ task }) => task === 'uploads' && continuations.length === 0);

    assert.deepEqual(completed, ['ingestion', 'uploads', 'uploads']);
    assert.deepEqual(continuations, [{ task: 'uploads' }]);
});

test('a fill control message reaches the recording consumer without creating a continuation', async () => {
    const body = { task: 'recordings', fillCapacity: true, recoverCallbacks: true } as const;
    let acknowledged = false;
    await consumeWorkerJobs([{ body, ack: () => { acknowledged = true; }, retry: () => assert.fail('retry') }],
        { RECORDING_QUEUE: { send: async () => { assert.fail('A fill message does not continue its own chain'); } } },
        async job => { assert.deepEqual(job, body); return true; });
    assert.equal(acknowledged, true);
});

test('a batch wake sends compact signals for the available active capacity in one request', async t => {
    const previous = process.env.CALLERY_MAX_ACTIVE_JOBS;
    process.env.CALLERY_MAX_ACTIVE_JOBS = '64';
    t.after(() => { if (previous === undefined) delete process.env.CALLERY_MAX_ACTIVE_JOBS; else process.env.CALLERY_MAX_ACTIVE_JOBS = previous; });

    const batches: Array<{ body: WorkerJobMessage }[]> = [];
    await publishRecordingWork({
        send: async () => { assert.fail('A multi-slot wake uses sendBatch when available'); },
        sendBatch: async messages => { batches.push(Array.from(messages)); },
    }, { db: processingDb(64, 16) });
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0], Array.from({ length: 48 }, () => ({ body: { task: 'recordings' } })));
});

test('a full pool only receives the scheduled callback recovery wake, and a send-only binding fills free slots', async () => {
    const messages: WorkerJobMessage[] = [];
    const queue = { send: async (message: WorkerJobMessage) => { messages.push(message); } };
    const full = processingDb(4, 4);
    await publishRecordingWork(queue, { db: full });
    assert.deepEqual(messages, []);
    await publishRecordingWork(queue, { db: full, recoverCallbacks: true });
    assert.deepEqual(messages, [{ task: 'recordings' }]);
    messages.length = 0;
    await publishRecordingWork(queue, { db: processingDb(4, 2) });
    assert.deepEqual(messages, [{ task: 'recordings' }, { task: 'recordings' }]);
});

test('interleaved Worker events retain their own object bindings', async () => {
    const first = { RECORDING_QUEUE: { send: async () => {} } };
    const second = { MAINTENANCE_QUEUE: { send: async () => {} } };
    await Promise.all([first, second].map(bindings => runWithWorkerBindings(bindings, async () => {
        await Promise.resolve();
        assert.equal(workerBindings(), bindings);
    })));
    assert.equal(workerBindings(), undefined);
});
