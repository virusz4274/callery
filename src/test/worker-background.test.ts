import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient, type Db } from 'mongodb';
import { consumeWorkerJobs, publishScheduledTasks, scheduledTasks } from '../../worker/background';
import { externalReference } from '@/lib/billing/providers/contract';
import { publishRecordingWork } from '@/lib/integrations/dispatch-wake';
import { createMongoRequestScope } from '@/lib/mongodb';
import { MemoryBillingDatabase } from '@/test/billing-fixtures';
import { runWithWorkerBindings, workerBindings, type MaintenanceTask, type WorkerJobMessage } from '@/lib/worker-bindings';

function processingDb(active: number, occupied: number): Db {
    const coordinator = { _id: 'pool', version: 2, revision: 0, limits: { active, asyncGlobal: 4, asyncPerProvider: 2, asyncPerOwner: 2 },
        slots: Array.from({ length: occupied }, () => ({ state: 'running' })), waits: [] };
    return { collection: (name: string) => {
        assert.equal(name, 'processing_coordinator');
        return { updateOne: async () => {}, findOne: async () => coordinator };
    } } as unknown as Db;
}

const inboxScope = { provider: 'dodo', merchantAccount: 'fixture-business', environment: 'test' } as const;

async function paymentInboxWorker(t: TestContext) {
    const settings = {
        MONGODB_URI: 'mongodb://127.0.0.1:1/worker-fixture', MONGODB_CONNECTION_MODE: 'default',
        NEXT_PUBLIC_ENABLE_BILLING: 'true', NEXT_PUBLIC_APP_URL: 'https://app.getcallery.com',
        DODO_PAYMENTS_MODE: 'test', DODO_PAYMENTS_COLLECTION_ENABLED: 'false', DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED: 'false',
        DODO_PAYMENTS_API_KEY: 'dodo_test_worker_fixture', DODO_PAYMENTS_BUSINESS_ID: inboxScope.merchantAccount,
        DODO_PAYMENTS_BRAND_ID: 'fixture-brand', DODO_PAYMENTS_WEBHOOK_KEY: `whsec_${Buffer.from('worker-signing-fixture').toString('base64')}`,
    };
    for (const [name, value] of Object.entries(settings)) {
        const previous = process.env[name];
        process.env[name] = value;
        t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
    }
    const memory = new MemoryBillingDatabase(), collections: string[] = [];
    await memory.collection('worker_task_runs').insertOne({ _id: 'payment-events' });
    await memory.collection('worker_task_runs').insertOne({ _id: 'postpaid-usage' });
    const inbox = Object.assign(memory.collection('billing_provider_event_inbox'), { createIndexes: async () => [] });
    const db = { collection(name: string) { collections.push(name); return memory.collection(name); } } as unknown as Db;
    t.mock.method(MongoClient.prototype, 'connect', async function (this: MongoClient) { return this; });
    t.mock.method(MongoClient.prototype, 'db', () => db);
    t.mock.method(MongoClient.prototype, 'close', async () => {});

    async function run(task: MaintenanceTask = 'payment-events') {
        const actions: string[] = [];
        const scope = createMongoRequestScope();
        try {
            await scope.run(() => consumeWorkerJobs([{ body: { task },
                ack: () => actions.push('ack'), retry: () => actions.push('retry') }], {}));
        } finally {
            await scope.close();
        }
        return actions;
    }
    return { run, collections, inbox };
}

