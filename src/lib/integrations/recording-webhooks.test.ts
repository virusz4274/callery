import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { registerHooks } from 'node:module';
import test, { after } from 'node:test';
import { ObjectId } from 'mongodb';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { runWithWorkerBindings } from '@/lib/worker-bindings';
import { IntegrationCollections } from './database';
import { RECORDING_WEBHOOK_DELIVERIES, RECORDING_WEBHOOKS, recordingWebhookOutcome } from './recording-webhook-events';
import { parseRecordingWebhookUrl, selectPublicWebhookAddress } from './recording-webhook-transport';
import type { ApiActor } from './tokens';

const fixtureKey = Symbol.for('callery.test.recording-webhook');
const sent: { url: string; body: string; headers: Record<string, string> }[] = [];
const fixture = { sent, fail: false };
(globalThis as Record<symbol, unknown>)[fixtureKey] = fixture;
const transportUrl = new URL('./recording-webhook-transport.ts', import.meta.url).href;
const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier !== './recording-webhook-transport' || !context.parentURL?.endsWith('/recording-webhooks.ts')) return next(specifier, context);
    const source = `export { parseRecordingWebhookUrl } from ${JSON.stringify(transportUrl)};
        export async function sendRecordingWebhook(url, body, headers) {
            const fixture = globalThis[Symbol.for('callery.test.recording-webhook')];
            fixture.sent.push({ url, body, headers });
            return fixture.fail ? { retry: true, status: 503, code: 'receiver_error' } : { retry: false, status: 204, code: 'delivered' };
        }`;
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
} });
after(() => hook.deregister());
const { createRecordingWebhook, listRecordingWebhooks, listRecordingWebhookDeliveries, enqueueRecordingDeletionWebhook, processRecordingWebhooks, replayRecordingWebhookDelivery } = await import('./recording-webhooks');

const owner = 'fixture-owner';
const tokenId = 'fixture-token';
const receiver = 'https://receiver.example.com/recordings';

function actor(subject = owner): ApiActor {
    const issuedAt = new Date();
    return { user: userFixture({ authSubject: subject }), principal: { kind: 'api-key', owner: subject, connectionId: 'fixture-connection',
        credentialId: tokenId, issuedAt, scopes: ['webhooks:manage'], expiresAt: null } };
}

function setup() {
    const memory = new MemoryBillingDatabase();
    memory.collection('users').values.push({ authSubject: owner });
    memory.collection(IntegrationCollections.tokens).values.push({ _id: tokenId, owner, scopes: ['webhooks:manage'], credentialIssuedAt: new Date(), expiresAt: null });
    sent.length = 0;
    fixture.fail = false;
    return { memory, db: memory.asDb() };
}

test('the transport rejects non-public destinations and only selects a vetted address', () => {
    for (const url of ['http://public.example.com/', 'https://public.example.com:444/', 'https://x.local/',
        'https://user:password@public.example.com/', 'https://public.example.com/#fragment', 'https://[::1]/', 'https://127.0.0.1/']) {
        assert.throws(() => parseRecordingWebhookUrl(url));
    }
    for (const address of ['0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.0.1', '172.16.0.1',
        '192.168.0.1', '198.18.0.1', '224.0.0.1', '255.255.255.255']) assert.equal(selectPublicWebhookAddress([{ address, family: 4 }]), undefined);
    for (const address of ['::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', '2001:db8::1', '2002::1', '3fff::1']) {
        assert.equal(selectPublicWebhookAddress([{ address, family: 6 }]), undefined);
    }
    const publicAddress = { address: '8.8.8.8', family: 4 };
    assert.equal(selectPublicWebhookAddress([publicAddress, { address: '127.0.0.1', family: 4 }]), undefined);
    assert.equal(selectPublicWebhookAddress([publicAddress]), publicAddress.address);
    assert.equal(selectPublicWebhookAddress([{ address: '2606:4700:4700::1111', family: 6 }]), '2606:4700:4700::1111');
});

