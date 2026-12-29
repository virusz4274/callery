import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { ObjectId } from 'mongodb';
import { contractFixture, MemoryBillingDatabase, postpaidLedgerFixture, userFixture } from '@/test/billing-fixtures';
import type { LocalBillingWorkerConnection } from './worker-connection';
import { deleteRecoveryArchive, processArchiveRecovery } from './archive-recovery';
import { cancelledSubscription } from './ended-subscription-recovery';
import { Collections } from '@/lib/mongodb';
import { EXPORT_OBJECT_WRITES } from '@/lib/export-processor/object-lifecycle';

const day = 86400_000;
type Row = Record<string, unknown>;

function setup(t: TestContext) {
    const before = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    t.after(() => { if (before === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = before; });
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2029-06-01T15:30:00Z') });
    const memory = new MemoryBillingDatabase(), db = memory.asDb();
    const start = new Date('2029-01-01'), end = new Date('2029-02-01');
    const account = contractFixture({ state: 'ended', cancelAtPeriodEnd: true });
    account.paidThrough = { start, end, payment: account.initialPayment! };
    const ledger = postpaidLedgerFixture(account, start);
    const usage = ledger.postpaidUsage!;
    usage.closedAt = end;
    memory.collection(Collections.USERS).values.push({ ...userFixture({ localBilling: account, planKey: account.terms.planKey, billingAccount: ledger,
        totalRecordings: 1, billingEntitlement: { source: 'subscription', grantedAt: start, reference: account.contractId } }) });
    const recordings = memory.collection(Collections.RECORDINGS);
    recordings.values.push({ _id: new ObjectId(), authSubject: 'owner', r2Key: 'owner/recording', updatedAt: start, fileSize: 100, documentBytes: 500 });
    Object.assign(recordings, { aggregate: () => recordings.find({ authSubject: 'owner' }) });
    for (const name of [Collections.RECORDINGS, Collections.CONTACTS, Collections.EXPORT_JOBS, EXPORT_OBJECT_WRITES,
        'recording_passages', 'recording_shares', 'search_embedding_cache']) {
        const rows = memory.collection(name);
        const remove = async (filter: Row) => {
            const row = await rows.findOne(filter);
            if (!row) return { deletedCount: 0 };
            rows.values = rows.values.filter(r => String(r._id) !== String(row._id));
            return { deletedCount: 1 };
        };
        Object.assign(rows, {
            deleteOne: remove,
            async deleteMany(filter: Row) { for (const row of await rows.find(filter).toArray()) await remove({ _id: row._id }); },
            async updateMany(filter: Row, update: Row) {
                for (const row of await rows.find(filter).toArray()) await rows.updateOne({ _id: row._id }, update);
            },
        });
    }
    const removed: string[] = [];
    const provider = { terminal: true, fail: false, reads: 0, onRead: () => {} };
    const connection = { collectionStatus: 'ready', adapter: { scope: usage.customer, postpaid: {
        async retrieveAuthorization() {
            provider.reads++;
            if (provider.fail) throw new Error('Synthetic provider outage');
            provider.onRead();
            return { authorization: usage.authorization, offer: usage.offer, customer: usage.customer,
                operationId: usage.purchaseOperationId, terminal: provider.terminal };
        },
    } } } as unknown as LocalBillingWorkerConnection;
    const sweep = (connections = [connection]) => processArchiveRecovery(db, 5, async key => { removed.push(key); }, connections);
    const jobs = memory.collection(Collections.EXPORT_JOBS);
    const mature = async () => {
        assert.equal((await sweep()).started, 1);
        assert.equal(jobs.values.length, 1);
        Object.assign(jobs.values[0], { status: 'completed', completedAt: new Date(), cacheEligible: true });
        for (const days of [23, 6, 1]) {
            t.mock.timers.tick(days * day);
            if (days > 1) await sweep();
        }
    };
    return { db, memory, account, usage, user: memory.user(), provider, connection, sweep, mature, removed, jobs, recordings };
}

test('a fully closed cancellation gets a new 30-day window, one export, three warnings, then a verified purge', async t => {
    const f = setup(t);
    const now = new Date();
    await f.mature();
    assert.deepEqual(f.user.billingRecovery?.startedAt, now);
    assert.deepEqual(f.user.billingRecovery?.purgeAt, new Date());
    assert.deepEqual(f.user.billingRecovery?.warnings, [0, 23, 29]);
    assert.equal(f.memory.collection(Collections.NOTIFICATIONS).values.length, 3);
    assert.equal(f.jobs.values[0].exportAccessSource, 'recovery');
    assert.equal(f.provider.reads, 1);
    assert.equal(f.removed.length, 0);
    const result = await f.sweep();
    assert.equal(result.purged, 1);
    assert.equal(f.provider.reads, 2);
    assert.deepEqual(f.removed, ['owner/recording']);
    assert.equal(f.recordings.values.length, 0);
    assert.equal(f.user.storageUsed, 0);
    assert.ok(f.user.billingRecovery?.purgedAt);
    assert.equal(f.user.billingAccount?.postpaidUsage?.contractId, f.account.contractId);
    assert.equal((await f.sweep()).purged, 0);
});

test('active, partially covered, unverified, gifted and non-cancelled accounts never qualify for paid recovery', async t => {
    const f = setup(t);
    for (const patch of [
        { state: 'active' as const }, { state: 'review' as const }, { cancelAtPeriodEnd: false }, { source: 'lifetime' as const },
        { paidThrough: { ...f.account.paidThrough!, end: new Date(Date.now() + day) } },
        { reversalPausedAccess: true as const },
    ]) {
        assert.equal(cancelledSubscription({ ...f.user, localBilling: { ...f.account, ...patch } }, new Date()), undefined);
    }
    assert.equal(cancelledSubscription({ ...f.user, billingEntitlement: { source: 'admin', grantedAt: new Date() } }, new Date()), undefined);
    f.provider.terminal = false;
    assert.equal((await f.sweep()).started, 0);
    f.provider.terminal = true;
    f.usage.outstandingMicros = 1;
    assert.equal((await f.sweep()).started, 0);
    assert.equal(f.user.billingRecovery, undefined);
});

test('missing or ambiguous provider proof, replacement checkout, account review and unresolved work defer paid deletion', async t => {
    const f = setup(t);
    await f.mature();
    for (const connections of [[], [f.connection, f.connection], [{ ...f.connection, collectionStatus: 'paused' as const }]]) {
        assert.equal((await f.sweep(connections)).purged, 0);
    }
    f.provider.fail = true;
    assert.equal((await f.sweep()).failed, 1);
    f.provider.fail = false;
    f.provider.terminal = false;
    assert.equal((await f.sweep()).purged, 0);
    f.provider.terminal = true;
    const purchases = f.memory.collection('billing_provider_purchases');
    purchases.values.push({ subject: 'owner', status: 'checkout_ready', activeSlot: 'replacement' });
    assert.equal((await f.sweep()).purged, 0);
    purchases.values.length = 0;
    f.user.billingReview = { reason: 'payment_dispute', createdAt: new Date() };
    assert.equal((await f.sweep()).purged, 0);
    delete f.user.billingReview;
    f.user.uploadReservations = { pending: 1 };
    assert.equal((await f.sweep()).purged, 0);
    delete f.user.uploadReservations;
    f.usage.reservedMicros = 1;
    assert.equal((await f.sweep()).purged, 0);
    f.usage.reservedMicros = 0;
    f.jobs.values[0].status = 'processing';
    assert.equal((await f.sweep()).purged, 0);
    f.jobs.values[0].status = 'completed';
    f.jobs.values[0].cacheEligible = false;
    assert.equal((await f.sweep()).purged, 0);
    f.jobs.values[0].cacheEligible = true;
    f.jobs.values[0].archiveExpiresAt = new Date(Date.now() + day);
    assert.equal((await f.sweep()).purged, 0);
    assert.equal(f.user.billingRecovery?.purgingAt, undefined);
    assert.deepEqual(f.removed, []);
});

test('a delayed final notice preserves at least 24 hours for recovery and incomplete exports defer purge', async t => {
    const f = setup(t);
    assert.equal((await f.sweep()).started, 1);
    t.mock.timers.tick(45 * day);
    assert.equal((await f.sweep()).purged, 0);
    assert.deepEqual(f.user.billingRecovery?.finalWarningAt, new Date());
    assert.deepEqual(f.user.billingRecovery?.purgeAt, new Date(Date.now() + day));
    Object.assign(f.jobs.values[0], { status: 'completed', completedAt: new Date(), cacheEligible: true, parts: [{ missingAudio: 1 }] });
    t.mock.timers.tick(day);
    assert.equal((await f.sweep()).purged, 0);
    assert.deepEqual(f.removed, []);
});

test('a renewal or a new purchase during the final authorization read wins the deletion race', async t => {
    const f = setup(t);
    await f.mature();
    const purchases = f.memory.collection('billing_provider_purchases');
    f.provider.onRead = () => purchases.values.push({ subject: 'owner', status: 'pending', activeSlot: 'replacement' });
    assert.equal((await f.sweep()).purged, 0);
    purchases.values.length = 0;
    f.provider.onRead = () => { f.account.state = 'active'; };
    assert.equal((await f.sweep()).purged, 0);
    assert.equal(f.user.billingRecovery?.purgingAt, undefined);
    assert.equal(await deleteRecoveryArchive(f.db, f.user, async () => assert.fail('Trial path must not purge subscriptions')), 'deferred');
    assert.deepEqual(f.removed, []);
});