test('native schedule staggers expensive jobs and keeps daily and weekly recovery windows', async t => {
    const minute = (value: string) => new Date(`2026-11-02T${value}:00Z`);
    assert.deepEqual(scheduledTasks(minute('03:00')), ['ingestion', 'uploads']);
    assert.deepEqual(scheduledTasks(minute('03:01')), ['payment-events']);
    assert.deepEqual(scheduledTasks(minute('03:07')), ['billing', 'retention']);
    assert.deepEqual(scheduledTasks(minute('08:08')), ['support', 'digest']);

    await paymentInboxWorker(t);
    async function publish(value: string) {
        const tasks: string[] = [];
        await publishScheduledTasks({ MAINTENANCE_QUEUE: { send: async job => { tasks.push(job.task); } } }, minute(value).valueOf());
        return tasks;
    }

    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'false';
    assert.deepEqual(await publish('03:04'), ['exports']);
    assert.deepEqual(await publish('03:01'), []);
    assert.deepEqual(await publish('03:07'), ['retention']);

    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    process.env.DODO_PAYMENTS_MODE = 'off';
    assert.deepEqual(await publish('03:01'), []);
    assert.deepEqual(await publish('03:07'), ['billing', 'retention']);

    // Collection is paused, but configured settlement and usage reconciliation still run.
    process.env.DODO_PAYMENTS_MODE = 'test';
    assert.deepEqual(await publish('03:01'), ['payment-events', 'postpaid-usage']);
    assert.deepEqual(await publish('03:07'), ['billing', 'retention', 'postpaid-usage']);

    // Invalid Dodo settings still reach the worker to surface the failure and retry.
    process.env.DODO_PAYMENTS_MODE = '';
    assert.deepEqual(await publish('03:01'), ['payment-events', 'postpaid-usage']);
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

test('the Worker payment inbox processes only its webhook event scope while collection is paused', async t => {
    const { run, collections, inbox } = await paymentInboxWorker(t);
    const now = new Date(), paymentId = 'fixture-payment';
    const matchingEvent = { ...inboxScope, eventId: 'fixture-event', occurredAt: now.toISOString(),
        resource: externalReference(inboxScope, 'payment', paymentId) };
    for (const row of [
        { _id: 'matching', event: matchingEvent },
        { _id: 'merchant', event: { ...matchingEvent, merchantAccount: 'another-business' } },
        { _id: 'mode', event: { ...matchingEvent, environment: 'live' } },
        { _id: 'discovery', event: matchingEvent, discoveryPartition: 'fixture-brand' },
    ]) {
        await inbox.insertOne({ ...row, status: 'pending', attempts: 0, receivedAt: now, nextAttemptAt: now });
    }
    const provider = t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
        assert.equal(String(url), `https://test.dodopayments.com/payments/${paymentId}`);
        assert.equal(init?.method, 'GET');
        return Response.json({ payment_id: paymentId, business_id: inboxScope.merchantAccount, brand_id: 'fixture-brand',
            customer: { customer_id: 'fixture-customer' }, currency: 'USD', total_amount: 1000, status: 'processing', metadata: {},
            subscription_ids: [], is_multi_subscription: false, includes_usage: false, is_update_payment_method: false,
            refunds: [], disputes: [], service_periods: [] });
    });

    assert.deepEqual(await run(), ['ack']);
    assert.equal(provider.mock.callCount(), 1);
    assert.equal((await inbox.findOne({ _id: 'matching' }))?.status, 'processed');
    assert.equal(await inbox.countDocuments({ status: 'pending', attempts: 0 }), 3);
    assert.deepEqual([...new Set(collections)], ['worker_task_runs', 'billing_provider_event_inbox']);
});

test('the Worker acknowledges disabled tasks without a database lease and retries an invalid Dodo connection', async t => {
    const { run, collections } = await paymentInboxWorker(t);
    const provider = t.mock.method(globalThis, 'fetch', async () => assert.fail('Disabled or invalid Dodo settings cannot reach the provider'));
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'false';
    process.env.DODO_PAYMENTS_MODE = '';
    assert.deepEqual(await run('payment-events'), ['ack']);
    assert.deepEqual(await run('billing'), ['ack']);
    assert.deepEqual(await run('postpaid-usage'), ['ack']);
    assert.deepEqual(collections, []);

    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    process.env.DODO_PAYMENTS_MODE = 'off';
    assert.deepEqual(await run('payment-events'), ['ack']);
    assert.deepEqual(await run('postpaid-usage'), ['ack']);
    assert.deepEqual(collections, []);

    process.env.DODO_PAYMENTS_MODE = '';
    assert.deepEqual(await run(), ['retry']);
    assert.deepEqual(await run('postpaid-usage'), ['retry']);
    assert.equal(provider.mock.callCount(), 0);
    assert.deepEqual([...new Set(collections)], ['worker_task_runs']);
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