test('eligible terminal work publishes one signed event, retries and replays with the same identity', async () => {
    const { memory, db } = setup();
    const account = actor();
    const subscription = await createRecordingWebhook(account, { url: receiver }, db);
    assert.deepEqual(await listRecordingWebhooks(account, db), [{ id: subscription.id, url: receiver, createdAt: subscription.createdAt }]);
    assert.ok(!JSON.stringify(memory.collection(RECORDING_WEBHOOKS).values).includes(subscription.signingSecret));
    await assert.rejects(listRecordingWebhookDeliveries(actor('another-owner'), subscription.id, db), /not found/);

    const job = { _id: 'fixture-job', owner, recordingId: new ObjectId().toHexString(), attemptId: 'fixture-attempt' };
    const update = recordingWebhookOutcome(job, 'completed');
    const event = update.$addToSet?.webhookEvents;
    assert.ok(event);
    memory.collection(IntegrationCollections.jobs).values.push({ ...job, createdAt: new Date(), state: 'completed', webhookEvents: [event] });
    fixture.fail = true;
    assert.deepEqual(await processRecordingWebhooks(db), { delivered: 0, retried: 1, failed: 0 });
    const [pending] = await listRecordingWebhookDeliveries(account, subscription.id, db);
    assert.equal(pending.state, 'pending');
    assert.equal(pending.lastHttpStatus, 503);
    assert.deepEqual(memory.collection(IntegrationCollections.jobs).values[0].webhookEvents, []);
    const { body, headers } = sent[0];
    assert.equal(headers['Callery-Webhook-Id'], event.id);
    assert.equal(headers['Callery-Webhook-Signature'], 'v1=' + createHmac('sha256', subscription.signingSecret)
        .update(`${headers['Callery-Webhook-Timestamp']}.${body}`).digest('hex'));
    assert.deepEqual(JSON.parse(body), event);

    fixture.fail = false;
    memory.collection(RECORDING_WEBHOOK_DELIVERIES).values[0].nextAttemptAt = new Date(0);
    assert.deepEqual(await processRecordingWebhooks(db), { delivered: 1, retried: 0, failed: 0 });
    const replayed = await replayRecordingWebhookDelivery(account, subscription.id, pending.id, db);
    assert.equal(replayed.event.id, event.id);
    assert.equal(replayed.state, 'pending');
    assert.equal(replayed.attempts, 2);
    assert.equal(replayed.lastHttpStatus, 204);
    assert.ok(replayed.lastAttemptAt);
    await processRecordingWebhooks(db);
    assert.equal(sent.length, 3);
    assert.equal((await listRecordingWebhookDeliveries(account, subscription.id, db))[0].attempts, 3);
    assert.ok(sent.every(delivery => delivery.body === body));
});

test('a fanout interrupted after its first receiver is recovered without duplicates', async t => {
    const { memory, db } = setup();
    await createRecordingWebhook(actor(), { url: receiver }, db);
    await createRecordingWebhook(actor(), { url: 'https://other.example.com/recordings' }, db);
    const job = { _id: 'fixture-job', owner, recordingId: new ObjectId().toHexString(), attemptId: 'fixture-attempt' };
    const update = recordingWebhookOutcome(job, 'needs_review');
    const event = update.$addToSet?.webhookEvents;
    assert.ok(event);
    const jobs = memory.collection(IntegrationCollections.jobs);
    jobs.values.push({ ...job, createdAt: new Date(), state: 'needs_review', webhookEvents: [event] });
    const deliveries = memory.collection(RECORDING_WEBHOOK_DELIVERIES);
    const originalUpdate = deliveries.updateOne.bind(deliveries);
    let writes = 0;
    const interrupted = t.mock.method(deliveries, 'updateOne', (...args: Parameters<typeof originalUpdate>) => {
        if (++writes === 2) throw new Error('Simulated durable queue interruption');
        return originalUpdate(...args);
    });
    await assert.rejects(processRecordingWebhooks(db), /queue interruption/);
    interrupted.mock.restore();
    assert.deepEqual(jobs.values[0].webhookEvents, [event]);
    assert.equal(deliveries.values.length, 1);
    assert.deepEqual(await processRecordingWebhooks(db), { delivered: 2, retried: 0, failed: 0 });
    assert.deepEqual(jobs.values[0].webhookEvents, []);
    assert.equal(deliveries.values.length, 2);
    assert.equal(sent.length, 2);
});

test('a deletion is queued idempotently and waits until the recording is gone', async () => {
    const { memory, db } = setup();
    await createRecordingWebhook(actor(), { url: receiver }, db);
    const _id = new ObjectId();
    memory.collection('recordings').values.push({ _id, authSubject: owner });
    const deletion = { owner, recordingId: _id.toHexString(), occurredAt: new Date() };
    await enqueueRecordingDeletionWebhook(db, deletion);
    await enqueueRecordingDeletionWebhook(db, deletion);
    const deliveries = memory.collection(RECORDING_WEBHOOK_DELIVERIES);
    assert.equal(deliveries.values.length, 1);
    await processRecordingWebhooks(db);
    assert.equal(sent.length, 0);
    assert.equal(deliveries.values[0].attempts, 0);
    memory.collection('recordings').values.length = 0;
    deliveries.values[0].nextAttemptAt = new Date(0);
    await processRecordingWebhooks(db);
    assert.equal(deliveries.values[0].state, 'delivered');
    assert.equal(JSON.parse(sent[0].body).type, 'recording.deleted');
});

test('a revoked token stops delivery and Worker runtime fails closed', async () => {
    const { memory, db } = setup();
    await createRecordingWebhook(actor(), { url: receiver }, db);
    await enqueueRecordingDeletionWebhook(db, { owner, recordingId: new ObjectId().toHexString(), occurredAt: new Date() });
    memory.collection(IntegrationCollections.tokens).values[0].revokedAt = new Date();
    assert.deepEqual(await processRecordingWebhooks(db), { delivered: 0, retried: 0, failed: 1 });
    assert.equal(sent.length, 0);
    await assert.rejects(runWithWorkerBindings({}, () => listRecordingWebhooks(actor(), db)), /available on Node/);
});
